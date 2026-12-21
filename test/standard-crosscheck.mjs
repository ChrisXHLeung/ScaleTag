import assert from "node:assert/strict";
import sharp from "sharp";
import { createPickupApplicantKeyPair } from "../public/pickup-crypto.js";

const hour = 3600000;

async function twins(env, create) {
  const title = "Move a bookshelf";
  const publicTask = await create(env, "task", { title, mapVisible: true });
  const hidden = await create(env, "task", { title, visibility: "unlisted", location: undefined });
  const visitor = await env.newPage();
  const page = await visitor.goto(`/task/${hidden.post.id}?lang=en`);
  assert.equal(page.status(), 200);
  assert.match(await page.headerValue("x-robots-tag"), /noindex/);
  await visitor.getByRole("heading", { name: title }).waitFor();
  await env.request(`/api/visits/task/${hidden.post.id}`, null, 404);
  assert.equal((await env.request(`/api/visits/task/${publicTask.post.id}`)).days7, 0);
  for (const path of ["posts", "map"]) {
    const list = await env.request(`/api/${path}/search`, { query: "bookshelf", type: "task" });
    assert.deepEqual(list.polls.map(p => p.id), [publicTask.post.id]);
  }
}

async function managers(env, create) {
  const { post, key, send, read } = await create(env, "sale", { quantity: 4 });
  const second = await env.newPage();
  for (const client of [env.page, second]) {
    const owner = await send("manage", { key }, 200, client);
    assert.equal(owner.remainingQuantity, 4);
  }
  const change = (remainingQuantity, code, client, credential = key) =>
    send("quantity", { key: credential, expected: 4, remainingQuantity }, code, client);
  await change(2, 403, second, "0".repeat(64));
  assert.equal((await change(2, 200, env.page)).remainingQuantity, 2);
  assert.equal((await change(2, 200, second)).remainingQuantity, 2);
  await change(1, 409, second);
  assert.equal((await read()).remainingQuantity, 2);
  assert.equal((await send("manage", { key }, 200, second)).remainingQuantity, 2);
  assert.equal((await env.request(`/api/posts/${post.id}/social`)).remainingQuantity, 2);
  assert.equal((await env.request("/api/posts/search", { type: "sale" })).polls[0].remainingQuantity, 2);
}

async function reapply(env, create) {
  const now = env.clock();
  const { key, read, send, manage } = await create(env, "sale", {
    pickupByRequest: true, pickupWindow: { startsAt: now + 300000, endsAt: now + 2 * hour },
  });
  const visitor = await env.newPage();
  await read(200, visitor);
  async function apply(pickupAt) {
    const { applicantPublicKey } = await createPickupApplicantKeyPair();
    const response = await send("pickup-request", { action: "request", pickupAt, applicantPublicKey }, 200, visitor);
    assert.equal(response.state, "pending");
    assert.equal(response.pickupAt, pickupAt);
    assert.deepEqual((await manage()).pickupRequests.map(p => p.pickupAt), [pickupAt]);
  }
  await apply(now + hour / 2);
  await send("edit", { key, pickupWindow: { startsAt: now + 3 * hour, endsAt: now + 5 * hour } });
  assert.deepEqual((await manage()).pickupRequests, []);
  assert.deepEqual(await send("pickup-request", { action: "status" }, 200, visitor), { state: "none" });
  await apply(now + 4 * hour);
}

async function tally(env, create) {
  const { read, send, manage } = await create(env, "poll", { resultsVisibility: "organizer_first", votingHours: 1 });
  await read();
  await send("votes", { optionId: 1 });
  assert.deepEqual((await manage()).organizerTally, { totalVotes: 1, options: [{ id: 1, votes: 1 }, { id: 2, votes: 0 }] });
  for (const ms of [hour - 1, 1, 1]) {
    await env.advance(ms);
    const visible = ms === 1;
    const result = await read();
    assert.equal(result.resultsHidden, !visible);
    assert.equal(result.totalVotes, visible ? 1 : undefined);
    assert.equal(result.organizerTally, undefined);
    assert.deepEqual(result.options.map(o => o.votes), visible ? [1, 0] : [undefined, undefined]);
  }
}

async function reportUI(env, create, type) {
  const { post, read } = await create(env, type);
  const url = `/${type === "poll" ? "vote" : type}/${post.id}?lang=en`;
  for (let n = 1; n <= 6; n++) {
    const page = await env.newPage();
    await page.goto(url);
    page.once("dialog", dialog => dialog.accept());
    // The sixth response triggers navigation, discarding its protocol body.
    // Observe the real same-origin response before delivering it unchanged.
    let frozen;
    await page.route(`${env.origin}/api/posts/${post.id}/reports`, async route => {
      const response = await route.fetch({ maxRedirects: 0 });
      frozen = (await response.json()).frozen;
      await route.fulfill({ response });
    });
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith(`/api/posts/${post.id}/reports`)),
      page.getByRole("button", { name: "Report this post" }).click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(frozen, n === 6);
    await page.getByText(n === 6 ? "This post has been permanently frozen after reports." :
      "Report submitted.", { exact: true }).first().waitFor();
    await read(n === 6 ? 404 : 200);
  }
}

async function quantityUI(env, quantity) {
  const { page, snapshot } = env;
  await page.goto("/create/sale?lang=en");
  await page.locator("#sale-title").fill("Moving boxes");
  await page.locator("#sale-description").fill("Small boxes");
  await page.locator("#pickup-location").fill("Garden gate");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#sale-retention").check();
  const input = page.locator("#sale-quantity");
  await input.fill(String(quantity));
  const publish = () => page.locator("#publish-sale").click();
  if (![1, 99].includes(quantity)) {
    const before = await snapshot();
    await publish();
    assert.equal(await input.evaluate(el => el.matches(":invalid") && Boolean(el.validationMessage)), true);
    assert.deepEqual(await snapshot(), before);
    return;
  }
  const [response] = await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/sales")), publish()]);
  assert.equal(response.status(), 201);
  const post = await response.json();
  await page.getByRole("heading", { name: "Manage giveaway" }).waitFor();
  page.once("dialog", dialog => dialog.accept());
  if (quantity === 99) {
    const input = page.locator("#sale-remaining-quantity");
    assert.equal(await input.inputValue(), "99");
    await input.fill("0");
    await page.getByRole("button", { name: "Update quantity" }).click();
  } else await page.locator("#claim-sale").click();
  await page.locator("#sale-claimed").waitFor();
  const saved = await env.request(`/api/sales/${post.id}`);
  assert.equal(saved.saleState, "claimed");
  assert.equal(saved.pickupLocation, undefined);
  assert.equal(saved.remainingQuantity, quantity === 1 ? undefined : 0);
}

async function optionsUI(env, count, duplicate) {
  const { page, snapshot } = env;
  await page.goto("/create?lang=en");
  await page.locator("#title").fill("Meeting place");
  await page.locator("#signature").fill("Neighbour");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#retention").check();
  const hours = count === 2 ? 1 : 168;
  await page.locator("#voting-hours").selectOption(String(hours));
  for (let i = 1; i <= count; i++) {
    if (i > 2) await page.locator("#add-option").click();
    await page.getByLabel(`Option ${i}`, { exact: true }).fill(duplicate && i === 2 ? "pLACE 1" : `Place ${i}`);
  }
  assert.equal(await page.locator("#add-option").isDisabled(), count === 12);
  const before = await snapshot();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/polls")), page.locator("#publish").click(),
  ]);
  assert.equal(response.status(), duplicate ? 400 : 201);
  if (duplicate) {
    await page.locator("#form-error").filter({ hasText: /Options must be unique/ }).waitFor();
    assert.deepEqual(await snapshot(), before);
  } else {
    const post = await response.json();
    const saved = await env.request(`/api/polls/${post.id}`);
    assert.equal(saved.options.length, count);
    assert.equal(saved.endsAt - saved.createdAt, hours * hour);
  }
}

async function poster(env, create, type) {
  const { post } = await create(env, type);
  await env.page.goto(`/${type === "poll" ? "vote" : type}/${post.id}?lang=en`);
  const [download] = await Promise.all([env.page.waitForEvent("download"), env.page.locator("#save-poster-btn").click()]);
  const { width, height, format } = await sharp(await download.path()).metadata();
  assert.deepEqual([width, height, format], [2480, 3508, "png"]);
  await download.delete();
}

export async function crosscheck({ id, input }, env, create) {
  const { type, quantity, count, duplicate, lang } = input;
  if (lang) {
    const { page } = env;
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto(`/create?lang=${lang}`);
    assert.equal(await page.locator("#language-select").inputValue(), lang);
    await page.locator("#publish").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    return;
  }
  if (quantity !== undefined) return quantityUI(env, quantity);
  if (count) return optionsUI(env, count, duplicate);
  if (id.endsWith("-poster")) return poster(env, create, type);
  if (type) return reportUI(env, create, type);
  return ({ "task-discovery-twins": twins, "sale-two-managers": managers, "pickup-window-reapply": reapply,
    "poll-organizer-expiry": tally })[id](env, create);
}
