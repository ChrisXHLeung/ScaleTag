import test from "node:test";
import assert from "./evidence.mjs";
import { themeChecks, themeProbe } from "./theme.mjs";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createApp } from "../src/app.js";
import { PollStore, DAY } from "../src/store.js";
import { createTaskCredentials, encryptReplyContact } from "../public/task-crypto.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-map-"));
  let now = Date.now();
  const store = new PollStore(directory, { clock: () => now });
  await store.init();
  const server = createApp(store).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Rebuild with the actual origin for same-origin POST requests.
  await new Promise((r) => server.close(r));
  const live = createApp(store, { origin }).listen(
    Number(new URL(origin).port),
    "127.0.0.1",
  );
  await once(live, "listening");
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
  const context = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 43.65, longitude: -79.38 },
  });
  const page = await context.newPage();
  const errors = [],
    requests = [];
  page.on("pageerror", (e) => errors.push(e.message));
  context.on("request", (r) => {
    if (new URL(r.url()).origin !== origin) requests.push(r.url());
  });
  await context.route("https://tiles.openfreemap.org/**", (route) => {
    if (route.request().url().includes("/styles/"))
      return route.fulfill({
        json: {
          version: 8,
          sources: {},
          glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
          layers: [
            {
              id: "background",
              type: "background",
              paint: { "background-color": "#eef3f7" },
            },
          ],
        },
      });
    // Empty protobuf: map interactions and clusters are tested without a network dependency.
    return route.fulfill({
      body: Buffer.alloc(0),
      contentType: "application/x-protobuf",
    });
  });
  t.after(async () => {
    await browser.close();
    await new Promise((r) => live.close(r));
    await rm(directory, { recursive: true, force: true });
  });
  const input = {
    title: "Trees for our street?",
    description: "",
    signature: "Neighbour",
    options: ["Yes", "No"],
    images: [],
    location: { latitude: 43.6532, longitude: -79.3832 },
    mapVisible: true,
  };
  return {
    page,
    context,
    browser,
    store,
    origin,
    errors,
    requests,
    input,
    advance(ms) {
      now += ms;
    },
  };
}

test("Pickup now follows giveaway time boundaries in List and Map", async (t) => {
  const { advance, errors, input, origin, page, store } = await fixture(t);
  const now = store.clock();
  const make = (title, pickupWindow) => store.create({ ...input, title, type: "sale", giveawayVersion: 1,
    pickupLocation: "Library entrance", pickupWindow,
  });
  const current = await make("Available chair", { startsAt: now, endsAt: now + 60000 });
  const future = await make("Scheduled chair", { startsAt: now + 60000, endsAt: now + 120000 });
  const unknown = await make("Unscheduled chair");
  await page.clock.install({ time: new Date(now) });
  await page.goto(`${origin}/PostList`);
  const type = page.locator("#content-type");
  const pickup = page.getByRole("combobox", { name: "Pickup time", exact: true });
  assert.public.equal(await pickup.isVisible(), false);
  await type.selectOption("sale");
  const card = sale => page.locator(`#poll-list a[href="/sale/${sale.id}"]`);
  await card(unknown).waitFor();
  await pickup.selectOption("now");
  await card(unknown).waitFor({ state: "hidden" });
  await card(current).waitFor();
  assert.public.equal(await card(future).count(), 0);

  advance(61000);
  await page.clock.fastForward(61000);
  await card(future).waitFor();
  assert.public.equal(await card(current).count(), 0);

  await mapReady(page);
  const mapped = sale => page.locator(`#mapped-poll-links a[href="/sale/${sale.id}"]`);
  await mapped(future).waitFor({ state: "attached" });
  assert.public.equal(await mapped(unknown).count(), 0);
  assert.public.equal(await mapped(current).count(), 0);
  advance(60000);
  await page.clock.fastForward(60000);
  await page.getByText("No mapped posts match these filters. Try List to see all posts.", { exact: true }).waitFor();
  assert.public.equal(await mapped(future).count(), 0);
  await page.getByRole("button", { name: "List", exact: true }).click();
  assert.public.equal(await pickup.inputValue(), "now");
  await page.getByText("No giveaways match the current pickup time.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Clear all filters", exact: true }).click();
  assert.public.equal(await pickup.isVisible(), false);
  await card(unknown).waitFor();
  assert.public.deepEqual(errors, []);
});

test("pickup timing transitions reconcile a delayed Load more without dropping results", async (t) => {
  const { advance, input, origin, page, store, context } = await fixture(t);
  const now = store.clock();
  const make = (title, startsAt, endsAt) => store.create({ ...input, title, type: "sale", giveawayVersion: 1,
    pickupLocation: "Library entrance", pickupWindow: { startsAt, endsAt },
  });
  for (let i = 0; i < 21; i++) await make(`Stable pickup ${i}`, now, now + 240000);
  advance(1000);
  const expiring = await make("Expiring pickup", now + 1000, now + 60000);
  const beginning = await make("Beginning pickup", now + 60000, now + 120000);
  await page.clock.install({ time: new Date(now + 1000) });
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("sale");
  const pickup = page.getByRole("combobox", { name: "Pickup time", exact: true });
  await pickup.selectOption("now");
  const cards = page.locator("#poll-list .sale-list-card");
  const card = sale => cards.filter({ hasText: sale.title });
  await card(expiring).waitFor();
  const more = page.getByRole("button", { name: "Load more posts", exact: true });
  let entered, release;
  const requested = new Promise(resolve => { entered = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  await context.route("**/api/posts/search", async route => {
    if (route.request().postDataJSON().cursor) {
      entered();
      await delayed;
    }
    await route.continue();
  });
  try {
    await more.click();
    await requested;
    advance(60000);
    await page.clock.fastForward(60000);
  } finally {
    release();
  }
  await card(beginning).waitFor();
  assert.public.equal(await card(expiring).count(), 0);
  assert.public.equal(await cards.count(), 22);
  const last = cards.last();
  const href = await last.getAttribute("href");
  await last.focus();
  advance(60000);
  await page.clock.fastForward(60000);
  await card(beginning).waitFor({ state: "hidden" });
  assert.public.equal(await cards.count(), 21);
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("href")), href);
});

test("upcoming pickup enters the 24-hour range and moves out when it starts", async (t) => {
  const { advance, input, origin, page, store, errors } = await fixture(t);
  const now = store.clock();
  const make = (title, start) => store.create({ ...input, title, type: "sale", giveawayVersion: 1,
    pickupLocation: "Library entrance", pickupWindow: { startsAt: now + start, endsAt: now + start + 120000 },
  });
  const next = await make("Soon pickup", 60000);
  const far = await make("Next-day pickup", DAY + 30000);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.clock.install({ time: new Date(now) });
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("sale");
  const pickup = page.getByRole("combobox", { name: "Pickup time", exact: true });
  const card = sale => page.locator(`#poll-list a[href="/sale/${sale.id}"]`);
  await card(far).waitFor();
  await pickup.selectOption({ label: "Starts in the next 24 hours" });
  await card(far).waitFor({ state: "hidden" });
  await card(next).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  advance(31000);
  await page.clock.fastForward(31000);
  await card(far).waitFor();
  await mapReady(page);
  const link = sale => page.locator(`#mapped-poll-links a[href="/sale/${sale.id}"]`);
  await link(next).waitFor({ state: "attached" });
  await link(far).waitFor({ state: "attached" });
  assert.public.match(await link(next).textContent(), /Pickup window ·/u);
  await page.locator(".mapped-polls summary").click();
  await link(far).focus();
  advance(31000);
  await page.clock.fastForward(31000);
  await link(next).waitFor({ state: "detached" });
  assert.public.equal(await link(far).count(), 1);
  assert.public.equal(await link(far).evaluate(element => document.activeElement === element), true);
  await page.getByRole("button", { name: "List", exact: true }).click();
  assert.public.equal(await pickup.inputValue(), "upcoming");
  await pickup.selectOption("now");
  await card(next).waitFor();
  assert.public.equal(await card(far).count(), 0);
  assert.public.deepEqual(errors, []);
});

async function mapReady(page) {
  await page.getByRole("button", { name: "Map", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector("#poll-map canvas") !== null,
  );
  await page.waitForFunction(() =>
    document
      .querySelector("#map-count")
      .textContent.includes("matching mapped posts"),
  );
}

test("assigned tasks show the same status in PostList and the map links after a reply deadline", async (t) => {
  const { advance, errors, input, origin, page, store } = await fixture(t);
  const { authKey, contactPublicKey, encryptedPrivateKey } = await createTaskCredentials();
  async function assignedTask(title, taskDueAt) {
    const task = await store.create({
      ...input, title, type: "task", options: [], reward: "Coffee", taskDueAt,
      authKey, contactPublicKey, encryptedPrivateKey,
    });
    const encryptedContact = await encryptReplyContact(contactPublicKey, { email: "helper@example.com" }, task.id);
    const reply = await store.reply(task.id, "test-reply-author", { message: "I can help.", encryptedContact });
    await store.setTaskAssignment(task.id, authKey, reply.createdReplyId);
    return task;
  }
  const undated = await assignedTask("Assigned garden task");
  const dated = await assignedTask("Assigned task with a deadline", store.clock() + 60000);
  advance(61000);

  await page.goto(`${origin}/PostList?type=task&lang=en`);
  const listStatus = {};
  for (const task of [undated, dated]) {
    const badge = page.locator(`#poll-list a[href="/task/${task.id}"] .card-top .status-badge`).nth(1);
    await badge.waitFor();
    listStatus[task.title] = await badge.textContent();
  }

  await mapReady(page);
  await page.locator(".mapped-polls summary").click();
  const mapStatus = {};
  for (const task of [undated, dated]) {
    const link = page.locator(`#mapped-poll-links a[href="/task/${task.id}"]`);
    await link.waitFor();
    mapStatus[task.title] = await link.textContent();
  }

  assert.deepEqual({ listStatus, mapStatus }, {
    listStatus: {
      [undated.title]: "Already assigned",
      [dated.title]: "Already assigned",
    },
    mapStatus: {
      [undated.title]: `${undated.title} · Task · Already assigned`,
      [dated.title]: `${dated.title} · Task · Already assigned`,
    },
  });
  assert.public.deepEqual(errors, []);
});

test("empty list and map results can clear filters without changing the view", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const poll = await store.create(input);
  const view = mode => page.getByRole("button", { name: mode, exact: true });
  const reset = page.getByRole("button", { name: "Clear all filters", exact: true });
  const search = page.locator("#post-query");
  const apply = async () => {
    await page.locator("#content-type").selectOption("task");
    await page.getByRole("button", { name: "Ended", exact: true }).click();
    await search.fill("Nonmatching keyword");
    await page.getByRole("button", { name: "Search", exact: true }).click();
  };
  await page.goto(`${origin}/PostList`);
  await page.locator(`#poll-list a[href="/vote/${poll.id}"]`).waitFor();
  assert.public.equal(await reset.count(), 0);
  await page.locator("#nearby").click();
  await page.locator("#nearby[aria-pressed=true]").waitFor();
  await page.locator("#nearby-radius").selectOption("10");
  await apply();
  await page.getByText("No posts match your search.", { exact: true }).waitFor();
  await reset.click({ timeout: 5000 });
  await page.locator(`#poll-list a[href="/vote/${poll.id}"]`).waitFor();
  assert.public.equal(await search.inputValue(), "");
  assert.public.equal(await page.locator("#content-type").inputValue(), "all");
  assert.public.equal(await page.locator("#nearby").getAttribute("aria-pressed"), "false");
  assert.public.equal(await page.locator("#nearby-radius").inputValue(), "100");
  assert.public.equal(await view("List").getAttribute("aria-pressed"), "true");

  await apply();
  await view("Map").click();
  await page.getByText("No mapped posts match these filters.", { exact: false }).waitFor();
  await reset.click({ timeout: 5000 });
  await page.locator(`#mapped-poll-links a[href="/vote/${poll.id}"]`).waitFor({ state: "attached" });
  assert.public.equal(await view("Map").getAttribute("aria-pressed"), "true");
  assert.public.equal(await page.getByRole("button", { name: "All posts", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(page.url(), `${origin}/PostList`);
});

test("canceling a pending nearby lookup allows immediate retry and ignores the old callback", async (t) => {
  const { page, origin } = await fixture(t);
  await page.addInitScript(() => {
    window.locationLookups = [];
    navigator.geolocation.getCurrentPosition = success => window.locationLookups.push(success);
  });
  await page.goto(`${origin}/PostList`);
  const nearby = page.locator("#nearby");
  const cancel = page.getByRole("button", { name: "Cancel nearby search", exact: true });
  await nearby.click();
  await page.waitForFunction(() => window.locationLookups.length === 1);
  await cancel.click({ timeout: 5000 });
  assert.public.equal(await nearby.getAttribute("aria-pressed"), "false");
  await nearby.click();
  await page.waitForFunction(() => window.locationLookups.length === 2);
  await page.evaluate(() => window.locationLookups[0]({ coords: { latitude: 1, longitude: 2 } }));
  await cancel.waitFor();
  assert.equal(await page.locator("#location-privacy").isHidden(), true);

  await page.locator("#content-type").selectOption("sale");
  await page.getByRole("button", { name: "Clear all filters", exact: true }).click();
  assert.public.equal(await nearby.getAttribute("aria-pressed"), "false");
  await nearby.click();
  await page.waitForFunction(() => window.locationLookups.length === 3);
  const result = page.waitForRequest(request => request.url() === `${origin}/api/posts/search` && request.postDataJSON()?.location);
  await page.evaluate(() => {
    window.locationLookups[1]({ coords: { latitude: 3, longitude: 4 } });
    window.locationLookups[2]({ coords: { latitude: 43.65, longitude: -79.38 } });
  });
  assert.deepEqual((await result).postDataJSON().location, { latitude: 43.65, longitude: -79.38 });
  assert.public.equal(await nearby.getAttribute("aria-pressed"), "true");
});

test("an unchanged automatic map refresh keeps keyboard focus on Clear all filters", async (t) => {
  const { page, origin } = await fixture(t);
  let release;
  let requestStarted;
  const pendingRefresh = new Promise(resolve => { requestStarted = resolve; });
  await page.route(`${origin}/api/map/search`, async route => {
    if (release) {
      requestStarted();
      await release;
    }
    await route.continue();
  });
  await page.clock.install();
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("task");
  await page.getByRole("button", { name: "Map", exact: true }).click();
  const clear = page.getByRole("button", { name: "Clear all filters", exact: true });
  await clear.focus();
  await page.locator("#map-count").evaluate(message => {
    window.mapResultUpdated = false;
    new MutationObserver(() => { window.mapResultUpdated = true; }).observe(message, { childList: true });
  });
  let unblock;
  release = new Promise(resolve => { unblock = resolve; });
  try {
    await page.clock.fastForward(31000);
    await pendingRefresh;
    assert.public.equal(await clear.evaluate(button => document.activeElement === button, undefined, { timeout: 5000 }), true);
  } finally {
    unblock();
  }
  await page.waitForFunction(() => window.mapResultUpdated);
  assert.public.equal(await clear.evaluate(button => document.activeElement === button), true);
});

test("background map refresh keeps markers and links visible and Clear all filters keeps focus in map", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const poll = await store.create(input);
  let release;
  let requestStarted;
  const pendingRefresh = new Promise(resolve => { requestStarted = resolve; });
  await page.route(`${origin}/api/map/search`, async route => {
    if (release) {
      requestStarted();
      await release;
    }
    await route.continue();
  });
  await page.clock.install();
  await page.goto(`${origin}/PostList`);
  await page.getByRole("button", { name: "Map", exact: true }).click();
  await mapReady(page);
  await page.locator(`#mapped-poll-links a[href="/vote/${poll.id}"]`).waitFor({ state: "attached" });
  let unblock;
  release = new Promise(resolve => { unblock = resolve; });
  try {
    await page.clock.fastForward(31000);
    await pendingRefresh;
    assert.public.equal(await page.locator(`#mapped-poll-links a[href="/vote/${poll.id}"]`).count(), 1);
  } finally {
    unblock();
  }
  await page.locator(`#mapped-poll-links a[href="/vote/${poll.id}"]`).waitFor({ state: "attached" });
  release = undefined;

  await page.locator("#content-type").selectOption("task");
  const clear = page.getByRole("button", { name: "Clear all filters", exact: true });
  await clear.click();
  assert.public.equal(await page.locator("#map-count").evaluate(el => document.activeElement === el), true);
});

test("a non-cached Back navigation restores the discovery view and public filters only", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const poll = await store.create(input);
  await page.goto(`${origin}/PostList`);
  await page.locator("#nearby").click();
  await page.locator("#nearby[aria-pressed=true]").waitFor();
  await page.locator("#content-type").selectOption("poll");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await page.locator("#post-query").fill("Trees");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await mapReady(page);
  assert.public.deepEqual(await page.evaluate(() => history.state?.scaleTagPostList), {
    mode: "map", type: "poll", status: "open",
  });

  await page.goto(`${origin}/vote/${poll.id}`);
  await page.getByRole("heading", { name: poll.title }).waitFor();
  const results = page.waitForResponse(`${origin}/api/map/search`, { timeout: 5000 });
  await page.goBack();
  assert.public.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0].type), "back_forward");
  assert.public.deepEqual((await results).request().postDataJSON(), { status: "open", type: "poll", query: "" });
  assert.public.equal(await page.getByRole("button", { name: "Map", exact: true }).getAttribute("aria-pressed"), "true");
  assert.public.equal(await page.locator("#post-query").inputValue(), "");
  assert.public.equal(await page.locator("#nearby").getAttribute("aria-pressed"), "false");
  assert.equal(page.url(), `${origin}/PostList`);
  await page.reload();
  assert.public.equal(await page.getByRole("button", { name: "List", exact: true }).getAttribute("aria-pressed"), "true");
  assert.public.equal(await page.locator("#content-type").inputValue(), "all");
});

test("list status tracks displayed results through loading, retry and filtering", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const sample = await store.get((await store.create(input)).id);
  const nextSample = await store.get((await store.create({ ...input, title: "Second page result" })).id);
  let failPage = true;
  let releaseFilter;
  const filter = new Promise(resolve => { releaseFilter = resolve; });
  await page.route("**/api/posts/search", async route => {
    const { status, cursor } = route.request().postDataJSON();
    if (cursor && failPage) return route.fulfill({ status: 503, json: { error: "Pagination failed" } });
    if (cursor) return route.fulfill({ json: { polls: [nextSample] } });
    if (status === "open") {
      await filter;
      return route.fulfill({ status: 503, json: { error: "Filter failed" } });
    }
    if (status === "closed") return route.fulfill({ json: { polls: [] } });
    return route.fulfill({ json: { polls: [sample], nextCursor: "page-two" } });
  });
  await page.goto(`${origin}/PostList`);
  const count = page.locator("#list-count");
  const grid = page.locator("#poll-list");
  const cards = grid.locator("a.poll-list-card");
  const more = page.getByRole("button", { name: "Load more posts", exact: true });
  const statuses = page.getByRole("group", { name: "Post status" });
  try {
    await count.filter({ hasText: "1 post shown" }).waitFor();
    await more.click();
    await page.getByRole("alert").filter({ hasText: "Pagination failed" }).waitFor();
    assert.public.equal(await count.textContent(), "1 post shown");
    assert.public.equal(await cards.count(), 1);
    failPage = false;
    await more.click();
    await more.waitFor({ state: "hidden" });
    assert.public.equal(await count.textContent(), "2 posts shown");
    assert.public.equal(await cards.count(), 2);

    await statuses.getByRole("button", { name: "Open", exact: true }).click();
    assert.public.equal(await count.textContent(), "Finding posts…");
    assert.public.equal(await cards.count(), 0);
  } finally {
    releaseFilter();
  }
  await page.getByRole("alert").filter({ hasText: "Filter failed" }).waitFor();
  assert.public.equal(await count.textContent(), "");
  assert.public.equal(await cards.count(), 0);
  await statuses.getByRole("button", { name: "Ended", exact: true }).click();
  await count.filter({ hasText: "0 posts shown" }).waitFor();
  assert.public.equal(await count.getAttribute("role"), "status");
  assert.public.equal(await grid.getAttribute("aria-live"), null);
});

test("a failed pickup refresh clears the loading status when it supersedes a search", async (t) => {
  const { page, origin } = await fixture(t);
  let releaseSearch;
  let searches = 0;
  const pendingSearch = new Promise(resolve => { releaseSearch = resolve; });
  await page.route("**/api/posts/search", async route => {
    if (route.request().postDataJSON().pickup === "now") {
      if (++searches > 1) return route.fulfill({ status: 503, json: { error: "Pickup refresh failed" } });
      await pendingSearch;
    }
    return route.fulfill({ json: { polls: [] } });
  });
  try {
    await page.goto(`${origin}/PostList?type=sale`);
    const count = page.locator("#list-count");
    await count.filter({ hasText: "0 posts shown" }).waitFor();
    const request = page.waitForRequest(request =>
      request.url().endsWith("/api/posts/search") && request.postDataJSON().pickup === "now");
    await page.locator("#pickup-time").selectOption("now");
    await request;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByRole("alert").filter({ hasText: "Pickup refresh failed" }).waitFor();
    assert.public.equal(await count.textContent(), "");
    await page.getByText("Could not load posts.", { exact: true }).waitFor();
  } finally {
    releaseSearch();
  }
});

test("PostList retries the same failed search and preserves keyboard focus", async (t) => {
  const { page, origin } = await fixture(t);
  await page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = (_success, reject) => {
      window.rejectNearby = () => reject({ code: 1 });
    };
  });
  const requests = [];
  let releaseRetry;
  const pendingRetry = new Promise(resolve => { releaseRetry = resolve; });
  await page.route("**/api/posts/search", async route => {
    const search = route.request().postDataJSON();
    if (search.query !== "garden") return route.fulfill({ json: { polls: [] } });
    const attempt = requests.push(search);
    if (attempt === 2) await pendingRetry;
    return attempt <= 2
      ? route.fulfill({ status: 503, json: { error: `Search failed ${attempt}` } })
      : route.fulfill({ json: { polls: [] } });
  });
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  const type = page.locator("#content-type");
  try {
    await page.goto(`${origin}/PostList?type=poll&status=open`);
    await page.locator("#nearby").click();
    await page.waitForFunction(() => typeof window.rejectNearby === "function");
    const input = page.locator("#post-query");
    await input.fill("garden");
    await input.press("Enter");
    await page.getByRole("alert").filter({ hasText: "Search failed 1" }).waitFor();
    await page.evaluate(() => window.rejectNearby());
    await page.getByRole("button", { name: "Within 100 km", exact: true }).waitFor();
    assert.public.equal(await page.locator("#list-error").textContent(), "Search failed 1");
    await retry.press("Enter", { timeout: 3000 });
    await page.waitForFunction(() => document.querySelector("#list-retry")?.getAttribute("aria-disabled") === "true");
    await retry.dispatchEvent("click");
  } finally {
    releaseRetry();
  }
  await page.getByRole("alert").filter({ hasText: "Search failed 2" }).waitFor();
  assert.public.equal(await retry.evaluate(button => document.activeElement === button), true);
  await retry.press("Enter");
  await page.getByText("No posts match your search.", { exact: true }).waitFor();
  assert.public.equal(await retry.count(), 0);
  assert.public.equal(await type.evaluate(select => document.activeElement === select), true);
  assert.deepEqual(requests, Array(3).fill({ status: "open", type: "poll", query: "garden" }));
});

test("a late retry does not replace a newer PostList search", async (t) => {
  const { page, origin } = await fixture(t);
  let releaseOldRetry;
  let pollRequests = 0;
  const oldRetry = new Promise(resolve => { releaseOldRetry = resolve; });
  await page.route("**/api/posts/search", async route => {
    if (route.request().postDataJSON().type !== "poll") return route.fulfill({ json: { polls: [] } });
    if (++pollRequests > 1) await oldRetry;
    return route.fulfill({ status: 503, json: { error: "Poll request failed" } });
  });
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  try {
    await page.goto(`${origin}/PostList?type=poll`);
    const response = page.waitForResponse(response => response.url().endsWith("/api/posts/search")
      && response.request().postDataJSON().type === "poll");
    await retry.click();
    await page.locator("#content-type").selectOption("task");
    await page.locator("#list-count").filter({ hasText: "0 posts shown" }).waitFor();
    releaseOldRetry();
    await (await response).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.public.equal(await retry.count(), 0);
    assert.public.equal(await page.locator("#list-error").isVisible(), false);
  } finally {
    releaseOldRetry();
  }
});

test("a failed automatic pickup refresh still offers a direct retry", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const now = store.clock();
  const sale = await store.create({
    ...input,
    title: "Fresh pickup giveaway",
    type: "sale",
    giveawayVersion: 1,
    pickupLocation: "Library entrance",
    pickupWindow: { startsAt: now, endsAt: now + 120000 },
  });
  let pickupRequests = 0;
  await page.route("**/api/posts/search", async route => {
    if (route.request().postDataJSON().pickup !== "now") return route.continue();
    if (++pickupRequests === 2) {
      return route.fulfill({ status: 503, json: { error: "Background pickup refresh failed" } });
    }
    return route.continue();
  });
  await page.goto(`${origin}/PostList?type=sale`);
  await page.locator("#pickup-time").selectOption("now");
  const card = page.locator(`#poll-list a[href="/sale/${sale.id}"]`);
  await card.waitFor();
  const updated = await store.create({
    ...input,
    title: "Later pickup giveaway",
    type: "sale",
    giveawayVersion: 1,
    pickupLocation: "Library entrance",
    pickupWindow: { startsAt: now, endsAt: now + 120000 },
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("alert").filter({ hasText: "Background pickup refresh failed" }).waitFor();
  await card.waitFor();
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await retry.click({ timeout: 3000 });
  await page.locator(`#poll-list a[href="/sale/${updated.id}"]`).waitFor();
  assert.public.equal(await retry.count(), 0);
  assert.public.equal(await page.locator("#list-error").isVisible(), false);
});

test("starting, canceling or failing nearby location keeps a failed search retry usable", async (t) => {
  const { page, origin } = await fixture(t);
  await page.addInitScript(() => {
    window.nearbyRejects = [];
    navigator.geolocation.getCurrentPosition = (_success, reject) => {
      window.nearbyRejects.push(() => reject({ code: 1 }));
    };
  });
  let searchAttempts = 0;
  await page.route("**/api/posts/search", route => {
    const body = route.request().postDataJSON();
    if (body.query !== "orchard") return route.fulfill({ json: { polls: [] } });
    if (++searchAttempts === 1) {
      return route.fulfill({ status: 503, json: { error: "Orchard search failed" } });
    }
    return route.fulfill({ json: { polls: [] } });
  });
  await page.goto(`${origin}/PostList`);
  await page.locator("#post-query").fill("orchard");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "Orchard search failed" });
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await alert.waitFor();
  await retry.waitFor();

  await page.locator("#nearby").click();
  await page.getByRole("button", { name: "Cancel nearby search", exact: true }).click();
  assert.public.equal(await alert.isVisible(), true);
  assert.public.equal(await retry.isVisible(), true);

  await page.locator("#nearby").click();
  await page.waitForFunction(() => window.nearbyRejects.length === 2);
  await page.evaluate(() => window.nearbyRejects[1]());
  await page.getByRole("button", { name: "Within 100 km", exact: true }).waitFor();
  assert.public.equal(await alert.isVisible(), true);
  assert.public.equal(await retry.isVisible(), true);

  await retry.click();
  await page.getByText("No posts match your search.", { exact: true }).waitFor();
  assert.public.equal(await retry.count(), 0);
  assert.public.equal(await page.locator("#list-error").isVisible(), false);
});

test("a failed pickup filter switch after pagination resets page count before online recovery", async (t) => {
  const { page, origin, store, input, advance } = await fixture(t);
  for (let i = 0; i < 21; i++) {
    advance(1000);
    const itemNow = store.clock();
    await store.create({
      ...input,
      title: `Paginated giveaway ${i}`,
      type: "sale",
      giveawayVersion: 1,
      pickupLocation: "Library entrance",
      pickupWindow: { startsAt: itemNow, endsAt: itemNow + 240000 },
    });
  }
  await page.goto(`${origin}/PostList?type=sale`);
  const more = page.getByRole("button", { name: "Load more posts", exact: true });
  await more.waitFor();
  await more.click();
  await page.locator("#list-count").filter({ hasText: "21 posts shown" }).waitFor();

  const pickupBodies = [];
  let failPickup = true;
  await page.route("**/api/posts/search", async route => {
    const body = route.request().postDataJSON();
    if (body.pickup === "now") {
      pickupBodies.push(body);
      if (failPickup) {
        failPickup = false;
        return route.fulfill({ status: 503, json: { error: "Initial pickup filter failed" } });
      }
    }
    return route.continue();
  });

  await page.locator("#pickup-time").selectOption("now");
  await page.getByRole("alert").filter({ hasText: "Initial pickup filter failed" }).waitFor();
  pickupBodies.length = 0;

  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.locator("#list-count").filter({ hasText: "20 posts shown" }).waitFor();
  assert.public.equal(pickupBodies.length, 1);
  assert.public.equal("cursor" in pickupBodies[0], false);
});

test("Back restores the activated public result after loading more posts", async (t) => {
  const { page, origin, store, input, advance } = await fixture(t);
  const viewport = { width: 390, height: 720 };
  await page.setViewportSize(viewport);
  const post = await store.create({ ...input, title: "Previously opened post" });
  for (let index = 0; index < 24; index++) {
    advance(1000);
    await store.create({ ...input, title: `Public result ${index}` });
  }
  const path = `/vote/${post.id}`;
  await page.goto(`${origin}/PostList`);
  const result = page.locator(`#poll-list a[href="${path}"]`);
  const more = page.getByRole("button", { name: "Load more posts", exact: true });
  await more.waitFor();
  assert.public.equal(await result.count(), 0);
  await more.click();
  await result.press("Enter");
  await page.getByRole("heading", { name: post.title, exact: true }).waitFor();

  await page.goBack();
  await result.waitFor({ timeout: 5000 });
  assert.public.equal(await result.evaluate(link => document.activeElement === link), true);
  const bounds = await result.boundingBox();
  assert.ok(bounds.y < viewport.height && bounds.y + bounds.height > 0);
  assert.public.equal(await page.locator("#post-query").inputValue(), "");
  assert.public.equal(await page.locator("#nearby").getAttribute("aria-pressed"), "false");
  assert.equal(page.url(), `${origin}/PostList`);

  await page.reload();
  await more.waitFor();
  assert.public.equal(await result.count(), 0);

  await more.click();
  await result.press("Enter");
  await page.getByRole("heading", { name: post.title, exact: true }).waitFor();
  let blockNextPage = true;
  await page.route("**/api/posts/search", route => {
    if (blockNextPage && route.request().postDataJSON().cursor) {
      blockNextPage = false;
      return route.fulfill({ status: 503, json: {} });
    }
    return route.continue();
  });
  await page.goBack();
  await more.waitFor();
  assert.public.equal(blockNextPage, false);
  assert.public.equal(await page.locator("#poll-list a.poll-list-card").count(), 20);
  await more.click();
  await result.waitFor();

  const search = page.locator("#post-query");
  await search.fill(post.title);
  await search.press("Enter");
  await page.getByText("1 post shown", { exact: true }).waitFor();
  await result.press("Enter");
  await page.getByRole("heading", { name: post.title, exact: true }).waitFor();
  const restored = page.waitForRequest(`${origin}/api/posts/search`);
  await page.goBack();
  assert.public.deepEqual((await restored).postDataJSON(), { status: "all", type: "all", query: "" });
  await more.waitFor();
  assert.public.equal(await result.count(), 0);
});

test("the detail-page back link uses the preceding PostList entry, with a normal link for direct visits", async (t) => {
  const { page, context, origin, store, input } = await fixture(t);
  const poll = await store.create(input);
  const detail = `${origin}/vote/${poll.id}`;
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("poll");
  assert.public.equal(await page.evaluate(() => navigation.currentEntry.getState()?.scaleTagPostList), true);
  const card = page.locator(`#poll-list a[href="/vote/${poll.id}"]`);
  await card.click();
  await page.getByRole("heading", { name: poll.title, exact: true }).waitFor();
  await page.evaluate(() => history.pushState(history.state, "", "#results"));
  await page.getByRole("link", { name: "← Back to PostList", exact: true }).press("Enter");
  await page.waitForURL(`${origin}/PostList`);
  await card.waitFor();
  assert.public.equal(await page.locator("#content-type").inputValue(), "poll");
  assert.public.equal(await page.evaluate(() => performance.getEntriesByType("navigation")[0].type), "back_forward");

  const direct = await context.newPage();
  await direct.goto(detail);
  const backLink = direct.getByRole("link", { name: "← Back to PostList", exact: true });
  assert.public.equal(await backLink.getAttribute("href"), "/PostList");
  await backLink.click();
  await direct.waitForURL(`${origin}/PostList`);
  assert.public.equal(await direct.locator("#content-type").inputValue(), "all");
  assert.public.equal(await direct.evaluate(() => performance.getEntriesByType("navigation")[0].type), "navigate");

  await direct.goto(`${origin}/privacy`);
  await direct.goto(detail);
  await backLink.click();
  await direct.waitForURL(`${origin}/PostList`);
  assert.public.equal(await direct.evaluate(() => performance.getEntriesByType("navigation")[0].type), "navigate");

  const legacy = await context.newPage();
  await legacy.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await legacy.goto(`${origin}/PostList`);
  await legacy.locator("#content-type").selectOption("poll");
  await legacy.locator(`#poll-list a[href="/vote/${poll.id}"]`).click();
  await legacy.getByRole("link", { name: "← Back to PostList", exact: true }).click();
  await legacy.waitForURL(`${origin}/PostList`);
  assert.public.equal(await legacy.locator("#content-type").inputValue(), "all");
  assert.public.equal(await legacy.evaluate(() => performance.getEntriesByType("navigation")[0].type), "navigate");

  const { authKey, contactPublicKey, encryptedPrivateKey } = await createTaskCredentials();
  const task = await store.create({
    ...input, authKey, contactPublicKey, encryptedPrivateKey, type: "task", title: "Garden task", options: [], reward: "Coffee",
  });
  const sale = await store.create({
    ...input, type: "sale", title: "Garden tools", options: [], giveawayVersion: 1, pickupLocation: "Library entrance",
  });
  await page.bringToFront();
  for (const post of [task, sale]) {
    await page.locator("#content-type").selectOption(post.type);
    const postCard = page.locator(`#poll-list a[href="/${post.type}/${post.id}"]`);
    await postCard.click();
    await page.getByRole("heading", { name: post.title, exact: true }).waitFor();
    await page.getByRole("link", { name: "← Back to PostList", exact: true }).click();
    await page.waitForURL(`${origin}/PostList`);
    await postCard.waitFor();
    assert.equal(await page.locator("#content-type").inputValue(), post.type);
  }
});

test("a copied public filter link restores only the shareable selections in a new browser", async (t) => {
  const { page, context, browser, origin, store, input } = await fixture(t);
  await context.grantPermissions(["geolocation", "clipboard-read", "clipboard-write"], { origin });
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("sale");
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await page.locator("#pickup-time").selectOption("upcoming");
  await page.locator("#nearby").click();
  await page.locator("#nearby[aria-pressed=true]").waitFor();
  const search = page.locator("#post-query");
  await search.fill("private search phrase");
  await search.press("Enter");

  const copy = page.getByRole("button", { name: "Copy public filter link", exact: true });
  await copy.click({ timeout: 5000 });
  await page.getByText("Link copied.", { exact: true }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied, `${origin}/PostList?type=sale&status=open&pickup=upcoming`);
  assert.equal(page.url(), `${origin}/PostList`);

  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  await copy.click();
  const manual = page.getByRole("textbox", { name: "Public link", exact: true });
  await manual.waitFor();
  assert.equal(await manual.inputValue(), copied);
  assert.public.equal(await manual.evaluate(input => document.activeElement === input && input.selectionEnd === input.value.length), true);

  const recipientContext = await browser.newContext();
  const recipient = await recipientContext.newPage();
  const incoming = recipient.waitForRequest(`${origin}/api/posts/search`);
  await recipient.goto(copied);
  assert.public.deepEqual((await incoming).postDataJSON(), { status: "open", type: "sale", query: "", pickup: "upcoming" });
  assert.public.equal(await recipient.locator("#post-query").inputValue(), "");
  assert.public.equal(await recipient.locator("#nearby").getAttribute("aria-pressed"), "false");
  assert.public.equal(await recipient.locator("#pickup-time").inputValue(), "upcoming");

  await recipient.locator("#content-type").selectOption("task");
  assert.equal(recipient.url(), `${origin}/PostList?type=task&status=open`);
  await recipient.reload();
  assert.public.equal(await recipient.locator("#content-type").inputValue(), "task");
  assert.public.equal(await recipient.locator("#pickup-time").inputValue(), "");

  await recipient.goto(`${origin}/PostList?lang=en&type=bogus&type=sale&status=closed&pickup=now`);
  assert.public.equal(await recipient.locator("#content-type").inputValue(), "all");
  assert.public.equal(await recipient.getByRole("button", { name: "Ended", exact: true }).getAttribute("aria-pressed"), "true");
  assert.public.equal(await recipient.locator("#pickup-time").inputValue(), "");
  assert.equal(recipient.url(), `${origin}/PostList?lang=en&status=closed`);
  await recipient.getByRole("button", { name: "All posts", exact: true }).click();
  assert.equal(recipient.url(), `${origin}/PostList?lang=en`);
  await recipient.locator("#content-type").selectOption("task");
  assert.equal(recipient.url(), `${origin}/PostList?lang=en`);
  await recipient.reload();
  assert.public.equal(await recipient.locator("#content-type").inputValue(), "all");

  const poll = await store.create(input);
  const publicPolls = `${origin}/PostList?type=poll&status=open`;
  await recipient.goto(publicPolls);
  const card = recipient.locator(`#poll-list a[href="/vote/${poll.id}"]`);
  await card.click();
  await recipient.getByRole("link", { name: "← Back to PostList", exact: true }).click();
  await recipient.waitForURL(publicPolls);
  await card.waitFor();
  assert.public.equal(await recipient.locator("#content-type").inputValue(), "poll");
  assert.public.equal(await recipient.getByRole("button", { name: "Open", exact: true }).getAttribute("aria-pressed"), "true");
  await recipientContext.close();
});

test("Back restores the upcoming pickup selection while reload resets it", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const now = store.clock();
  const sale = await store.create({ ...input, type: "sale", giveawayVersion: 1,
    pickupLocation: "Library entrance", pickupWindow: { startsAt: now + 60000, endsAt: now + 120000 },
  });
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("sale");
  const pickup = page.getByRole("combobox", { name: "Pickup time", exact: true });
  await pickup.selectOption("upcoming");
  assert.public.equal(await page.evaluate(() => history.state?.scaleTagPostList?.pickup), "upcoming");
  await page.locator(`#poll-list a[href="/sale/${sale.id}"]`).click();
  await page.getByRole("heading", { name: sale.title, exact: true }).waitFor();
  const results = page.waitForResponse(`${origin}/api/posts/search`, { timeout: 10000 });
  await page.goBack();
  assert.public.equal((await results).request().postDataJSON().pickup, "upcoming");
  assert.public.equal(await pickup.inputValue(), "upcoming");
  await page.reload();
  assert.public.equal(await page.locator("#content-type").inputValue(), "all");
  assert.public.equal(await pickup.isVisible(), false);
});

test("a cached PostList restores its map and refreshes the current filters", async (t) => {
  const { page, origin, store, input, errors } = await fixture(t);
  const poll = await store.create(input);
  await page.goto(`${origin}/PostList`);
  await page.locator("#content-type").selectOption("poll");
  await page.locator("#post-query").fill("Trees");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await mapReady(page);
  const canvas = page.locator("#poll-map canvas");
  await canvas.evaluate(element => { element.dataset.originalCanvas = "yes"; });

  for (let attempt = 0; attempt < 2; attempt++) {
    const incoming = page.waitForResponse(`${origin}/api/map/search`, { timeout: 5000 });
    await page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    assert.public.deepEqual((await incoming).request().postDataJSON(), { status: "all", type: "poll", query: "Trees" });
    assert.public.equal(await canvas.getAttribute("data-original-canvas", { timeout: 5000 }), "yes");
    await page.locator(`#mapped-poll-links a[href="/vote/${poll.id}"]`).waitFor({ state: "attached" });
  }
  assert.public.equal(await page.locator("#post-query").inputValue(), "Trees");
  assert.public.equal(await page.getByRole("button", { name: "Map", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(page.url(), `${origin}/PostList`);
  assert.public.deepEqual(errors, []);
});

test("a cached PostList list updates expired holds without rebuilding results", async (t) => {
  const { page, origin, store, input } = await fixture(t);
  const sale = await store.create({ ...input, type: "sale", giveawayVersion: 1, options: [] });
  await store.setSaleState(sale.id, sale.manageKey, "reserved", sale.createdAt + 60000);
  await page.goto(`${origin}/PostList`);
  const card = page.locator(`#poll-list a[href="/sale/${sale.id}"]`);
  await card.getByText("Reserved", { exact: true }).waitFor();
  await card.evaluate(element => { element.dataset.originalCard = "yes"; });
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await page.clock.setFixedTime(new Date(Date.now() + 120000));
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await card.getByText("Available", { exact: true }).waitFor({ timeout: 5000 });
  assert.public.equal(await card.getAttribute("data-original-card"), "yes");
});

test("map is opt-in, renders real MapLibre markers, filters and provides accessible poll links", async (t) => {
  const f = await fixture(t);
  const poll = await f.store.create(f.input);
  await f.store.create({
    ...f.input,
    mapVisible: false,
    title: "Legacy list-only",
  });
  await f.page.goto(f.origin + "/PostList");
  await f.page.getByRole("link", { name: /Legacy list-only/ }).waitFor();
  assert.public.equal(
    f.requests.length,
    0,
    "List never loads third-party map resources",
  );
  await mapReady(f.page);
  await f.page
    .locator("#map-message")
    .filter({ hasText: "Select a dot" })
    .waitFor();
  assert.ok(f.requests.some((url) => url.includes("/styles/positron")));
  await f.page.locator("#mapped-poll-links a").waitFor({ state: "attached" });
  assert.public.equal(await f.page.locator("#mapped-poll-links a").count(), 1);
  assert.equal(
    await f.page.locator("#mapped-poll-links a").getAttribute("href"),
    `/vote/${poll.id}`,
  );
  // The only marker is centered by fitBounds; click the actual WebGL canvas.
  await f.page.waitForTimeout(600);
  const box = await f.page.locator("#poll-map canvas").boundingBox();
  await f.page
    .locator("#poll-map canvas")
    .click({ position: { x: box.width / 2, y: box.height / 2 } });
  await f.page.locator(".map-poll-link").waitFor();
  assert.public.match(
    await f.page.locator(".map-poll-link").innerText(),
    /Trees for our street/,
  );
  await f.page.getByRole("button", { name: "Ended", exact: true }).click();
  await f.page
    .getByText("No mapped posts match these filters.", { exact: false })
    .waitFor();
  await f.page.getByRole("button", { name: "Open", exact: true }).click();
  await f.page.locator("#map-count").filter({ hasText: "1 of 1" }).waitFor();
  await f.page.getByRole("button", { name: /Within 100 km/ }).click();
  await f.page.locator("#nearby[aria-pressed=true]").waitFor();
  await f.page.locator("#map-count").filter({ hasText: "1 of 1" }).waitFor();
  await f.context.setGeolocation({ latitude: 49.28, longitude: -123.12 });
  await f.page.getByRole("button", { name: /Within 100 km/ }).click();
  await f.page.getByRole("button", { name: /Within 100 km/ }).click();
  await f.page
    .getByText("No mapped posts match these filters.", { exact: false })
    .waitFor();
  await f.page.getByRole("button", { name: "List", exact: true }).click();
  assert.public.equal(await f.page.locator("#map-panel").isVisible(), false);
  assert.public.equal(await f.page.locator("#poll-map canvas").count(), 0);
  assert.public.deepEqual(f.errors, []);
});

test("map handles failure, offline and expiry without retaining markers in PWA caches", async (t) => {
  const f = await fixture(t);
  await f.store.create(f.input);
  await f.page.goto(f.origin + "/PostList");
  await f.page.evaluate(() => navigator.serviceWorker.ready);
  await mapReady(f.page);
  await f.context.setOffline(true);
  await f.page
    .locator("#map-count")
    .filter({ hasText: "You’re offline" })
    .waitFor();
  assert.public.equal(await f.page.locator("#mapped-poll-links a").count(), 0);
  await f.context.setOffline(false);
  await f.page.locator("#map-count").filter({ hasText: "1 of 1" }).waitFor();
  f.advance(30 * DAY);
  await f.page
    .getByRole("button", { name: "Fit all markers", exact: false })
    .click();
  await f.page
    .getByText("No mapped posts match these filters.", { exact: false })
    .waitFor();
  assert.public.equal(await f.page.locator("#mapped-poll-links a").count(), 0);
  const keys = await f.page.evaluate(async () => {
    const urls = [];
    for (const name of await caches.keys())
      for (const req of await (await caches.open(name)).keys())
        urls.push(req.url);
    return urls;
  });
  assert.ok(
    keys.every(
      (url) =>
        !url.includes("/api/") &&
        !url.includes("openfreemap") &&
        !url.includes("/vendor/"),
    ),
  );
  await f.context.route("**/api/map/search", (route) =>
    route.fulfill({ status: 503, json: { error: "Test map unavailable" } }),
    { times: 1 },
  );
  await f.page
    .getByRole("button", { name: "Fit all markers", exact: false })
    .click();
  await f.page
    .locator("#list-error")
    .filter({ hasText: "Test map unavailable" })
    .waitFor();
  await f.page.getByRole("button", { name: "Try again", exact: true }).press("Enter", { timeout: 4000 });
  await f.page.getByText("No mapped posts match these filters.", { exact: false }).waitFor();
  assert.public.equal(await f.page.getByRole("button", { name: "Map", exact: true }).getAttribute("aria-pressed"), "true");
  assert.public.equal(await f.page.getByRole("button", { name: "Try again", exact: true }).count(), 0);
  assert.public.deepEqual(f.errors, []);
});

test("retrying initial map load after online failure still fits markers to bounds", async (t) => {
  const f = await fixture(t);
  await f.store.create(f.input);
  let mapAttempts = 0;
  const searchBodies = [];
  await f.context.route("**/api/map/search", async (route) => {
    searchBodies.push(route.request().postDataJSON());
    if (++mapAttempts <= 2) {
      return route.fulfill({ status: 503, json: { error: `Map load failed ${mapAttempts}` } });
    }
    return route.continue();
  });
  await f.page.goto(f.origin + "/PostList");
  await f.page.getByRole("button", { name: "Map", exact: true }).click();
  await f.page.locator("#list-error").filter({ hasText: "Map load failed 1" }).waitFor();
  await f.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await f.page.locator("#list-error").filter({ hasText: "Map load failed 2" }).waitFor();
  await f.page.getByRole("button", { name: "Try again", exact: true }).click();
  await f.page.locator("#map-count").filter({ hasText: "1 of 1 matching mapped posts" }).waitFor();
  await f.page.locator("#map-message").filter({ hasText: "Select a dot" }).waitFor();
  await f.page.locator("#search-map-center").click();
  await f.page.waitForFunction(() => document.querySelector("#nearby")?.getAttribute("aria-pressed") === "true");
  const lastSearch = searchBodies.at(-1);
  assert.ok(lastSearch?.location);
  assert.ok(Math.abs(lastSearch.location.latitude - f.input.location.latitude) < 1);
  assert.ok(Math.abs(lastSearch.location.longitude - f.input.location.longitude) < 1);
  assert.public.deepEqual(f.errors, []);
});

test("visitors can search a chosen map area without geolocation permission", async (t) => {
  const f = await fixture(t);
  await f.context.clearPermissions();
  await f.page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = () => { throw new Error("Geolocation must not be called"); };
  });
  await f.store.create(f.input);
  await f.store.create({
    ...f.input,
    title: "Far away",
    location: { latitude: 49.28, longitude: -123.12 },
    mapVisible: false,
  });
  await f.page.goto(f.origin + "/PostList");
  await f.page.getByRole("button", { name: "Choose area on map" }).click();
  await f.page.locator("#map-message").filter({ hasText: "Select a dot" }).waitFor();
  await f.page.getByLabel("Search radius").selectOption("2");
  await f.page.getByRole("button", { name: "Search this area" }).click();
  await f.page.getByRole("button", { name: "List", exact: true }).click();
  await f.page.getByRole("link", { name: /Trees for our street/ }).waitFor();
  assert.public.equal(await f.page.getByRole("link", { name: /Far away/ }).count(), 0);
  assert.public.equal(await f.page.getByLabel("Sort posts").inputValue(), "nearest");
  assert.public.deepEqual(f.errors, []);
});

test("link-only publication skips location and public keyword search filters both views", async (t) => {
  const f = await fixture(t);
  await f.context.clearPermissions();
  await f.page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = () => { throw new Error("Geolocation must not be called"); };
  });
  await f.store.create({ ...f.input, title: "Library equipment", description: "A guide to the shared tools" });
  await f.store.create({ ...f.input, title: "Community garden" });
  await f.page.goto(f.origin + "/create");
  await f.page.getByLabel("The question").fill("Shared tools schedule");
  await f.page.getByLabel("Option 1", { exact: true }).fill("Before noon");
  await f.page.getByLabel("Option 2", { exact: true }).fill("After noon");
  await f.page.getByLabel("Your signature").fill("Neighbor");
  await f.page.getByLabel("Post visibility").selectOption("unlisted");
  assert.public.equal(await f.page.locator("#map-consent").isDisabled(), true);
  await f.page.reload();
  assert.public.equal(await f.page.getByLabel("Post visibility").inputValue(), "unlisted");
  assert.public.equal(await f.page.locator("#map-consent").isDisabled(), true);
  await f.page.locator("#retention").check();
  const creation = f.page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === "/api/polls");
  await f.page.getByRole("button", { name: "Publish my poll" }).click();
  const response = await creation;
  assert.public.equal(response.status(), 201);
  const { id } = await response.json();
  const visitor = await f.context.newPage();
  const direct = await visitor.goto(`${f.origin}/vote/${id}`);
  assert.public.equal(direct.status(), 200);
  assert.match(direct.headers()["x-robots-tag"], /noindex/);
  await visitor.getByRole("heading", { name: "Shared tools schedule" }).waitFor();

  await f.page.goto(f.origin + "/PostList");
  await f.page.getByLabel("Search posts").fill("shared TOOLS");
  await f.page.getByRole("button", { name: "Search", exact: true }).click();
  await f.page.getByRole("link", { name: /Library equipment/ }).waitFor();
  assert.public.equal(await f.page.locator("#poll-list a").count(), 1);
  await mapReady(f.page);
  await f.page.getByText("Browse mapped posts without the map", { exact: true }).click();
  assert.public.equal(await f.page.locator("#mapped-poll-links a").count(), 1);
  assert.public.match(await f.page.locator("#mapped-poll-links a").innerText(), /Library equipment/);
  assert.public.deepEqual(f.errors, []);
});

test("mobile layout, explicit publishing consent and rapid view changes", async (t) => {
  const f = await fixture(t);
  await f.store.create({
    ...f.input,
    title: '<img src=x onerror="window.injected=true">',
  });
  await f.page.setViewportSize({ width: 320, height: 740 });
  await f.page.goto(f.origin + "/create");
  assert.public.equal(await f.page.locator("#map-consent").isChecked(), false);
  assert.public.equal(
    await f.page.locator("#map-consent").getAttribute("required"),
    "",
  );
  await f.page.goto(f.origin + "/PostList");
  await mapReady(f.page);
  assert.ok(
    await f.page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  assert.public.equal(await f.page.evaluate(() => window.injected), undefined);
  assert.public.equal(await f.page.locator("#mapped-poll-links img").count(), 0);
  for (let n = 0; n < 3; n++) {
    await f.page.getByRole("button", { name: "List", exact: true }).click();
    await f.page.getByRole("button", { name: "Map", exact: true }).click();
  }
  await f.page.getByRole("button", { name: "List", exact: true }).click();
  await f.page.waitForTimeout(700);
  assert.public.equal(await f.page.locator("#poll-map canvas").count(), 0);
  assert.public.deepEqual(f.errors, []);
});

test("cluster expands and overlapping grid markers expose all polls safely", async (t) => {
  const f = await fixture(t);
  await f.store.create(f.input);
  await f.store.create({
    ...f.input,
    title: "Another question in the same area",
  });
  await f.page.goto(f.origin + "/PostList");
  await mapReady(f.page);
  await f.page
    .locator("#map-message")
    .filter({ hasText: "Select a dot" })
    .waitFor();
  await f.page.waitForTimeout(700);
  const canvas = f.page.locator("#poll-map canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await f.page.waitForTimeout(700);
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await f.page.locator(".map-poll-link").first().waitFor();
  assert.public.equal(await f.page.locator(".map-poll-link").count(), 2);
  assert.public.deepEqual(f.errors, []);

  await f.page.emulateMedia({ reducedMotion: "no-preference" });
  const normalDuration = await f.page.evaluate(async () => {
    const { clusterEaseDuration } = await import("/map.js");
    return {
      defaultMatch: clusterEaseDuration(),
      reduceTrue: clusterEaseDuration(() => ({ matches: true })),
      reduceFalse: clusterEaseDuration(() => ({ matches: false })),
      noMatchMedia: clusterEaseDuration(null),
    };
  });
  assert.public.deepEqual(normalDuration, {
    defaultMatch: 300,
    reduceTrue: 0,
    reduceFalse: 300,
    noMatchMedia: 300,
  });

  await f.page.emulateMedia({ reducedMotion: "reduce" });
  const reducedDuration = await f.page.evaluate(async () => {
    const { clusterEaseDuration } = await import("/map.js");
    return clusterEaseDuration();
  });
  assert.public.equal(reducedDuration, 0);
});

test("the dark theme leaves the map unchanged and its text readable", async (t) => {
  const { context, errors, input, origin, page, store } = await fixture(t);
  const { check, done } = themeChecks();
  await store.create(input);
  await context.addInitScript(themeProbe);
  await page.goto(`${origin}/PostList?lang=en`);
  await page.locator("#theme-toggle").click();
  await mapReady(page);
  await page.locator("#map-message").filter({ hasText: "Select a dot" }).waitFor();
  // As in the marker test: fitBounds centers the only marker.
  await page.waitForTimeout(600);
  const canvas = page.locator("#poll-map canvas");
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await page.locator(".map-poll-link").waitFor();
  await page.locator(".mapped-polls summary").click();
  await page.locator("#mapped-poll-links a").waitFor();
  check("theme with the map open", "dark", await page.evaluate(() => document.documentElement.dataset.theme));
  check("filters and blend modes on the canvas and its ancestors", [], await canvas.evaluate(element => {
    const found = [];
    for (let node = element; node; node = node.parentElement) {
      const { filter, mixBlendMode, opacity } = getComputedStyle(node);
      if (filter !== "none" || mixBlendMode !== "normal" || opacity !== "1")
        found.push([node.id || node.className || node.localName, filter, mixBlendMode, opacity]);
    }
    return found;
  }));
  const texts = await page.locator("#map-panel").evaluate(panel => [...panel.querySelectorAll("*")]
    .filter(element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      element.getBoundingClientRect().width > 1 &&
      [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.data.trim()))
    .map(element => ({
      element: `${element.parentElement.className || element.parentElement.id} > ${element.id || element.className || element.localName}`,
      color: getComputedStyle(element).color,
      background: themeProbe.background(element),
      contrast: Number(themeProbe.contrast(element).toFixed(2)),
    })));
  for (const { element, color, background, contrast } of texts)
    check(`contrast of ${element}`, ">= 4.5", { contrast, color, background }, contrast >= 4.5);
  for (const part of ["map-poll-link > strong", "map-poll-link > span", "map-popup-content > p", "map-message", "map-count"])
    check(`measured ${part}`, true, texts.some(({ element }) => element.includes(part)));
  check("page errors", [], errors);
  done();
});
