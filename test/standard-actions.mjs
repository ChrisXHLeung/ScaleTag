import assert from "node:assert/strict";
import sharp from "sharp";
import { crosscheck } from "./standard-crosscheck.mjs";
import fixtures from "./fixtures/standard-cases.json" with { type: "json" };
import { createTaskCredentials, encryptReplyContact, decryptReplyContacts } from "../public/task-crypto.js";
import { createPickupOwnerCredentials, createPickupApplicantKeyPair, encryptPickupLocationForApplicant,
  decryptPickupLocationForApplicant } from "../public/pickup-crypto.js";
import { encryptSecret, decryptSecret, generateRevokeCredentials, generateSessionToken } from "../public/secrex-crypto.js";

const hour = 3600000, day = 24 * hour;
const location = { latitude: 43.65, longitude: -79.38 };
const common = { title: "Garden club", description: "Community garden tools", signature: "Neighbour",
  location, retentionAccepted: true };
const directions = "Garden gate";
const png = [137, 80, 78, 71, 13, 10, 26, 10];

async function ui(id, { page, newPage, mark, origin, fault }) {
  const { input, expected } = [...fixtures.polls, ...fixtures.tasks].find(item => item.id === id);
  mark("publication");
  if (id === "poll-availability") {
    await page.goto("/create?lang=en");
    await page.locator("#title").fill(input.title);
    await page.locator("#signature").fill(input.signature);
    for (const [i, option] of input.options.entries())
      await page.getByLabel(`Option ${i + 1}`, { exact: true }).fill(option);
    await page.locator("#selection-mode").selectOption(input.selectionMode);
    await page.locator("#results-visibility").selectOption(input.resultsVisibility);
    await page.locator("#post-visibility").selectOption(input.visibility);
    await page.locator("#retention").check();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${origin}/api/polls` && r.request().method() === "POST"),
      page.locator("#publish").click(),
    ]);
    assert.equal(response.status(), fault === "poll-status" ? 202 : expected.publicationStatus);
    const poll = await response.json();
    mark("confirmation");
    const voter = await newPage();
    await voter.goto(`/vote/${poll.id}?lang=en`);
    for (const [i, option] of input.options.entries())
      await voter.getByLabel(option, { exact: true }).selectOption(input.vote[i]);
    await voter.locator("#cast-vote").click();
    await voter.getByText(expected.confirmation, { exact: true }).waitFor();
    mark("results");
    assert.equal(await voter.locator("#results .result-row").count(), expected.visibleResultRows);
    const saved = await voter.evaluate(async id => (await fetch(`/api/polls/${id}`)).json(), poll.id);
    assert.equal(saved.hasVoted, true);
    assert.equal(saved.totalVotes, undefined);
  } else {
    await page.goto("/create/task?lang=en");
    for (const field of ["title", "description", "reward"]) await page.locator(`#task-${field}`).fill(input[field]);
    await page.locator("#post-visibility").selectOption(input.visibility);
    await page.locator("#task-retention").check();
    await page.locator("#publish-task").click();
    mark("management");
    await page.getByRole("heading", { name: expected.managementHeading, exact: true }).waitFor();
    const path = new URL(page.url()).pathname;
    assert.match(path, /^\/task\/[a-f0-9]{24}\/manage$/);
    mark("visitor");
    const visitor = await newPage();
    await visitor.goto(`${path.replace(/\/manage$/, "")}?lang=en`);
    for (const value of [expected.visitorTitle, expected.visitorDescription, expected.visitorReward])
      await visitor.getByText(value, { exact: true }).first().waitFor();
    mark("reply-form");
    const form = visitor.locator("#reply-form");
    await form.waitFor();
    assert.equal(await form.isVisible(), fault === "task-reply" ? false : expected.replyFormVisible);
  }
}

async function create(env, type, fields = {}, status = 201) {
  let password;
  const body = { ...common };
  if (type === "poll") body.options = ["Oak", "Pine"];
  if (type === "task" || fields.pickupByRequest) {
    const credentials = type === "task" ? await createTaskCredentials() : await createPickupOwnerCredentials(directions);
    password = credentials.password;
    delete credentials.password;
    Object.assign(body, credentials);
    if (type === "task") body.reward = "Tea";
  } else if (type === "sale") body.pickupLocation = directions;
  Object.assign(body, fields);
  const post = await env.request(`/api/${type}s`, body, status);
  if (status !== 201) return;
  assert.match(post.id, /^[a-f0-9]{24}$/);
  const base = `/api/${type}s/${post.id}`;
  const key = body.authKey ?? post.manageKey;
  assert.match(key, /^[a-f0-9]{64}$/);
  const read = (code = 200, page) => env.request(base, null, code, page);
  const send = (action, data, code, page) => env.request(`${base}/${action}`, data, code, page);
  const manage = () => send("manage", { key });
  const state = (value, code = 200) => send("state", { key, state: value, reservedUntil: env.clock() + hour,
    decision: { optionId: 1, startsAt: env.clock() + hour, endsAt: env.clock() + 2 * hour, venue: "Library" } }, code);
  return { post, body, key, password, base, read, send, manage, state };
}

async function verifyPublication(env, input, expected) {
  const item = await create(env, input.type, input.fields, expected.startsWith("201") ? 201 : 400);
  if (!item) return;
  const { post, body, read } = item;
  const persisted = await read();
  for (const field of ["id", "title", "description", "signature", "reward", "pickupLocation", "quantity", "visibility"])
    assert.equal(persisted[field], field === "id" ? post.id : field === "visibility" ? body.visibility ?? "public" :
      field === "signature" ? body.signature || "Anonymous" : field === "quantity" && body.quantity === 1 ? undefined : body[field]);
  assert.equal(persisted.location, undefined);
  assert.equal(persisted.manageKey, undefined);
  assert.equal(persisted.encryptedPrivateKey, undefined);
  if (input.type === "poll") {
    assert.equal(persisted.endsAt - persisted.createdAt, (body.votingHours ?? 168) * hour);
    assert.deepEqual(persisted.options.map(option => option.label), body.options);
  }
}

async function postRules(env, { group, input, expected }) {
  const { type, action, role, from, to, status, consent } = input;
  const { post, read, send, state, key } = await create(env, type, consent ?
    { visibility: consent === "unlisted" ? "unlisted" : "public", mapVisible: consent !== "list" } : {});
  if (group === "discovery") {
    for (const path of ["posts", "map"]) {
      const result = await env.request(`/api/${path}/search`, { type, query: "garden", location, radiusKm: 2, sort: "nearest" });
      const visible = consent === "map" || (path === "posts" && consent === "list");
      assert.deepEqual(result.polls.map(p => p.id), visible ? [post.id] : []);
      if (visible) assert.equal(result.polls[0].location, undefined);
    }
    assert.equal((await read()).id, post.id);
    return;
  }
  if (group === "access") {
    if (action === "qr") return assert.deepEqual(await send("qr.png"), png);
    const auth = role === "owner" ? key : role === "other" ? "a".repeat(64) : undefined;
    const data = action === "edit" ? { title: "Updated" } : action === "state" ? { state: "closed" } : {};
    const response = await send(action, { key: auth, ...data }, Number(expected.slice(0, 3)));
    if (role !== "owner") return;
    assert.equal(response.id, post.id);
    if (action === "edit") assert.equal((await read()).title, "Updated");
    if (action === "state" && type === "sale") await read(404);
    else if (action === "state") assert.equal((await read()).status, "closed");
    return;
  }
  if (from !== "open") await state(from);
  await state(to, status);
  const final = status === 200 ? to : from;
  if (final === "withdrawn" || (type === "sale" && final === "closed")) return read(404);
  const saved = await read();
  assert.equal(saved.deleteAt, post.deleteAt);
  if (type === "poll") {
    assert.equal(saved.status, final === "open" ? "open" : "closed");
    if (from === "confirmed" || final === "confirmed") {
      assert.equal(saved.decision.optionId, 1);
      assert.match(await send("event.ics"), /BEGIN:VEVENT/);
    } else await send("event.ics", null, 404);
  } else assert.equal(saved[`${type}State`], final);
  if (final === "claimed") assert.equal(saved.pickupLocation, undefined);
}

async function ballots(env, { group, input }) {
  const { mode, body, counts, action, status, visibility = "live" } = input;
  const { read, send, manage, state, key } = await create(env, "poll", {
    selectionMode: mode === "multiple" || mode === "availability" ? "multiple" : "single",
    allowIfNeeded: mode === "availability", allowBallotChanges: action !== "locked", resultsVisibility: visibility,
  });
  if (action === "anonymous") return send("votes", { optionId: 1 }, 403);
  await read();
  if (group === "vote") {
    await send("votes", body, status);
    const saved = await read();
    assert.deepEqual(saved.options.map(o => o.votes), counts ?? [0, 0]);
    assert.equal(saved.totalVotes, counts ? 1 : 0);
    if (mode === "availability" && counts) assert.equal(saved.options[1].ifNeededVotes, body.ifNeededOptionIds.length);
    return;
  }
  if (action === "closed") {
    await state("closed");
    return send("votes", { optionId: 1 }, status);
  }
  if (action === "no-ballot") return send("ballot", { optionId: 2 }, status);
  await send("votes", { optionId: 1 });
  if (group === "results") {
    const visible = visibility === "live" ? 1 : undefined;
    assert.equal((await read()).totalVotes, visible);
    const owner = await manage();
    assert.equal(owner.totalVotes, visible);
    assert.equal(owner.organizerTally?.totalVotes, visibility === "organizer_first" ? 1 : undefined);
    await state("closed");
    assert.equal((await read()).totalVotes, 1);
  } else if (action.startsWith("edit")) {
    await send("edit", action === "edit-question" ? { key, title: "Changed" } : { key, description: "Changed" }, status);
    assert.equal((await read()).description, status === 200 ? "Changed" : common.description);
  } else {
    const withdraw = ["withdraw", "revote", "mixed-withdraw"].includes(action);
    await send(action === "duplicate" ? "votes" : "ballot",
      withdraw ? { withdraw, ...(action === "mixed-withdraw" ? { optionId: 2 } : {}) } : { optionId: 2 }, status);
    if (action === "revote") await send("votes", { optionId: 2 });
    const saved = await read();
    assert.deepEqual(saved.options.map(o => o.votes), status !== 200 ? [1, 0] : action === "withdraw" ? [0, 0] : [0, 1]);
    assert.equal(saved.totalVotes, action === "withdraw" ? 0 : 1);
  }
}

async function replies(env, { kind, action, status }) {
  const { post, password, manage, state, send, key } = await create(env, "task",
    kind === "task" ? {} : { taskKind: kind, reward: undefined });
  const base = `/api/posts/${post.id}`;
  const social = () => env.request(`${base}/social`);
  if (action !== "cookie") await social();
  const privateItem = ["found", "lost"].includes(kind);
  const contact = { email: "garden@example.invalid", ...(privateItem ? { proof: "Blue ribbon" } : {}) };
  const encryptedContact = await encryptReplyContact(post.contactPublicKey, contact, post.id);
  const reply = { privacyAccepted: action !== "consent", encryptedContact: action === "contact" ? undefined : encryptedContact,
    ...(privateItem !== (action === "wrong-form") ? { privateClaim: true } : { message: "I can help" }) };
  const submit = code => env.request(`${base}/replies`, reply, code);
  if (["completed", "closed"].includes(action)) await state(action);
  if (["cookie", "completed", "closed", "consent", "contact", "wrong-form"].includes(action)) return submit(status);
  await submit(201);
  const view = await social();
  assert.equal(view.replies.length, privateItem ? 0 : 1);
  if (privateItem) assert.equal(view.claimCount, 1);
  else assert.equal(view.replies[0].message, "I can help");
  assert.equal(view.replies[0]?.encryptedContact, undefined);
  const owner = await manage();
  const [decoded] = await decryptReplyContacts(password, owner, post.id);
  assert.equal(decoded.email, contact.email);
  if (privateItem) assert.equal(decoded.proof, contact.proof);
  if (action === "submit") return;
  if (["cooldown", "retry"].includes(action)) {
    await env.advance(action === "retry" ? 60000 : 59999);
    await submit(status);
    assert.equal((await manage()).replies.length, status === 201 ? 2 : 1);
    return;
  }
  const replyId = owner.replies[0].id;
  if (action === "assign-denied") return send("assignment", { replyId }, status);
  await send("assignment", { key, replyId });
  assert.equal((await manage()).assignedReplyId, replyId);
  if (action === "assigned") return submit(status);
  await send("assignment", { key, replyId: null });
  assert.equal((await manage()).taskState, "open");
}

async function stock(env, { action, status }) {
  const { send, read, key } = await create(env, "sale", { quantity: action === "single" ? 1 : 2 });
  const remainingQuantity = { below: -1, zero: 0, full: 2, above: 3 }[action] ?? 1;
  await send("quantity", { key: action === "visitor" ? undefined : key, expected: action === "stale" ? 1 : 2,
    remainingQuantity }, status);
  const saved = await read();
  assert.equal(saved.remainingQuantity, action === "single" ? undefined : status === 200 ? remainingQuantity : 2);
  assert.equal(saved.saleState, action === "zero" ? "claimed" : "open");
}

async function pickup(env, { action, status }) {
  const { post, send, read, key } = await create(env, "sale", { pickupByRequest: true });
  if (action !== "cookie") assert.equal((await read()).pickupLocation, undefined);
  const { applicantPublicKey, privateKeyBundle } = await createPickupApplicantKeyPair();
  const pickupAt = action === "past" ? env.clock() : action === "late" ? post.endsAt + 60000 : env.clock() + hour;
  const request = (action, client) => send("pickup-request", { action }, 200, client);
  const result = await send("pickup-request", { action: "request", pickupAt, applicantPublicKey }, status);
  if (status !== 200) return;
  assert.equal((await request("status")).state, "pending");
  if (action === "pending") return;
  if (action === "cancel") {
    await request("cancel");
    return assert.equal((await request("status")).state, "none");
  }
  const context = `${post.id}:${result.requestId}`;
  const encryptedPickupGrant = await encryptPickupLocationForApplicant(applicantPublicKey, directions, context);
  await send("state", { key, state: "reserved", requestId: result.requestId, encryptedPickupGrant });
  const accepted = await request("status");
  assert.equal(accepted.state, "accepted");
  assert.equal(await decryptPickupLocationForApplicant(privateKeyBundle, applicantPublicKey,
    accepted.encryptedPickupLocation, context), directions);
  const visitor = await env.newPage();
  await read(200, visitor);
  assert.deepEqual(await request("status", visitor), { state: "none" });
  if (action === "release") await send("state", { key, state: "open" });
  if (action === "expire") await env.advance(2 * hour);
  if (action !== "accept") {
    assert.equal((await read()).saleState, "open");
    assert.equal((await request("status")).encryptedPickupLocation, undefined);
  }
}

async function secrets(env, { minutes = 15, action, valid = true }) {
  const { id, payload, password } = await encryptSecret("Garden meeting");
  const { code, verifier } = await generateRevokeCredentials(id);
  const result = await env.request("/api/secrex", { ...payload, expiresInMinutes: minutes }, valid ? 201 : 400,
    env.page, { "X-Secrex-Revoke-Verifier": verifier });
  if (!valid) return;
  assert.equal(result.expiresAt, env.clock() + minutes * 60000);
  assert.equal(result.id, id);
  const session = generateSessionToken();
  const send = (path, data, status) => env.request(`/api/secrex/${id}/${path}`, data, status);
  const claim = (status, values) => send("claim", { claim: payload.claim, session, ...values }, status);
  const revoke = code.split(".")[1];
  if (action === "revoke") {
    await send("revoke", { revoke }, 204);
    return claim(404);
  }
  if (action === "wrong-revoke") await send("revoke", { revoke: generateSessionToken() }, 404);
  if (action === "wrong-password") await claim(404, { claim: generateSessionToken() });
  if (action === "pending-expiry") {
    await env.advance(15 * 60000);
    await env.sweep();
    return claim(404);
  }
  if (action === "capped") await env.advance(14 * 60000);
  const opened = await claim(200);
  assert.equal(opened.remainingMs, action === "capped" ? 60000 : 300000);
  assert.equal(await decryptSecret({ ...opened, id, password }), "Garden meeting");
  if (action === "rival") await claim(404, { session: generateSessionToken() });
  if (action === "wrong-end") await send("end", { session: generateSessionToken() }, 404);
  if (action === "late-revoke") await send("revoke", { revoke }, 404);
  if (action === "destroy") {
    await send("end", { session }, 204);
    return claim(404);
  }
  if (action === "session-expiry") {
    await env.advance(300000);
    await env.sweep();
    return claim(404);
  }
  assert.equal((await claim(200)).expiresAt, opened.expiresAt);
}

async function social(env, { action }) {
  const { post, read } = await create(env, "poll");
  const base = `/api/posts/${post.id}`;
  const like = action.includes("like");
  const url = `${base}/${like ? "likes" : "reports"}`;
  if (action.startsWith("no")) return env.request(url, {}, 403);
  await env.request(`${base}/social`);
  await env.request(url, {});
  await env.request(url, {});
  if (like) return assert.equal((await read()).totalLikes, 1);
  assert.equal((await env.request(`${base}/social`)).hasReported, true);
  if (action === "freeze") {
    for (let n = 2; n <= 6; n++) {
      const visitor = await env.newPage();
      await env.request(`${base}/social`, null, 200, visitor);
      assert.equal((await env.request(url, {}, 200, visitor)).frozen, n === 6);
      await read(n === 6 ? 404 : 200);
    }
  }
}

async function journey(env, type) {
  const { page, newPage, mark, origin } = env;
  mark("publication");
  if (type === "secrex") {
    await page.goto("/secrex?lang=en");
    await page.getByLabel("Secret text", { exact: true }).fill("Garden meeting");
    await page.getByRole("button", { name: "Create secret" }).click();
    const link = page.getByLabel("Share link", { exact: true });
    await link.waitFor();
    const url = new URL(await link.inputValue());
    assert.equal(url.origin, origin);
    assert.match(url.pathname, /^\/secrex\/[A-Za-z0-9_-]{22}$/);
    assert.equal(url.search + url.hash, "");
    const password = await page.getByLabel("Share password", { exact: true }).inputValue();
    mark("visitor");
    const reader = await newPage();
    await reader.goto(url.href);
    await reader.getByLabel("Share password").fill(password);
    await reader.getByRole("button", { name: "View secret" }).click();
    await reader.getByText("Garden meeting", { exact: true }).waitFor();
    await reader.getByRole("button", { name: "End and destroy" }).click();
    await reader.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
    assert.equal(await reader.getByText("Garden meeting", { exact: true }).count(), 0);
    return;
  }
  const collection = type === "sale" ? "sale" : "task";
  await page.goto(`/create/${type}?lang=en`);
  for (const field of ["title", "description"]) await page.locator(`#${collection}-${field}`).fill(common[field]);
  if (type === "sale") await page.locator("#pickup-location").fill(directions);
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator(`#${collection}-retention`).check();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === `${origin}/api/${collection}s` && r.request().method() === "POST"),
    page.locator(`#publish-${collection}`).click(),
  ]);
  assert.equal(response.status(), 201);
  const post = await response.json();
  if (type !== "sale") assert.equal(post.taskKind, type);
  mark("management");
  const path = `/${collection}/${post.id}`;
  await page.waitForURL(url => url.pathname === `${path}/manage`);
  mark("visitor");
  const visitor = await newPage();
  await visitor.goto(`${path}?lang=en`);
  await visitor.getByText(common.title, { exact: true }).first().waitFor();
  if (type === "sale") await visitor.getByText(directions, { exact: true }).first().waitFor();
  else await visitor.locator("#reply-form").waitFor();
}

async function saved(env, type) {
  const { post } = await create(env, type);
  const { page } = env;
  const path = `/${type === "poll" ? "vote" : type}/${post.id}`;
  await page.goto(`${path}?lang=en`);
  await page.getByRole("button", { name: "Save post", exact: true }).first().click();
  await page.getByRole("button", { name: "Remove from saved links", pressed: true }).first().waitFor();
  await page.goto("/saved?lang=en");
  const item = page.locator(`.saved-posts a[href="${path}"]`);
  await item.waitFor();
  const search = page.getByLabel("Search saved links");
  await search.fill("absent");
  await item.waitFor({ state: "hidden" });
  await search.fill("garden");
  await page.locator("#saved-type-filter").selectOption(type);
  await item.waitFor();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await item.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Undo removal" }).click();
  await item.waitFor();
  await page.reload();
  await item.waitFor();
  const stranger = await env.newPage();
  await stranger.goto("/saved?lang=en");
  await stranger.getByText("You have no saved links.", { exact: true }).waitFor();
}

async function due(env, action) {
  const { post, send, key, state, read } = await create(env, "task", { taskDueAt: env.clock() + hour });
  const path = `/api/posts/${post.id}`;
  await env.request(`${path}/social`);
  if (["completed", "closed"].includes(action)) {
    await state(action);
    return send("edit", { key, taskDueAt: null }, 409);
  }
  await env.advance(hour + (action === "before" ? -1 : action === "after" ? 1 : 0));
  if (["clear", "reschedule"].includes(action))
    await send("edit", { key, taskDueAt: action === "clear" ? null : env.clock() + hour });
  const closed = ["at", "after"].includes(action);
  assert.equal((await read()).status, closed ? "closed" : "open");
  const encryptedContact = await encryptReplyContact(post.contactPublicKey, { email: "garden@example.invalid" }, post.id);
  await env.request(`${path}/replies`, { message: "Available", encryptedContact, privacyAccepted: true }, closed ? 409 : 201);
  assert.equal((await read()).replyCount, closed ? 0 : 1);
}

async function windowChecks(env, action) {
  const pickupWindow = { startsAt: env.clock() + hour, endsAt: env.clock() + 2 * hour };
  const { state, send, post } = await create(env, "sale", { pickupWindow, mapVisible: true });
  if (action !== "upcoming") await env.advance(action === "finished" ? 2 * hour : hour);
  if (["reserved", "claimed"].includes(action)) await state(action);
  for (const pickup of ["now", "upcoming"]) {
    for (const path of ["posts", "map"]) {
      const list = await env.request(`/api/${path}/search`, { pickup });
      assert.deepEqual(list.polls.map(p => p.id), action === pickup ? [post.id] : []);
    }
  }
  const available = ["upcoming", "now"].includes(action);
  const calendar = await send("pickup.ics", null, available ? 200 : 404);
  if (available) assert.match(calendar, /BEGIN:VEVENT/);
}

async function bundle({ page, snapshot, mark }, { field, size, valid }) {
  mark("publication");
  await page.goto("/secrex?lang=en");
  const before = await snapshot();
  // Cross the byte boundary without hitting the separate DOM character cap.
  const text = field === "text" ? "é".repeat(Math.floor(size / 2)) + "a".repeat(size % 2) : "Garden";
  await page.getByLabel("Secret text", { exact: true }).fill(text);
  if (field !== "text") {
    const files = Array.from({ length: field === "files" ? size : 1 }, (_, index) => ({
      name: `sample-${index}.txt`, mimeType: "text/plain", buffer: Buffer.alloc(field === "bytes" ? size : 1, 65),
    }));
    await page.locator("#secrex-file").setInputFiles(files);
  }
  const submit = () => page.getByRole("button", { name: "Create secret" }).click();
  if (!valid) {
    mark("refusal");
    if (field === "text") {
      await submit();
      await page.getByRole("status").filter({ hasText: /Enter text|too long/ }).waitFor();
    } else await page.locator("#secrex-file-error").filter({ hasText: /3 files|1 MiB/ }).waitFor();
    assert.deepEqual(await snapshot(), before);
    return;
  }
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/secrex/") && r.request().method() === "POST"), submit(),
  ]);
  assert.equal(response.status(), 201);
  const id = (await response.json()).id;
  const link = page.getByLabel("Share link", { exact: true });
  await link.waitFor();
  assert.equal(new URL(await link.inputValue()).pathname, `/secrex/${id}`);
  const [, payload] = await snapshot();
  assert.deepEqual(payload.map(row => row.id), [id]);
}

async function traffic(env, type) {
  const { post } = await create(env, type);
  const path = `/${type === "poll" ? "vote" : type}/${post.id}`;
  const visits = () => env.request(`/api/visits/${type === "sale" ? "giveaway" : type}/${post.id}`);
  await env.page.goto(path);
  await env.page.reload();
  assert.deepEqual(await visits(), { days7: 1, days30: 1 });
  await (await env.newPage()).goto(path);
  assert.deepEqual(await visits(), { days7: 2, days30: 2 });
  await env.advance(7 * day);
  assert.deepEqual(await env.request("/api/visits"), { days7: 0, days30: 2 });
  await env.advance(23 * day);
  assert.deepEqual(await env.request("/api/visits"), { days7: 0, days30: 0 });
}

async function draft(env, type) {
  const { post, password, key } = await create(env, type, { visibility: "unlisted" });
  const { page } = env;
  await page.goto(`/${type === "poll" ? "vote" : type}/${post.id}/manage?lang=en`);
  await page.getByLabel("Management password").fill(password ?? key);
  const copy = page.getByRole("button", { name: "Copy to new draft" });
  assert.equal(await copy.count(), 0);
  await page.getByRole("button", { name: "Unlock" }).click();
  await copy.click();
  await page.waitForURL(url => url.pathname === (type === "poll" ? "/create" : `/create/${type}`));
  assert.equal(await page.locator(type === "poll" ? "#title" : `#${type}-title`).inputValue(), common.title);
  assert.equal(await page.locator("#post-visibility").inputValue(), "public");
  if (type === "poll") assert.equal(await page.getByLabel("Option 2", { exact: true }).inputValue(), "Pine");
  const stored = await page.evaluate(type => localStorage.getItem(`scaletag-text-draft-${type}`), type);
  for (const value of [password ?? key, post.id, directions]) assert.ok(!stored.includes(value));
}

async function offline({ page, setDisconnected }) {
  await page.goto("/saved?lang=en");
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  // Firefox's Playwright offline flag aborts navigation before the worker sees it.
  // Drop connections at the local origin so every engine exercises the real fetch fallback.
  setDisconnected(true);
  await page.reload();
  await page.getByText("Reconnect to open posts and check their current status.", { exact: true }).waitFor();
  assert.equal(await page.locator("#refresh-saved-statuses").count(), 0);
  setDisconnected(false);
  await page.getByRole("heading", { name: "Saved links", exact: true }).waitFor();
  await page.locator("#saved-status-filter").waitFor({ state: "attached" });
}

export async function exercise(spec, env) {
  const { type, count, kind, ms, valid, delta, path, fields, n } = spec.input;
  switch (spec.group) {
    case "crosscheck": return crosscheck(spec, env, create);
    case "bundle": return bundle(env, spec.input);
    case "draft": return draft(env, type);
    case "traffic": return traffic(env, type);
    case "offline": return offline(env);
    case "journey": return journey(env, type);
    case "saved": return saved(env, type);
    case "due": return due(env, spec.input.action);
    case "window": return windowChecks(env, spec.input.action);
    case "deadline": {
      const time = env.clock() + ms;
      const item = await create(env, type, type === "task" ? { taskDueAt: time } :
        { pickupWindow: { startsAt: env.clock(), endsAt: time } }, valid ? 201 : 400);
      if (valid) {
        const saved = await item.read();
        assert.equal(type === "task" ? saved.taskDueAt : saved.pickupWindow.endsAt, time);
      }
      return;
    }
    case "photo": {
      const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: "blue" } }).png().toBuffer();
      const images = Array(count).fill(`data:image/png;base64,${image.toString("base64")}`);
      const item = await create(env, type, { images, ...(kind ? { taskKind: kind, reward: undefined } : {}) },
        count > 2 || kind ? 400 : 201);
      if (item) {
        const saved = await item.read();
        assert.equal(saved.images.length, count);
        for (const value of saved.images) assert.match(value, /^data:image\/jpeg;base64,/);
      }
      return;
    }
    case "expiry": {
      const item = await create(env, type);
      await env.advance((type === "sale" ? 3 : 30) * day + delta);
      return item.read(delta < 0 ? 200 : 404);
    }
    case "search": {
      const status = Number(spec.expected.slice(0, 3));
      const result = await env.request(`/api/${path}/search`, fields, status);
      if (status === 200) assert.deepEqual(result.polls, []);
      return;
    }
    case "statuses": {
      const { post } = await create(env, "poll");
      const posts = Array.from({ length: n }, (_, i) => ({ type: i % 2 ? "task" : "poll", id: post.id }));
      const status = Number(spec.expected.slice(0, 3));
      const result = await env.request("/api/posts/statuses", { posts }, status);
      if (status === 200) assert.deepEqual(result.statuses, posts.map(p => p.type === "task" ? "unavailable" : "poll_open"));
      return;
    }
    case "ui": return ui(spec.id, env);
    case "publish": return verifyPublication(env, spec.input, spec.expected);
    case "access": case "transition": case "discovery": return postRules(env, spec);
    case "vote": case "ballot": case "results": return ballots(env, spec);
    case "reply": return replies(env, spec.input);
    case "stock": return stock(env, spec.input);
    case "pickup": return pickup(env, spec.input);
    case "secrex": return secrets(env, spec.input);
    case "social": return social(env, spec.input);
    default: assert.fail();
  }
}
