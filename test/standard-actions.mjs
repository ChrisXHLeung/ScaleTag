import assert from "node:assert/strict";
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
    env.advance(action === "retry" ? 60000 : 59999);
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
  if (action === "expire") env.advance(2 * hour);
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
    env.advance(15 * 60000);
    await env.sweep();
    return claim(404);
  }
  if (action === "capped") env.advance(14 * 60000);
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
    env.advance(300000);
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

export async function exercise(spec, env) {
  switch (spec.group) {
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
