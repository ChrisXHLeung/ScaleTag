import assert from "node:assert/strict";
import fixtures from "./fixtures/standard-cases.json" with { type: "json" };
import { createTaskCredentials, encryptReplyContact, decryptReplyContacts } from "../public/task-crypto.js";
import { createPickupOwnerCredentials, createPickupApplicantKeyPair } from "../public/pickup-crypto.js";

const hour = 3600000;
const common = { title: "Garden club", description: "Community garden tools", signature: "Neighbour",
  location: { latitude: 43.65, longitude: -79.38 }, retentionAccepted: true };
const directions = "Garden gate";

async function pollAvailability({ page, newPage, mark, fault }) {
  const { input, expected } = fixtures.polls[0];
  mark("publication");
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
    page.waitForResponse(r => r.url().endsWith("/api/polls") && r.request().method() === "POST"),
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
}

async function taskLinkOnly({ page, newPage, mark, fault }) {
  const { input, expected } = fixtures.tasks[0];
  mark("publication");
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

async function create(env, type, fields = {}) {
  const body = { ...common };
  let password;
  if (type === "poll") body.options = ["Oak", "Pine"];
  if (type === "sale" && !fields.pickupByRequest) body.pickupLocation = directions;
  if (type === "task" || fields.pickupByRequest) {
    const { password: credential, ...publicCredentials } = type === "task"
      ? await createTaskCredentials() : await createPickupOwnerCredentials(directions);
    password = credential;
    Object.assign(body, publicCredentials);
    if (type === "task" && !fields.taskKind) body.reward = "Tea";
  }
  Object.assign(body, fields);
  const post = await env.request(`/api/${type}s`, body, 201);
  assert.match(post.id, /^[a-f0-9]{24}$/);
  const base = `/api/${type}s/${post.id}`;
  const key = body.authKey ?? post.manageKey;
  const send = (action, data, code, page) => env.request(`${base}/${action}`, data, code, page);
  return { post, key, password, send,
    read: (page) => env.request(base, null, 200, page),
    manage: (page) => send("manage", { key }, 200, page) };
}

async function twins(env) {
  const title = "Move a bookshelf";
  const { post: publicTask } = await create(env, "task", { title, mapVisible: true });
  const { post: hidden } = await create(env, "task", { title, visibility: "unlisted", location: undefined });
  const visitor = await env.newPage();
  const page = await visitor.goto(`/task/${hidden.id}?lang=en`);
  assert.equal(page.status(), 200);
  assert.match(await page.headerValue("x-robots-tag"), /noindex/);
  await visitor.getByRole("heading", { name: title }).waitFor();
  await env.request(`/api/visits/task/${hidden.id}`, null, 404);
  for (const path of ["posts", "map"]) {
    const result = await env.request(`/api/${path}/search`, { query: "bookshelf", type: "task" });
    assert.deepEqual(result.polls.map(p => p.id), [publicTask.id]);
  }
}

async function managers(env) {
  const { key, send, read, manage } = await create(env, "sale", { quantity: 4 });
  const second = await env.newPage();
  assert.equal((await manage()).remainingQuantity, 4);
  assert.equal((await manage(second)).remainingQuantity, 4);
  const change = (remainingQuantity, code, client, credential = key) =>
    send("quantity", { key: credential, expected: 4, remainingQuantity }, code, client);
  await change(2, 403, second, "0".repeat(64));
  assert.equal((await change(2, 200, env.page)).remainingQuantity, 2);
  assert.equal((await change(2, 200, second)).remainingQuantity, 2);
  await change(1, 409, second);
  assert.equal((await read()).remainingQuantity, 2);
  assert.equal((await manage(second)).remainingQuantity, 2);
}

async function reapply(env) {
  const now = env.clock();
  const { key, read, send, manage } = await create(env, "sale", {
    pickupByRequest: true, pickupWindow: { startsAt: now + 300000, endsAt: now + 2 * hour },
  });
  const visitor = await env.newPage();
  await read(visitor);
  async function apply(pickupAt) {
    const { applicantPublicKey } = await createPickupApplicantKeyPair();
    const result = await send("pickup-request", { action: "request", pickupAt, applicantPublicKey }, 200, visitor);
    assert.equal(result.state, "pending");
    assert.equal(result.pickupAt, pickupAt);
    assert.deepEqual((await manage()).pickupRequests.map(p => p.pickupAt), [pickupAt]);
  }
  await apply(now + hour / 2);
  await send("edit", { key, pickupWindow: { startsAt: now + 3 * hour, endsAt: now + 5 * hour } });
  assert.deepEqual((await manage()).pickupRequests, []);
  assert.deepEqual(await send("pickup-request", { action: "status" }, 200, visitor), { state: "none" });
  await apply(now + 4 * hour);
}

async function tally(env) {
  const { read, send, manage } = await create(env, "poll", { resultsVisibility: "organizer_first", votingHours: 1 });
  await read();
  await send("votes", { optionId: 1 });
  assert.deepEqual((await manage()).organizerTally, { totalVotes: 1, options: [{ id: 1, votes: 1 }, { id: 2, votes: 0 }] });
  await env.advance(hour - 1);
  assert.equal((await read()).totalVotes, undefined);
  await env.advance(1);
  const result = await read();
  assert.equal(result.resultsHidden, false);
  assert.equal(result.totalVotes, 1);
  assert.equal(result.organizerTally, undefined);
  assert.deepEqual(result.options.map(o => o.votes), [1, 0]);
}

async function saleClaimed(env) {
  const { page, mark } = env;
  mark("publication");
  await page.goto("/create/sale?lang=en");
  await page.locator("#sale-title").fill("Moving boxes");
  await page.locator("#sale-description").fill("Small boxes");
  await page.locator("#pickup-location").fill(directions);
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#sale-retention").check();
  await page.locator("#sale-quantity").fill("99");
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/sales")), page.locator("#publish-sale").click(),
  ]);
  assert.equal(response.status(), 201);
  const post = await response.json();
  mark("management");
  await page.getByRole("heading", { name: "Manage giveaway" }).waitFor();
  const quantity = page.locator("#sale-remaining-quantity");
  assert.equal(await quantity.inputValue(), "99");
  await quantity.fill("0");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Update quantity" }).click();
  await page.locator("#sale-claimed").waitFor();
  const saved = await env.request(`/api/sales/${post.id}`);
  assert.equal(saved.saleState, "claimed");
  assert.equal(saved.remainingQuantity, 0);
  assert.equal(saved.pickupLocation, undefined);
}

async function privateReply(env, taskKind) {
  const { post, password, manage } = await create(env, "task", { taskKind });
  const visitor = await env.newPage();
  const base = `/api/posts/${post.id}`;
  const social = () => env.request(`${base}/social`, null, 200, visitor);
  await social();
  const found = taskKind === "found";
  const contact = { email: "garden@example.invalid", ...(found ? { proof: "Blue ribbon" } : {}) };
  const encryptedContact = await encryptReplyContact(post.contactPublicKey, contact, post.id);
  await env.request(`${base}/replies`, { privacyAccepted: true, encryptedContact,
    ...(found ? { privateClaim: true } : { message: "I can help" }) }, 201, visitor);
  const view = await social();
  assert.equal(view.replies.length, found ? 0 : 1);
  if (found) assert.equal(view.claimCount, 1);
  else assert.equal(view.replies[0].message, "I can help");
  assert.equal(view.replies[0]?.encryptedContact, undefined);
  const [decoded] = await decryptReplyContacts(password, await manage(), post.id);
  assert.equal(decoded.email, contact.email);
  if (found) assert.equal(decoded.proof, contact.proof);
}

async function secrex({ page, newPage, mark, origin }) {
  mark("publication");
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
}

export const actions = {
  "poll-availability": pollAvailability,
  "task-link-only": taskLinkOnly,
  "task-discovery-twins": twins,
  "sale-two-managers": managers,
  "pickup-window-reapply": reapply,
  "poll-organizer-expiry": tally,
  "sale-ui-claimed": saleClaimed,
  "wanted-reply": env => privateReply(env, "wanted"),
  "found-private-claim": env => privateReply(env, "found"),
  "secrex-destroy": secrex,
};
