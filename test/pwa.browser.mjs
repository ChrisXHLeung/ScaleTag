import test from "node:test";
import assert from "./evidence.mjs";
import { DARK_PAGE, DARK_TEXT, themeChecks, themeProbe, themeState } from "./theme.mjs";
import { chromium } from "playwright";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { PollStore, DAY } from "../src/store.js";
import { SecrexStore } from "../src/secrex-store.js";
import { serviceWorkerSource, STATIC_ASSETS } from "../src/pwa.js";
import { createTaskCredentials } from "../public/task-crypto.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-pwa-"));
  let now = Date.now();
  const store = new PollStore(directory, { clock: () => now });
  await store.init();
  const secrex = new SecrexStore(directory, { clock: () => now });
  await secrex.init();
  let app, nextVersion = false;
  let unavailablePaths = new Map();
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/healthz") {
      // The public ingress does not expose the internal health check.
      res.writeHead(404).end();
    } else if (unavailablePaths.has(pathname)) {
      res.writeHead(unavailablePaths.get(pathname)).end();
    } else if (req.url === "/sw.js" && nextVersion) {
      res.writeHead(200, {
        "Content-Type": "application/javascript",
        "Cache-Control": "no-store",
        "Service-Worker-Allowed": "/",
      });
      res.end(
        serviceWorkerSource().replace(
          "scaletag-static-",
          "scaletag-static-next-",
        ),
      );
    } else app(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = createApp(store, { origin, secrex });
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    secrex.close();
    await rm(directory, { recursive: true, force: true });
  });
  const context = await browser.newContext({
    permissions: ["geolocation"],
    geolocation: { latitude: 0, longitude: 0 },
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  return {
    origin,
    browser,
    context,
    page,
    store,
    errors,
    nextVersion: () => {
      nextVersion = true;
    },
    setUnavailablePath: (paths = [], status = 503) => {
      unavailablePaths = new Map([paths].flat().map(path => [path, status]));
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

async function cachedPaths(page) {
  const urls = await page.evaluate(async () => {
    const result = [];
    for (const name of await caches.keys()) {
      for (const key of await (await caches.open(name)).keys())
        result.push(key.url);
    }
    return result;
  });
  const origin = new URL(page.url()).origin;
  return urls
    .map((value) => {
      const url = new URL(value);
      assert.equal(url.origin, origin, "Never cache third-party resources");
      assert.equal(url.search, "", "Never cache query parameters");
      assert.ok(
        !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/vote/"),
        "Never cache poll data or poll URLs",
      );
      assert.ok(
        !["/", "/create", "/PostList", "/privacy"].includes(url.pathname),
        "Do not cache page responses",
      );
      return url.pathname;
    })
    .sort();
}

test(
  "PWA manifest, icons, static allowlist, online-only data and offline recovery",
  { timeout: 90000 },
  async (t) => {
    const f = await fixture(t);
    const { page, context, origin } = f;
    const response = await context.request.get(
      origin + "/manifest.webmanifest",
    );
    assert.public.equal(response.status(), 200);
    assert.public.match(response.headers()["content-type"], /manifest\+json/);
    const manifest = await response.json();
    assert.public.equal(manifest.id, "/");
    assert.public.equal(manifest.display, "standalone");
    assert.public.equal(manifest.start_url, "/");
    assert.public.equal(
      manifest.icons.filter((icon) => icon.purpose === "any").length,
      2,
    );
    for (const icon of manifest.icons) {
      const image = await context.request.get(origin + icon.src);
      const bytes = await image.body();
      assert.public.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(
        `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`,
        icon.sizes,
      );
    }
    const worker = await context.request.get(origin + "/sw.js");
    assert.public.equal(worker.headers()["service-worker-allowed"], "/");
    assert.public.match(worker.headers()["cache-control"], /no-store/);
    assert.ok(!(await worker.text()).includes("__ASSET_VERSION__"));
    const cdp = await context.newCDPSession(page);
    const appManifest = await cdp.send("Page.getAppManifest");
    assert.public.deepEqual(appManifest.errors, []);
    assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());

    await page.goto(origin + "/create");
    await page.getByLabel("The question").fill("An isolated PWA test?");
    await page
      .getByRole("textbox", { name: "Option 1", exact: true })
      .fill("A");
    await page
      .getByRole("textbox", { name: "Option 2", exact: true })
      .fill("B");
    await page.getByLabel("Your signature").fill("Test");
    await page.locator("#map-consent").check();
    await page.locator("#retention").check();
    await page.getByRole("button", { name: "Publish my poll" }).click();
    await page.waitForURL(/\/vote\/[a-f0-9]{24}/);
    const id = new URL(page.url()).pathname.split("/").at(-1);
    await page.getByRole("radio", { name: "A", exact: true }).check();
    await page.getByRole("button", { name: "Cast my vote" }).click();
    await page.getByRole("button", { name: "Your vote is counted" }).waitFor();
    await page.evaluate(async (id) => {
      await fetch(`/api/polls/${id}/qr.png?download=1`);
      await fetch("/api/polls/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ location: { latitude: 0, longitude: 0 } }),
      });
    }, id);
    assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());
    assert.public.equal((await f.store.get(id)).totalVotes, 1);

    // On the already-open form, offline publication is rejected rather than queued.
    await page.goto(origin + "/create");
    await page.getByLabel("The question").fill("Never submitted offline");
    await page
      .getByRole("textbox", { name: "Option 1", exact: true })
      .fill("A");
    await page
      .getByRole("textbox", { name: "Option 2", exact: true })
      .fill("B");
    await page.getByLabel("Your signature").fill("Test");
    await page.getByRole("button", { name: "Enable location" }).click();
    await page
      .getByText("Location ready. You’re all set to publish.")
      .waitFor();
    await page.locator("#map-consent").check();
    await page.locator("#retention").check();
    await context.setOffline(true);
    await page.getByRole("button", { name: "Publish my poll" }).click();
    await page
      .locator("#form-error")
      .getByText(/offline/)
      .waitFor();
    assert.public.equal(f.store.index.size, 1);
    const voteUrl = `${origin}/vote/${id}?lang=en#ballot`;
    await page.goto(voteUrl);
    await page
      .getByRole("heading", { name: "Connection unavailable." })
      .waitFor();
    assert.ok(
      !(await page.locator("body").innerText()).includes(
        "An isolated PWA test?",
      ),
    );
    const apiOffline = await page.evaluate(async (id) => {
      try {
        await fetch(`/api/polls/${id}`);
        return false;
      } catch {
        return true;
      }
    }, id);
    assert.public.equal(apiOffline, true);
    assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());
    await context.setOffline(false);
    try {
      await page
        .getByRole("heading", { name: "An isolated PWA test?" })
        .waitFor({ timeout: 10000 });
    } catch (error) {
      console.log(
        "Reconnect diagnostics:",
        await page.evaluate(() => ({
          url: location.href,
          online: navigator.onLine,
          heading: document.querySelector("h1")?.textContent,
          scripts: [...document.scripts].map((s) => s.src),
          status: document.querySelector("#offline-status")?.textContent,
          resources: performance
            .getEntriesByType("resource")
            .map((r) => r.name),
        })),
      );
      throw error;
    }
    assert.equal(page.url(), voteUrl);
    assert.public.equal(f.store.index.size, 1); // No queued offline publication on reconnect.

    f.advance(30 * DAY);
    const expired = await page.reload();
    assert.public.equal(expired.status(), 404);
    await page
      .getByRole("heading", { name: "This page is unavailable." })
      .waitFor();
    assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());
    assert.public.deepEqual(f.errors, []);
  },
);

test("the browser restores public draft text and keeps saved post links locally", { timeout: 40000 }, async (t) => {
  const { page, origin } = await fixture(t);
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("Neighborhood draft");
  await page.getByLabel("Option 1", { exact: true }).fill("Morning");
  await page.getByLabel("Option 2", { exact: true }).fill("Evening");
  await page.getByLabel("Your signature").fill("Test");
  await page.getByLabel("Voting duration").selectOption("6");
  await page.getByLabel("Show results").selectOption("after_close");
  await page.locator("#map-consent").check();
  await page.reload();
  assert.public.equal(await page.getByLabel("The question").inputValue(), "Neighborhood draft");
  assert.public.equal(await page.getByLabel("Option 2", { exact: true }).inputValue(), "Evening");
  assert.public.equal(await page.getByLabel("Voting duration").inputValue(), "6");
  assert.public.equal(await page.getByLabel("Show results").inputValue(), "after_close");
  assert.public.equal(await page.locator("#map-consent").isChecked(), false);
  await page.locator("#map-consent").check();
  await page.locator("#retention").check();
  await page.getByRole("button", { name: "Publish my poll" }).click();
  await page.waitForURL(/\/vote\/[a-f0-9]{24}/);
  await page.locator("#results-updated").getByText("Results will appear when voting closes.").waitFor();
  assert.public.equal(await page.locator("#results meter, #results progress").count(), 0);
  const path = new URL(page.url()).pathname;
  await page.getByRole("button", { name: "Save post" }).click();
  await page.getByRole("button", { name: "Remove from saved links", pressed: true }).waitFor();
  await page.goto(`${origin}/saved`);
  const savedLink = page.getByRole("link", { name: "Neighborhood draft" });
  assert.equal(await savedLink.getAttribute("href"), path);
  await page.getByRole("button", { name: "Remove" }).click();
  await savedLink.waitFor({ state: "detached" });
  await page.goto(`${origin}/create`);
  assert.public.equal(await page.getByLabel("The question").inputValue(), "");

  await page.getByLabel("The question").fill("Draft being published");
  await page.getByLabel("Option 1", { exact: true }).fill("Morning");
  await page.getByLabel("Option 2", { exact: true }).fill("Evening");
  await page.getByLabel("Your signature").fill("Test");
  await page.locator("#map-consent").check();
  await page.locator("#retention").check();
  await page.route(`${origin}/api/polls`, async (route) => {
    await page.getByLabel("The question").fill("Newer edit before the response");
    await route.continue();
  }, { times: 1 });
  await page.getByRole("button", { name: "Publish my poll" }).click();
  await page.getByRole("heading", { name: "Draft being published" }).waitFor();
  await page.goto(`${origin}/create`);
  assert.public.equal(await page.getByLabel("The question").inputValue(), "Newer edit before the response");
});

test("poll draft options can be reordered with the keyboard and retain their order on reload", async (t) => {
  const { page, origin } = await fixture(t);
  await page.goto(`${origin}/create`);
  await page.getByLabel("Option 1", { exact: true }).fill("Morning");
  await page.getByLabel("Option 2", { exact: true }).fill("Evening");
  await page.getByRole("button", { name: "Add an option", exact: true }).click();
  await page.getByLabel("Option 3", { exact: true }).fill("Afternoon");
  const firstUp = page.getByRole("button", { name: "Move option 1 up", exact: true });
  await firstUp.waitFor({ timeout: 5000 });
  assert.public.equal(await firstUp.isDisabled(), true);

  const thirdUp = page.getByRole("button", { name: "Move option 3 up", exact: true });
  await thirdUp.focus();
  await page.keyboard.press("Enter");
  const secondUp = page.getByRole("button", { name: "Move option 2 up", exact: true });
  assert.public.equal(await secondUp.evaluate(button => document.activeElement === button), true);
  await page.keyboard.press("Enter");
  const firstDown = page.getByRole("button", { name: "Move option 1 down", exact: true });
  assert.public.equal(await firstDown.evaluate(button => document.activeElement === button), true);
  const reordered = ["Afternoon", "Morning", "Evening"];
  const currentOptions = () => page.locator("#option-inputs .option-input > input").evaluateAll(inputs => inputs.map(input => input.value));
  assert.deepEqual(await currentOptions(), reordered);
  await page.waitForFunction(expected => {
    const draft = JSON.parse(localStorage.getItem("scaletag-text-draft-poll"));
    return JSON.stringify(draft?.choices) === JSON.stringify(expected);
  }, reordered);
  await page.reload();
  await page.getByText("Text draft restored.", { exact: true }).waitFor();
  assert.deepEqual(await currentOptions(), reordered);
});

test("a poll owner can reorder choices until the first vote", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Garden pickup schedule", options: ["Morning", "Evening"], visibility: "unlisted" });
  await page.goto(`${origin}/vote/${poll.id}/manage`);
  await page.getByLabel("Management password").fill(poll.manageKey);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByText("Edit public details", { exact: true }).click();
  for (const width of [390, 320, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(() => [...document.querySelectorAll(".empty-page, .manage-card, .owner-edit .form-card, .owner-edit input, .owner-edit button")]
      .filter(element => element.getBoundingClientRect().right > innerWidth)
      .map(element => [element.id || element.className, Math.ceil(element.getBoundingClientRect().right)]));
    assert.public.deepEqual(overflow, [], `Owner edit controls must fit a ${width}px viewport`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await page.setViewportSize({ width: 320, height: 844 });
  const images = page.locator("#owner-images");
  await images.setInputFiles({
    name: `${"long-filename-".repeat(10)}.png`,
    mimeType: "image/png",
    buffer: await readFile("public/icons/icon-192.png"),
  });
  assert.public.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await images.setInputFiles([]);
  await page.getByRole("button", { name: "Move option 1 down", exact: true }).click({ timeout: 5000 });
  await page.getByLabel("Title", { exact: true }).fill("LongTitle".repeat(15));
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("Changes saved.", { exact: true }).waitFor();
  assert.public.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await page.goto(`${origin}/vote/${poll.id}`);
  assert.public.deepEqual(await page.locator("#vote-options label").allTextContents().then(labels => labels.map(label => label.trim())), ["Evening", "Morning"]);
  await page.getByRole("radio", { name: "Evening", exact: true }).check();
  await page.getByRole("button", { name: "Cast my vote" }).click();
  await page.getByRole("button", { name: "Your vote is counted" }).waitFor();
  await page.goto(`${origin}/vote/${poll.id}/manage`);
  await page.getByLabel("Management password").fill(poll.manageKey);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByText("Edit public details", { exact: true }).click();
  await page.getByText("The poll question and options can change only before the first vote and before voting closes.", { exact: true }).waitFor();
  assert.public.equal(await page.locator(".poll-option-order").count(), 0);
});

test("poll edits keep keyboard focus during save, on retry, and after confirmation", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Pickup schedule", options: ["Morning", "Evening"], visibility: "unlisted" });
  const endpoint = `${origin}/api/polls/${poll.id}/edit`;
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let attempts = 0;
  await page.route(endpoint, async (route) => {
    attempts++;
    if (attempts === 1) {
      await first.promise;
      await route.fulfill({ status: 503, json: { error: "Try saving again." } });
    } else {
      if (attempts === 2) await second.promise;
      await route.continue();
    }
  });
  try {
    await page.goto(`${origin}/vote/${poll.id}/manage`);
    await page.getByLabel("Management password").fill(poll.manageKey);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.getByText("Edit public details", { exact: true }).click();
    const form = page.locator("#owner-edit-form");
    const save = form.getByRole("button", { name: "Save changes", exact: true });
    const focused = (control) => control.evaluate(element => element === document.activeElement);
    await page.getByLabel("Title", { exact: true }).fill("New pickup schedule");
    const request = page.waitForRequest(endpoint);
    await save.press("Enter");
    await request;
    assert.public.equal(await focused(save), true, "Waiting for a response must keep the save button focused");
    assert.public.equal(await save.getAttribute("aria-disabled"), "true");
    await form.evaluate(element => element.requestSubmit());
    first.resolve();
    await form.getByRole("alert").waitFor();
    assert.equal(await focused(save), true, "A failed save must leave the button available for keyboard retry");
    assert.public.equal(await save.isEnabled(), true);

    const retry = page.waitForRequest(endpoint);
    await save.press("Enter");
    await retry;
    const copy = page.getByRole("button", { name: "Copy public link", exact: true });
    await copy.focus();
    second.resolve();
    await form.getByText("Changes saved.", { exact: true }).waitFor();
    assert.public.equal(await focused(copy), true, "Saving must respect focus moved to another control");
    assert.public.equal(attempts, 2, "A pending request must block duplicate submits");
    await page.getByRole("heading", { name: "New pickup schedule", exact: true }).waitFor();

    await page.getByLabel("Title", { exact: true }).fill("Final pickup schedule");
    await save.press("Enter");
    await page.getByRole("heading", { name: "Final pickup schedule", exact: true }).waitFor();
    assert.public.equal(await focused(save), true, "A completed save must keep the same button focused");

    await store.setPollState(poll.id, poll.manageKey, "closed");
    await page.getByLabel("Description", { exact: true }).fill("Pickup times are final.");
    await save.press("Enter");
    await page.getByText("Voting closed", { exact: true }).waitFor();
    assert.public.equal(await focused(save), true, "Refreshing the editor for a closed poll must restore save focus");
    assert.public.equal(await page.getByRole("button", { name: "End voting now", exact: true }).count(), 0);
    assert.public.equal(await page.locator("#owner-title").getAttribute("readonly"), "");
  } finally {
    first.resolve();
    second.resolve();
  }
});

test("poll state actions leave keyboard focus on the outcome or available retry", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Vote on pickup times", options: ["Morning", "Evening"], visibility: "unlisted" });
  const endpoint = `${origin}/api/polls/${poll.id}/state`;
  const pending = Promise.withResolvers();
  let attempts = 0;
  await page.route(endpoint, async (route) => {
    attempts++;
    if (attempts === 1) {
      await pending.promise;
      await route.fulfill({ status: 503, json: { error: "Try the action again." } });
    } else {
      await route.continue();
    }
  });
  try {
    await page.goto(`${origin}/vote/${poll.id}/manage`);
    await page.getByLabel("Management password").fill(poll.manageKey);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    const endVoting = page.getByRole("button", { name: "End voting now", exact: true });
    const takeDown = page.getByRole("button", { name: "Take down", exact: true });
    const focused = (control) => control.evaluate(element => element === document.activeElement);

    page.once("dialog", dialog => dialog.dismiss());
    await endVoting.press("Enter");
    assert.public.equal(await focused(endVoting), true, "Cancelling must return focus to the action");

    page.once("dialog", dialog => dialog.accept());
    const request = page.waitForRequest(endpoint);
    await endVoting.press("Enter");
    await request;
    assert.public.equal(await focused(endVoting), true, "Waiting for the action must keep the button focused");
    assert.public.equal(await takeDown.getAttribute("aria-disabled"), "true");
    let duplicateConfirmation = false;
    const checkDuplicate = async (dialog) => {
      duplicateConfirmation = true;
      await dialog.dismiss();
    };
    page.on("dialog", checkDuplicate);
    await endVoting.press("Enter");
    page.off("dialog", checkDuplicate);
    assert.public.equal(duplicateConfirmation, false);
    pending.resolve();
    await page.getByText("Try the action again.", { exact: true }).waitFor();
    assert.public.equal(await focused(endVoting), true);
    assert.public.equal(await endVoting.isEnabled(), true);
    assert.public.equal(attempts, 1, "Cancelling or activating a pending action must not send another request");

    page.once("dialog", dialog => dialog.accept());
    await endVoting.press("Enter");
    const closed = page.getByText("Voting closed", { exact: true });
    await closed.waitFor();
    assert.public.equal(await focused(closed), true, "Closing must focus the result when the trigger disappears");

    page.once("dialog", dialog => dialog.accept());
    await takeDown.press("Enter");
    const withdrawn = page.getByRole("heading", { name: "This poll has been taken down.", exact: true });
    await withdrawn.waitFor();
    assert.public.equal(await focused(withdrawn), true, "Withdrawal must focus the replacement view");
    await page.keyboard.press("Tab");
    assert.public.equal(await focused(page.getByRole("link", { name: "Back to PostList", exact: true })), true);
  } finally {
    pending.resolve();
  }
});

test("a new multi-choice poll restores its draft and accepts all selected options", async (t) => {
  const { page, origin, errors } = await fixture(t);
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("When can we meet?");
  await page.getByLabel("Option 1", { exact: true }).fill("Friday");
  await page.getByLabel("Option 2", { exact: true }).fill("Saturday");
  await page.getByLabel("Your signature").fill("Test");
  const mode = page.getByLabel("Ballot type", { exact: true });
  await mode.selectOption("multiple", { timeout: 3500 });
  await page.waitForFunction(() => localStorage.getItem("scaletag-text-draft-poll")?.includes("multiple"));
  await page.reload();
  assert.public.equal(await mode.inputValue(), "multiple");
  await page.locator("#post-visibility").selectOption("unlisted");
  await page.locator("#retention").check();
  await page.getByRole("button", { name: "Publish my poll" }).click();
  const submit = page.getByRole("button", { name: "Cast my vote" });
  await submit.click();
  await page.getByText("Please select at least one option.", { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "Friday", exact: true }).check();
  await page.getByRole("checkbox", { name: "Saturday", exact: true }).check();
  await submit.press("Enter");
  await page.getByRole("button", { name: "Your vote is counted" }).waitFor();
  assert.public.equal(await page.locator("#total-votes").textContent(), "Ballots submitted: 1");
  assert.public.deepEqual(await page.locator("#results meter").evaluateAll(meters => meters.map(meter => [meter.value, meter.max])), [[1, 1], [1, 1]]);
  assert.public.deepEqual(errors, []);
});

test("keyboard voting preserves focus and rejects stale results during submission", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Pickup poll", options: ["Morning", "Evening"], visibility: "unlisted" });
  const endpoint = `${origin}/api/polls/${poll.id}`;
  const failure = Promise.withResolvers();
  const stale = Promise.withResolvers();
  let attempts = 0;
  let holdRefresh = false;
  await page.route(endpoint, async (route) => {
    if (!holdRefresh) return route.continue();
    holdRefresh = false;
    await stale.promise;
    return route.continue();
  });
  await page.route(`${endpoint}/votes`, async (route) => {
    if (++attempts === 1) {
      await failure.promise;
      return route.fulfill({ status: 503, json: { error: "Try voting again." } });
    }
    return route.continue();
  });
  try {
    await page.goto(`${origin}/vote/${poll.id}`);
    const option = page.getByRole("radio", { name: "Morning", exact: true });
    const submit = page.locator("#cast-vote");
    const focused = control => control.evaluate(element => element === document.activeElement);
    await option.press("Space");
    const first = page.waitForRequest(`${endpoint}/votes`);
    await submit.press("Enter");
    await first;
    assert.equal(await focused(submit), true, "Pending vote submission must retain keyboard focus");
    assert.public.equal(await submit.getAttribute("aria-disabled"), "true");
    await page.locator("#vote-form").evaluate(form => form.requestSubmit());
    failure.resolve();
    await page.getByText("Try voting again.", { exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector("#cast-vote").hasAttribute("aria-disabled"));
    assert.public.equal(await focused(submit), true);
    assert.public.equal(await option.isChecked(), true);
    assert.public.equal(attempts, 1);

    holdRefresh = true;
    const refresh = page.waitForRequest(endpoint);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    const request = await refresh;
    const cancelled = page.waitForEvent("requestfailed", { predicate: failed => failed === request });
    await submit.press("Enter");
    await cancelled;
    stale.resolve();
    const confirmation = page.locator("#vote-message");
    await confirmation.getByText(/This browser has already voted/).waitFor();
    assert.public.equal(await focused(confirmation), true);
    assert.public.equal(await submit.isDisabled(), true);
    await page.locator("#vote-form").evaluate(form => form.requestSubmit());
    assert.public.equal(attempts, 2);
    await page.locator("#total-votes").getByText("1 vote", { exact: true }).waitFor();
  } finally {
    failure.resolve();
    stale.resolve();
  }
});

test("a stale draft keeps local edits and requires a choice before replacing saved text", async (t) => {
  const { page, context, origin } = await fixture(t);
  const other = await context.newPage();
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("Shared starting draft");
  await page.getByText("Text draft saved on this browser.").waitFor();
  await other.goto(`${origin}/create`);
  await other.getByLabel("The question").fill("Newer saved draft");
  await other.getByLabel("Post visibility").selectOption("unlisted");
  await other.getByText("Text draft saved on this browser.").waitFor();
  const key = "scaletag-text-draft-poll";
  const read = () => page.evaluate(key => localStorage.getItem(key), key);
  const saved = await read();
  await page.getByLabel("The question").fill("Unmerged local edit");
  const load = page.getByRole("button", { name: "Load saved draft", exact: true });
  const keep = page.getByRole("button", { name: "Replace saved draft", exact: true });
  await keep.waitFor({ timeout: 5000 });
  assert.equal(await read(), saved);
  assert.public.equal(await page.getByLabel("The question").inputValue(), "Unmerged local edit");

  page.once("dialog", dialog => dialog.dismiss());
  await keep.click();
  assert.equal(await read(), saved);
  page.once("dialog", dialog => dialog.accept());
  await load.click();
  await page.getByText("Text draft restored.").waitFor();
  assert.public.equal(await page.getByLabel("The question").inputValue(), "Newer saved draft");
  assert.public.equal(await page.getByLabel("Post visibility").inputValue(), "unlisted");
  assert.equal(await page.locator(".post-location-fields").isHidden(), true);

  await other.getByLabel("The question").fill("Still newer saved draft");
  await page.getByLabel("The question").fill("Explicit replacement");
  await keep.waitFor();
  page.once("dialog", dialog => dialog.accept());
  await keep.click();
  await page.getByText("Text draft saved on this browser.").waitFor();
  assert.match(await read(), /Explicit replacement/);
});

test("clearing or publishing from a stale create tab preserves another tab's draft", async (t) => {
  const { page, context, origin } = await fixture(t);
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("Old tab poll to publish");
  await page.getByLabel("Option 1", { exact: true }).fill("First choice");
  await page.getByLabel("Option 2", { exact: true }).fill("Second choice");
  await page.getByLabel("Your signature").fill("Draft test");
  await page.getByLabel("Post visibility").selectOption("unlisted");
  const other = await context.newPage();
  await other.goto(`${origin}/create`);
  await other.getByLabel("The question").fill("Keep this newer draft");
  await other.getByText("Text draft saved on this browser.").waitFor();
  const read = () => other.evaluate(() => localStorage.getItem("scaletag-text-draft-poll"));
  const newer = await read();

  await page.getByRole("button", { name: "Clear draft", exact: true }).click();
  assert.equal(await read(), newer);
  assert.public.equal(await page.getByLabel("The question").inputValue(), "Old tab poll to publish");
  await page.getByRole("button", { name: "Replace saved draft", exact: true }).waitFor({ timeout: 5000 });
  await page.locator("#retention").check();
  await page.getByRole("button", { name: "Publish my poll" }).click();
  await page.getByRole("heading", { name: "Manage this poll" }).waitFor();
  assert.equal(await read(), newer);
});

test("owners can copy public text to a new draft without copying publication details", { timeout: 40000 }, async (t) => {
  const { page, origin, store, errors, context } = await fixture(t);
  const poll = await store.create({
    title: "Neighborhood meetup", description: "Bring a book.", signature: "Jules",
    options: ["Morning", "Afternoon"], visibility: "unlisted", votingHours: 6,
    resultsVisibility: "after_close", images: ["https://example.test/old-picture.jpg"],
    location: { latitude: 12.3456, longitude: 78.9123 },
  });
  const copy = page.getByRole("button", { name: "Copy to new draft" });
  const management = `${origin}/vote/${poll.id}/manage`;
  await page.goto(`${origin}/vote/${poll.id}`);
  await page.getByRole("heading", { name: poll.title }).waitFor();
  assert.public.equal(await copy.count(), 0);
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("My existing draft");
  const draftKey = "scaletag-text-draft-poll";
  let before = await page.evaluate((key) => localStorage.getItem(key), draftKey);
  await page.goto(management);
  assert.public.equal(await copy.count(), 0);
  await page.getByLabel("Management password").fill(poll.manageKey);
  await page.getByRole("button", { name: "Unlock" }).click();
  page.once("dialog", (dialog) => dialog.dismiss());
  await copy.click();
  assert.equal(page.url(), management);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), draftKey), before);

  const other = await context.newPage();
  await other.goto(`${origin}/create`);
  const nextDialog = page.waitForEvent("dialog");
  const copying = copy.click();
  const dialog = await nextDialog;
  await other.getByLabel("The question").fill("Newer draft from another tab");
  await dialog.accept();
  await copying;
  await page.getByText("The draft changed in another tab. Try again.").waitFor();
  assert.equal(page.url(), management);
  before = await page.evaluate((key) => localStorage.getItem(key), draftKey);
  assert.match(before, /Newer draft from another tab/);
  await other.close();

  await page.evaluate(() => {
    window.restoreDraftStorage = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, ...args) {
      if (key.startsWith("scaletag-text-draft-")) throw new DOMException("Disabled", "QuotaExceededError");
      return window.restoreDraftStorage.call(this, key, ...args);
    };
  });
  page.once("dialog", (dialog) => dialog.accept());
  await copy.click();
  await page.getByText("This browser cannot store this item.").waitFor();
  assert.equal(page.url(), management);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), draftKey), before);
  await page.evaluate(() => { Storage.prototype.setItem = window.restoreDraftStorage; });

  page.once("dialog", (dialog) => dialog.accept());
  await copy.click();
  await page.waitForURL(`${origin}/create`);
  assert.equal(await page.getByLabel("The question").inputValue(), poll.title);
  assert.public.equal(await page.locator("#description").inputValue(), "Bring a book.");
  assert.public.equal(await page.getByLabel("Option 2", { exact: true }).inputValue(), "Afternoon");
  assert.equal(await page.getByLabel("Your signature").inputValue(), "Jules");
  assert.public.equal(await page.getByLabel("Voting duration").inputValue(), "168");
  assert.public.equal(await page.getByLabel("Show results").inputValue(), "live");
  assert.public.equal(await page.getByLabel("Post visibility").inputValue(), "public");
  assert.public.equal(await page.locator("#map-consent").isChecked(), false);
  assert.public.equal(await page.locator("#retention").isChecked(), false);
  const snapshot = await page.evaluate((key) => localStorage.getItem(key), draftKey);
  for (const value of [poll.manageKey, poll.id, "old-picture.jpg", "12.3456", "78.9123", "after_close", "unlisted"]) {
    assert.public.equal(snapshot.includes(value), false);
  }
  assert.public.equal(store.storedCount(), 1);
  await page.locator("#map-consent").check();
  await page.locator("#retention").check();
  const response = page.waitForResponse((res) => res.url() === `${origin}/api/polls` && res.request().method() === "POST");
  await page.getByRole("button", { name: "Publish my poll" }).click();
  const published = await (await response).json();
  await page.getByRole("heading", { name: "Manage this poll" }).waitFor();
  assert.notEqual(published.id, poll.id);
  assert.notEqual(published.manageKey, poll.manageKey);
  assert.public.equal(store.storedCount(), 2);

  const { password, ...credentials } = await createTaskCredentials();
  const task = await store.create({
    ...credentials, type: "task", title: "Help with books", description: "Sort books by author.",
    signature: "Jules", reward: "Coffee", options: [], visibility: "unlisted",
  });
  await page.goto(`${origin}/task/${task.id}/manage`);
  await page.getByLabel("Management password").fill(password);
  await page.getByRole("button", { name: "Unlock" }).click();
  await copy.click();
  await page.waitForURL(`${origin}/create/task`);
  assert.equal(await page.locator("#task-title").inputValue(), task.title);
  assert.equal(await page.locator("#task-description").inputValue(), task.description);
  assert.equal(await page.locator("#task-reward").inputValue(), task.reward);
  assert.equal(await page.locator("#task-name").inputValue(), task.signature);
  assert.public.equal(await page.getByLabel("Post visibility").inputValue(), "public");

  const giveaway = await store.create({
    type: "sale", giveawayVersion: 1, title: "Free books", description: "Two used books.",
    signature: "Jules", pickupLocation: "Old pickup address", options: [], visibility: "unlisted",
    pickupWindow: { startsAt: Date.now() + 3600000, endsAt: Date.now() + 7200000 },
  });
  await page.goto(`${origin}/sale/${giveaway.id}/manage`);
  await page.getByLabel("Management password").fill(giveaway.manageKey);
  await page.getByRole("button", { name: "Unlock" }).click();
  await copy.click();
  await page.waitForURL(`${origin}/create/sale`);
  assert.equal(await page.locator("#sale-title").inputValue(), giveaway.title);
  assert.equal(await page.locator("#sale-description").inputValue(), giveaway.description);
  assert.equal(await page.locator("#sale-name").inputValue(), giveaway.signature);
  assert.equal(await page.locator("#pickup-location").inputValue(), "");
  assert.public.equal(await page.locator("#sale-pickup-start").inputValue(), "");
  assert.public.equal(await page.locator("#sale-pickup-end").inputValue(), "");
  assert.public.deepEqual(errors, []);
});

test("a saved status filter explains when matching links could not be checked", async (t) => {
  const { store, page, origin, setUnavailablePath } = await fixture(t);
  const poll = await store.create({ title: "Pickup poll", options: ["Morning", "Evening"], visibility: "unlisted" });
  const other = await store.create({ title: "Pickup backup", options: ["Yes", "No"], visibility: "unlisted" });
  const saved = [poll, other].map(({ id, title }) => ({ path: `/vote/${id}`, title }));
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), saved);
  await page.goto(`${origin}/saved`);
  const row = page.getByRole("link", { name: poll.title, exact: true });
  await page.getByText("Open for votes", { exact: true }).first().waitFor();
  const filter = page.getByLabel("Link status", { exact: true });
  const search = page.getByRole("searchbox");
  const incomplete = page.getByRole("status").filter({ hasText: "Some matching links could not be checked." });
  const noMatches = page.getByText("No saved links match these filters.", { exact: true });
  await search.fill("Pickup");
  await filter.selectOption("available");
  await filter.focus();
  setUnavailablePath("/api/posts/statuses");
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await incomplete.waitFor({ timeout: 5000 });
  assert.public.equal(await filter.evaluate(element => element === document.activeElement), true);
  assert.public.equal(await row.count(), 0);
  assert.public.equal(await noMatches.count(), 0);

  await search.fill("Does not match");
  await noMatches.waitFor();
  assert.public.equal(await incomplete.count(), 0);
  await search.fill("Pickup");
  await filter.selectOption("unverified");
  await row.waitFor();
  assert.public.equal(await incomplete.count(), 0);
  await filter.selectOption("available");
  setUnavailablePath(undefined);
  const refresh = page.getByRole("button", { name: "Refresh link statuses", exact: true });
  await refresh.press("Enter");
  await row.waitFor();
  assert.public.equal(await incomplete.count(), 0);
  assert.public.equal(await filter.inputValue(), "available");
  assert.public.equal(await search.inputValue(), "Pickup");
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))), saved);

  await page.route(`${origin}/api/posts/statuses`, route => route.fulfill({
    json: { statuses: ["poll_open", null], refreshAfterMs: null },
  }));
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await incomplete.waitFor();
  assert.public.equal(await row.isVisible(), true);
  assert.public.equal(await page.getByRole("link", { name: other.title, exact: true }).count(), 0);
  await page.getByLabel("Post type", { exact: true }).selectOption("task");
  await noMatches.waitFor();
  assert.public.equal(await incomplete.count(), 0);
});

test("saved link statuses can be retried without reloading or changing the saved list", async (t) => {
  const { store, page, origin, context } = await fixture(t);
  const poll = await store.create({ title: "Pickup poll", options: ["Morning", "Evening"], visibility: "unlisted" });
  const saved = [{ path: `/vote/${poll.id}`, title: poll.title }];
  const endpoint = `${origin}/api/posts/statuses`;
  const pending = Promise.withResolvers();
  let attempts = 0;
  await page.route(endpoint, async (route) => {
    attempts++;
    if (attempts === 1) {
      await route.fulfill({ status: 503, json: { error: "Status is temporarily unavailable." } });
    } else {
      await pending.promise;
      await route.continue();
    }
  });
  try {
    await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), saved);
    await page.goto(`${origin}/saved`);
    await page.setViewportSize({ width: 320, height: 844 });
    const list = page.locator(".saved-posts");
    await list.getByText("Could not check post status.", { exact: true }).waitFor();
    await page.getByRole("searchbox").fill("Pickup");
    const refresh = page.getByRole("button", { name: "Refresh link statuses", exact: true });
    await refresh.waitFor({ timeout: 3000 });
    const requested = page.waitForRequest(endpoint);
    await refresh.press("Enter");
    await requested;
    assert.public.equal(await refresh.getAttribute("aria-disabled"), "true");
    await refresh.press("Enter");
    assert.public.equal(attempts, 2);
    const superseding = page.waitForRequest(endpoint);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await superseding;
    assert.public.equal(await refresh.getAttribute("aria-disabled"), "true");
    pending.resolve();
    await list.getByText("Open for votes", { exact: true }).waitFor();
    await page.getByRole("status").filter({ hasText: "Link statuses refreshed." }).waitFor();
    assert.public.equal(await refresh.evaluate(button => button === document.activeElement), true);
    assert.public.equal(await refresh.isEnabled(), true);
    assert.public.equal(await page.getByRole("searchbox").inputValue(), "Pickup");
    assert.public.equal(attempts, 3);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))), saved);
    assert.public.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);

    await context.setOffline(true);
    await page.getByText("Reconnect to refresh link statuses.", { exact: true }).waitFor();
    assert.public.equal(await refresh.getAttribute("aria-disabled"), "true");
    assert.public.equal(await refresh.evaluate(button => button === document.activeElement), true);
    assert.public.equal(await list.getByRole("link", { name: poll.title, exact: true }).count(), 1);
    assert.public.equal(attempts, 3);
    await context.setOffline(false);
    await list.getByText("Open for votes", { exact: true }).waitFor();
    assert.public.equal(await refresh.isEnabled(), true);
    assert.public.equal(await page.getByText("Reconnect to refresh link statuses.", { exact: true }).count(), 0);
  } finally {
    pending.resolve();
  }
});

test("saved links show current public status and stay usable if status checks fail", async (t) => {
  const { store, page, origin, context, setUnavailablePath } = await fixture(t);
  const poll = await store.create({ title: "Only for the group", signature: "Test", visibility: "unlisted", options: ["A", "B"] });
  const managePath = `/vote/${poll.id}/manage`;
  const gonePath = `/task/${"0".repeat(24)}`;
  const saved = [{ path: managePath, title: poll.title }, { path: gonePath, title: "Old task" }];
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), saved);
  const lookup = page.waitForRequest(`${origin}/api/posts/statuses`, { timeout: 5000 });
  await page.goto(`${origin}/saved`);
  assert.deepEqual((await lookup).postDataJSON(), {
    posts: [{ type: "poll", id: poll.id }, { type: "task", id: "0".repeat(24) }],
  });
  const rows = page.locator(".saved-posts li");
  await rows.filter({ hasText: poll.title }).getByText("Open for votes", { exact: true }).waitFor();
  await rows.filter({ hasText: "Old task" }).getByText("Post link unavailable", { exact: true }).waitFor();
  assert.equal(await rows.first().locator("a").getAttribute("href"), managePath);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))), saved);

  const statusFilter = page.getByLabel("Link status", { exact: true });
  const visibleRows = page.locator(".saved-posts li:visible");
  await statusFilter.selectOption("unavailable", { timeout: 5000 });
  assert.deepEqual(await visibleRows.locator("a").evaluateAll(links => links.map(link => link.getAttribute("href"))), [gonePath]);
  await statusFilter.selectOption("available");
  assert.equal(await visibleRows.locator("a").getAttribute("href"), managePath);
  await page.getByLabel("Post type", { exact: true }).selectOption("task");
  assert.public.equal(await visibleRows.count(), 0);
  await page.getByRole("button", { name: "Clear all filters", exact: true }).click();
  assert.public.equal(await visibleRows.count(), 2);

  setUnavailablePath("/api/posts/statuses");
  await page.reload();
  await rows.first().getByText("Could not check post status.", { exact: true }).waitFor();
  assert.equal(await rows.first().locator("a").getAttribute("href"), managePath);
  await statusFilter.selectOption("unavailable");
  assert.public.equal(await visibleRows.count(), 0);
  await statusFilter.selectOption("unverified");
  assert.public.equal(await visibleRows.count(), 2);
  await rows.first().locator("a").focus();
  setUnavailablePath(undefined);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await page.getByText("No saved links match these filters.", { exact: true }).waitFor();
  assert.public.equal(await statusFilter.evaluate(select => select === document.activeElement), true);
  await statusFilter.selectOption("all");
  await rows.first().getByText("Open for votes", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))), saved);
  const oldTask = rows.filter({ hasText: "Old task" });
  await oldTask.getByRole("button", { name: "Remove" }).click();
  await oldTask.waitFor({ state: "detached" });
  assert.public.equal(await rows.count(), 1);

  const other = await context.newPage();
  await other.goto(origin);
  await store.setPollState(poll.id, poll.manageKey, "closed");
  await other.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), saved.slice().reverse());
  await page.bringToFront();
  await rows.last().getByText("Final results", { exact: true }).waitFor();
  assert.equal(await rows.last().locator("a").getAttribute("href"), managePath);
});

test("Saved link status filters update while a later batch is still pending", async (t) => {
  const { page, origin } = await fixture(t);
  const entries = Array.from({ length: 21 }, (_, index) => ({
    path: `/task/${index.toString(16).padStart(24, "0")}`,
    title: `Saved task ${index}`,
  }));
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), entries);
  let releaseFirstBatch, releaseLastBatch;
  const firstBatch = new Promise(resolve => { releaseFirstBatch = resolve; });
  const lastBatch = new Promise(resolve => { releaseLastBatch = resolve; });
  await page.route("**/api/posts/statuses", async route => {
    await (route.request().postDataJSON().posts.length === 1 ? lastBatch : firstBatch);
    await route.continue();
  });
  try {
    await page.goto(`${origin}/saved`);
    await page.getByLabel("Link status", { exact: true }).selectOption("unavailable");
    releaseFirstBatch();
    await page.getByRole("link", { name: "Saved task 0", exact: true }).waitFor({ timeout: 5000 });
    assert.public.equal(await page.locator(".saved-posts li:visible").count(), 20);
  } finally {
    releaseFirstBatch();
    releaseLastBatch();
  }
  await page.getByRole("link", { name: "Saved task 20", exact: true }).waitFor();
});

test("Saved links filter by local title and type without changing data or requesting again", async (t) => {
  const { store, page, context, origin } = await fixture(t);
  const poll = await store.create({ title: "Garden poll", options: ["A", "B"] });
  const entries = [
    { path: `/vote/${poll.id}/manage`, title: "Garden poll" },
    { path: `/sale/${"a".repeat(24)}`, title: "Ｇａｒｄｅｎ tools" },
    { path: `/task/${"b".repeat(24)}`, title: "Books task" },
  ];
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), entries);
  const requests = [];
  page.on("request", request => {
    if (request.url().startsWith(`${origin}/api/`)) requests.push(request.postDataJSON());
  });
  await page.goto(`${origin}/saved`);
  await page.getByText("Open for votes", { exact: true }).waitFor();
  const initialRequests = requests.length;
  const search = page.getByLabel("Search saved links", { exact: true });
  const type = page.getByLabel("Post type", { exact: true });
  const rows = page.locator(".saved-posts li:visible");
  await search.fill(" GARDEN ", { timeout: 5000 });
  await rows.filter({ hasText: "Ｇａｒｄｅｎ tools" }).waitFor();
  assert.public.equal(await rows.count(), 2);
  await type.selectOption("sale");
  assert.public.equal(await rows.count(), 1);
  await search.fill("private test query without results");
  await page.getByText("No saved links match these filters.", { exact: true }).waitFor();
  assert.public.equal(await rows.count(), 0);
  await page.getByRole("button", {name:"Clear all filters", exact:true}).click();
  assert.public.equal(await rows.count(), 3);
  assert.equal(requests.length, initialRequests);
  assert.equal(page.url(), `${origin}/saved`);
  await context.setOffline(true);
  await search.fill("garden poll");
  assert.public.equal(await rows.count(), 1);
  assert.equal(await rows.getByRole("link").getAttribute("href"), entries[0].path);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))), entries);
});

test("Back to Saved links restores the filters and focuses the exact opened link", async (t) => {
  const { store, page, origin, errors } = await fixture(t);
  const poll = await store.create({ title: "Garden poll", options: ["A", "B"], visibility: "unlisted" });
  const savedPath = `/vote/${poll.id}`;
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), [
    { path: savedPath + "/manage", title: "Garden poll" },
    { path: savedPath, title: "Garden poll" },
    { path: `/task/${"0".repeat(24)}`, title: "Other task" },
  ]);
  await page.goto(`${origin}/saved`);
  const search = page.getByLabel("Search saved links", { exact: true });
  const type = page.getByLabel("Post type", { exact: true });
  const status = page.getByLabel("Link status", { exact: true });
  await search.fill("garden");
  await type.selectOption("poll");
  await status.selectOption("available");
  await page.getByRole("link", { name: "Garden poll", exact: true }).press("Enter");
  await page.waitForURL(`${origin}${savedPath}`);
  await page.goBack();
  const active = page.locator(".saved-posts a:focus");
  await active.waitFor({ timeout: 5000 });
  assert.equal(await active.getAttribute("href"), savedPath);
  assert.public.equal(await search.inputValue(), "garden");
  assert.public.equal(await type.inputValue(), "poll");
  assert.public.equal(await status.inputValue(), "available");
  assert.equal(page.url(), `${origin}/saved`);
  await page.goForward();
  await page.waitForURL(`${origin}${savedPath}`);
  await page.goBack();
  await active.waitFor({ timeout: 5000 });
  assert.equal(await active.getAttribute("href"), savedPath);
  assert.public.equal(await search.inputValue(), "garden");
  await page.getByRole("link", { name: "Create a post", exact: true }).click();
  await page.waitForURL(`${origin}/create`);
  await page.goBack();
  await search.waitFor();
  assert.public.equal(await page.evaluate(() => history.state?.scaleTagSavedView), undefined);
  assert.public.equal(await active.count(), 0);
  await page.goto(`${origin}/saved`);
  assert.public.equal(await search.inputValue(), "");
  assert.public.equal(await type.inputValue(), "all");
  assert.public.equal(await status.inputValue(), "all");
  assert.public.deepEqual(errors, []);
});

test("saved links can be copied directly and manually when clipboard access is denied", async (t) => {
  const { page, context, origin } = await fixture(t);
  const id = "a".repeat(24);
  const paths = [`/vote/${id}`, `/vote/${id}/manage`];
  await page.evaluate(paths => localStorage.setItem("scaletag-saved-posts", JSON.stringify([
    { path: paths[0], title: "Garden poll" },
    { path: paths[1], title: "Manage garden poll", password: "must-not-be-copied" },
  ])), paths);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.goto(`${origin}/saved?lang=en`);

  const publicRow = page.locator(".saved-posts li").filter({ has: page.getByRole("link", { name: "Garden poll", exact: true }) });
  await publicRow.getByRole("button", { name: "Copy link", exact: true }).click({ timeout: 5000 });
  await publicRow.getByText("Link copied.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${origin}${paths[0]}`);

  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  const managementRow = page.locator(".saved-posts li").filter({ hasText: "Manage garden poll" });
  await managementRow.getByRole("button", { name: "Copy management URL", exact: true }).click();
  const fallback = managementRow.getByRole("textbox", { name: "Management URL", exact: true });
  await fallback.waitFor();
  assert.equal(await fallback.inputValue(), `${origin}${paths[1]}`);
  assert.public.equal(await fallback.evaluate(input => document.activeElement === input &&
    input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
  assert.equal(new URL(page.url()).pathname, "/saved");
});

test("Saved link removal can be undone by keyboard without replacing changes from another tab", async (t) => {
  const { page, context, origin } = await fixture(t);
  const entries = [
    { path: `/vote/${"a".repeat(24)}`, title: "First vote" },
    { path: `/task/${"b".repeat(24)}/manage`, title: "Saved task" },
    { path: `/sale/${"c".repeat(24)}`, title: "Last giveaway" },
  ];
  await page.evaluate(items => localStorage.setItem("scaletag-saved-posts", JSON.stringify(items)), entries);
  await page.goto(`${origin}/saved`);
  const row = page.locator(".saved-posts li").filter({ hasText: "Saved task" });
  const remove = row.getByRole("button", { name: "Remove", exact: true });
  const undo = page.getByRole("button", { name: "Undo removal", exact: true });
  await remove.press("Enter");
  await undo.waitFor({ timeout: 5000 });
  const next = page.getByRole("link", { name: "Last giveaway", exact: true });
  assert.public.equal(await next.evaluate(link => link === document.activeElement), true);
  assert.public.equal(await row.count(), 0);

  const extra = { path: `/vote/${"d".repeat(24)}`, title: "Saved from another tab" };
  const other = await context.newPage();
  await other.goto(origin);
  await other.evaluate(item => new Promise(acquired => {
    const key = "scaletag-saved-posts";
    void navigator.locks.request(key, async () => {
      const before = JSON.parse(localStorage.getItem(key));
      await new Promise(release => {
        window.releaseSavedWrite = release;
        acquired();
      });
      localStorage.setItem(key, JSON.stringify([item, ...before]));
    });
  }), extra);
  await page.bringToFront();
  try {
    await undo.press("Enter");
    await page.waitForFunction(async () => (
      await navigator.locks.query()
    ).pending.some(lock => lock.name === "scaletag-saved-posts"), undefined, { timeout: 5000 });
  } finally {
    await other.evaluate(() => window.releaseSavedWrite());
  }
  await page.getByText("Saved link restored.", { exact: true }).waitFor();
  assert.public.equal(await undo.isVisible(), false);
  assert.public.equal(await row.getByRole("link").evaluate(link => link === document.activeElement), true);
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem("scaletag-saved-posts"))),
    [extra, ...entries],
  );
});

test("Saved links can be opened offline from the fallback and refresh on reconnect", async (t) => {
  const { store, page, context, origin } = await fixture(t);
  const poll = await store.create({ title: "Local garden vote", options: ["Yes", "No"] });
  const path = `/vote/${poll.id}/manage`;
  await page.evaluate(([path, title]) => localStorage.setItem("scaletag-saved-posts", JSON.stringify([{ path, title }])), [path, poll.title]);
  const requests = [];
  page.on("request", request => {
    if (request.url().startsWith(`${origin}/api/`)) requests.push(request.url());
  });
  await context.setOffline(true);
  await page.goto(`${origin}/privacy`);
  await page.getByRole("heading", { name: "Connection unavailable.", exact: true }).waitFor();
  await page.getByRole("link", { name: "Saved links", exact: true }).click({ timeout: 5000 });
  await page.getByRole("heading", { name: "Saved links", exact: true }).waitFor();
  await page.getByText("Reconnect to open posts and check their current status.", { exact: true }).waitFor();
  const row = page.locator(".saved-posts li");
  assert.equal(await row.getByRole("link").getAttribute("href"), path);
  assert.public.equal(await row.locator(".saved-post-status").count(), 0);
  assert.public.equal(await page.getByLabel("Link status", { exact: true }).count(), 0);
  await page.getByLabel("Search saved links", { exact: true }).fill("Garden");
  assert.public.equal(await row.isVisible(), true);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await row.getByRole("button", { name: "Copy management URL", exact: true }).click({ timeout: 5000 });
  await row.getByText("Link copied.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${origin}${path}`);
  await row.getByRole("button", { name: "Remove", exact: true }).press("Enter");
  await page.getByText("You have no saved links.", { exact: true }).waitFor();
  const undo = page.getByRole("button", { name: "Undo removal", exact: true });
  assert.public.equal(await undo.evaluate(button => button === document.activeElement), true);
  await undo.press("Enter");
  await row.getByRole("link").waitFor();
  assert.equal(await row.getByRole("link").getAttribute("href"), path);
  assert.public.deepEqual(requests, []);
  assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());
  await context.setOffline(false);
  await row.getByText("Open for votes", { exact: true }).waitFor();
  assert.equal(page.url(), `${origin}/saved`);

  const replyPath = `/task/${"a".repeat(24)}#reply-${"b".repeat(24)}`;
  await page.evaluate(path => localStorage.setItem("scaletag-saved-posts", JSON.stringify([
    { path, title: "Saved task reply" },
  ])), replyPath);
  await context.setOffline(true);
  await page.goto(`${origin}/saved?lang=ja`);
  const reply = page.locator(`.saved-posts a[href="${replyPath}"]`);
  await reply.waitFor();
  assert.match(await reply.textContent(), /公開返信/u);
  assert.public.equal(await page.locator(".saved-post-status").count(), 0);
});

test("a server outage can use cached static assets for the offline Saved page", async (t) => {
  const { page, origin, setUnavailablePath } = await fixture(t);
  await page.evaluate(() => localStorage.setItem("scaletag-saved-posts", JSON.stringify([
    { path: `/sale/${"a".repeat(24)}`, title: "Saved through an outage" },
  ])));
  setUnavailablePath(["/saved", "/styles.css", "/offline.js", "/local-posts.js"]);
  await page.goto(`${origin}/saved`);
  await page.getByRole("link", { name: "Saved through an outage", exact: true }).waitFor({ timeout: 5000 });
  await page.getByText("Reconnect to open posts and check their current status.", { exact: true }).waitFor();
  assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());

  setUnavailablePath("/favicon.svg", 404);
  assert.public.equal(await page.evaluate(async () => (await fetch("/favicon.svg")).status), 404);
  setUnavailablePath(["/icons/icon-512.png", "/api/visits"]);
  const statuses = await page.evaluate(async () => {
    for (const cacheName of await caches.keys()) await (await caches.open(cacheName)).delete("/icons/icon-512.png");
    return Promise.all(["/icons/icon-512.png", "/api/visits"].map(async path => (await fetch(path)).status));
  });
  assert.public.deepEqual(statuses, [503, 503]);
});

test("an open Saved page refreshes when a giveaway hold ends", async (t) => {
  const { store, page, origin, advance } = await fixture(t);
  const giveaway = await store.create({
    type: "sale", giveawayVersion: 1, visibility: "unlisted", title: "Held books", options: [],
  });
  const remaining = 1000;
  await store.setSaleState(giveaway.id, giveaway.manageKey, "reserved", giveaway.createdAt + remaining);
  const path = `/sale/${giveaway.id}`;
  await page.evaluate(item => localStorage.setItem("scaletag-saved-posts", JSON.stringify([item])), {
    path, title: giveaway.title,
  });
  await page.goto(`${origin}/saved`);
  const status = page.locator(".saved-post-status");
  await status.getByText("Reserved", { exact: true }).waitFor();
  advance(remaining);
  await status.getByText("Available", { exact: true }).waitFor({ timeout: 5000 });
});

test("post detail and management save buttons reflect changes in another tab", async (t) => {
  const { store, page, context, origin } = await fixture(t);
  const poll = await store.create({ title: "Save from two tabs", options: ["A", "B"] });
  const publicPath = `/vote/${poll.id}`;
  const managementPath = `${publicPath}/manage`;
  const saved = await context.newPage();
  for (const [path, label] of [[publicPath, "Save post"], [managementPath, "Save management link"]]) {
    await page.goto(`${origin}${path}`);
    if (path === managementPath) {
      await page.getByLabel("Management password").fill(poll.manageKey);
      await page.getByRole("button", { name: "Unlock", exact: true }).click();
    }
    await page.getByRole("button", { name: label, exact: true }).click();
    await saved.goto(`${origin}/saved`);
    await saved.getByRole("button", { name: "Remove", exact: true }).click();
    const button = page.getByRole("button", { name: label, exact: true });
    await button.waitFor({ timeout: 5000 });
    assert.public.equal(await button.getAttribute("aria-pressed"), "false");
  }
});

test("poll readers can manually copy a public URL when clipboard access is denied", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Poll link fallback", options: ["Yes", "No"], visibility: "unlisted" });
  const publicUrl = `${origin}/vote/${poll.id}`;
  await page.goto(`${publicUrl}?created=1#local-fragment`);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  await page.getByRole("button", { name: "Copy poll link", exact: true }).click();
  const link = page.getByLabel("Public link", { exact: true });
  await link.waitFor({ timeout: 5000 });
  assert.equal(await link.inputValue(), publicUrl);
  assert.deepEqual(await link.evaluate(input => [document.activeElement === input, input.selectionStart, input.selectionEnd]),
    [true, 0, publicUrl.length]);
});

test("the management password can be checked and is masked on submit and navigation", async (t) => {
  const { page, origin, store } = await fixture(t);
  const poll = await store.create({ title: "Inspect password controls", options: ["Yes", "No"], visibility: "unlisted" });
  const manage = `${origin}/vote/${poll.id}/manage`;
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(manage);
  const input = page.getByLabel("Management password", { exact: true });
  const show = page.getByRole("button", { name: "Show password", exact: true });
  const hide = page.getByRole("button", { name: "Hide password", exact: true });
  await show.waitFor({ timeout: 5000 });
  assert.equal(await input.getAttribute("type"), "password");
  assert.equal(await show.getAttribute("aria-controls"), "manage-password");
  await input.fill("0".repeat(64));
  const geometry = async () => input.evaluate(element => {
    const { width, height } = element.getBoundingClientRect();
    return { width, height };
  });
  const maskedSize = await geometry();
  await show.focus();
  await page.keyboard.press("Enter");
  await hide.waitFor();
  assert.public.equal(await input.getAttribute("type"), "text");
  assert.equal(await input.inputValue(), "0".repeat(64));
  assert.deepEqual(await geometry(), maskedSize);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.public.equal(await hide.evaluate(button => document.activeElement === button), true);
  await hide.click();
  assert.equal(await input.getAttribute("type"), "password");
  await show.click();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  assert.equal(await input.getAttribute("type"), "password");
  await show.click();
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route(`${origin}/api/polls/${poll.id}/manage`, async route => {
    await delayed;
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    assert.public.equal(await show.isDisabled(), true);
    assert.equal(await input.getAttribute("type"), "password");
  } finally { release(); }
  await page.getByText("The management password is invalid.", { exact: true }).waitFor();
  assert.equal(await input.getAttribute("type"), "password");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await input.fill(poll.manageKey);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByRole("heading", { name: "Manage this poll", exact: true }).waitFor();
  assert.public.equal(await input.count(), 0);
});

test("a poll owner can share the public URL directly from the management page", async (t) => {
  const { page, context, origin, store } = await fixture(t);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const poll = await store.create({ title: "Owner share shortcut", options: ["Yes", "No"], visibility: "unlisted" });
  const publicUrl = `${origin}/vote/${poll.id}`;
  await page.goto(`${publicUrl}/manage?created=1#local-fragment`);
  await page.getByLabel("Management password").fill(poll.manageKey);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  const copy = page.getByRole("button", { name: "Copy public link", exact: true });
  await copy.click({ timeout: 5000 });
  await page.getByText("Poll link copied.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), publicUrl);

  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
  });
  await copy.click();
  assert.equal(await page.getByLabel("Public link", { exact: true }).inputValue(), publicUrl);
  assert.equal(new URL(page.url()).pathname, `/vote/${poll.id}/manage`);
});

test("new poll owner can copy management details, edit photos, end and take down", { timeout: 60000 }, async (t) => {
  const { page, context, origin } = await fixture(t);
  await context.grantPermissions(["geolocation", "clipboard-read", "clipboard-write"], { origin });
  await page.goto(`${origin}/create`);
  await page.getByLabel("The question").fill("A question for our street");
  await page.getByLabel("Option 1", { exact: true }).fill("Today");
  await page.getByLabel("Option 2", { exact: true }).fill("Tomorrow");
  await page.getByLabel("Your signature").fill("Test");
  await page.locator("#map-consent").check();
  await page.locator("#retention").check();
  const creation = page.waitForResponse(response =>
    response.url() === `${origin}/api/polls` && response.request().method() === "POST");
  await page.getByRole("button", { name: "Publish my poll" }).click();
  const response = await creation;
  assert.public.equal(response.status(), 201);
  const { id, manageKey } = await response.json();
  await page.getByRole("heading", { name: "Manage this poll" }).waitFor();
  assert.equal(new URL(page.url()).pathname, `/vote/${id}`);
  assert.ok(!page.url().includes(manageKey));
  await page.getByRole("button", { name: "Copy URL and password" }).click();
  await page.getByText("Management details copied.", { exact: true }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(copied.includes(manageKey) && copied.includes(`/vote/${id}/manage`));

  const visitor = await context.newPage();
  await visitor.goto(`${origin}/vote/${id}`);
  await visitor.getByRole("heading", { name: "A question for our street" }).waitFor();

  await page.getByRole("link", { name: "Open poll management" }).click();
  await page.getByLabel("Management password").fill(manageKey);
  await page.getByRole("button", { name: "Unlock" }).click();
  await page.getByText("Edit public details", { exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("A clearer question for our street");
  await page.getByLabel("Option 1", { exact: true }).fill("This week");
  await page.locator("#owner-images").setInputFiles("public/icons/icon-192.png");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Changes saved.", { exact: true }).waitFor();
  await visitor.evaluate(() => window.dispatchEvent(new Event("online")));
  await visitor.getByRole("heading", { name: "A clearer question for our street" }).waitFor();
  await visitor.getByRole("radio", { name: "This week" }).check();
  await visitor.reload();
  await visitor.locator(".sale-photos img").waitFor();
  await visitor.getByRole("radio", { name: "This week" }).check();
  await visitor.getByRole("button", { name: "Cast my vote" }).click();
  await visitor.getByRole("button", { name: "Your vote is counted" }).waitFor();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "End voting now" }).click();
  await page.getByText("Voting closed", { exact: true }).waitFor();
  await visitor.reload();
  await visitor.locator("#total-votes").getByText("1 vote").waitFor();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Take down" }).click();
  await page.getByRole("heading", { name: "This poll has been taken down." }).waitFor();
  assert.public.equal((await visitor.reload()).status(), 404);
  assert.public.equal((await context.request.get(`${origin}/api/polls/${id}/qr.png`)).status(), 404);
});

test("voters can update an opted-in ballot in the original browser or withdraw it", { timeout: 60000 }, async (t) => {
  const { browser, context, origin, page, errors } = await fixture(t);
  const created = await context.request.post(`${origin}/api/polls`, {
    headers: { origin },
    data: {
      title: "Which days work?", options: ["Friday", "Saturday", "Sunday"],
      signature: "Test", retentionAccepted: true, visibility: "unlisted",
      selectionMode: "multiple", allowBallotChanges: true,
    },
  });
  assert.public.equal(created.status(), 201);
  const { id } = await created.json();
  const url = `${origin}/vote/${id}?lang=en`;
  await page.goto(url);
  const friday = page.getByRole("checkbox", { name: "Friday" });
  const saturday = page.getByRole("checkbox", { name: "Saturday" });
  const sunday = page.getByRole("checkbox", { name: "Sunday" });
  await friday.check();
  await saturday.check();
  await page.getByRole("button", { name: "Cast my vote" }).click();
  const change = page.getByRole("button", { name: "Change my vote" });
  await change.waitFor();

  const other = await browser.newPage();
  await other.goto(url);
  assert.public.equal(await other.getByRole("button", { name: "Change my vote" }).count(), 0);
  await page.reload();
  await change.click();
  assert.public.equal(await friday.isChecked(), true);
  assert.public.equal(await saturday.isChecked(), true);
  await friday.uncheck();
  await page.getByRole("button", { name: "Cancel changes" }).click();
  assert.public.equal(await friday.isChecked(), true);
  await change.click();
  await friday.uncheck();
  await sunday.check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Your vote was updated.", { exact: true }).waitFor();
  assert.public.deepEqual(await page.locator("#results meter").evaluateAll(meters => meters.map(meter => meter.value)), [0, 1, 1]);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Withdraw my vote" }).click();
  await page.getByText("Your vote was withdrawn.", { exact: true }).waitFor();
  assert.public.deepEqual(await page.locator("#results meter").evaluateAll(meters => meters.map(meter => meter.value)), [0, 0, 0]);
  assert.public.equal(await saturday.isChecked(), false);
  assert.public.deepEqual(errors, []);
});

test("a reader sees the confirmed decision and can download the event in their time zone", { timeout: 60000 }, async (t) => {
  const { browser, context, origin, page, errors } = await fixture(t);
  const response = await context.request.post(`${origin}/api/polls`, {
    headers: { origin },
    data: {
      title: "Pick the neighborhood meetup day", options: ["Friday", "Saturday"],
      signature: "Test", retentionAccepted: true, visibility: "unlisted",
    },
  });
  assert.public.equal(response.status(), 201);
  const { id, manageKey } = await response.json();
  const visitorContext = await browser.newContext({ locale: "en-US", timezoneId: "Asia/Tokyo" });
  const visitor = await visitorContext.newPage();
  const publicUrl = `${origin}/vote/${id}?lang=en`;
  await visitor.goto(publicUrl);
  await visitor.getByRole("radio", { name: "Saturday" }).check();
  await visitor.getByRole("button", { name: "Cast my vote" }).click();
  await visitor.getByRole("button", { name: "Your vote is counted" }).waitFor();

  await page.goto(`${origin}/vote/${id}/manage?lang=en`);
  await page.getByLabel("Management password").fill(manageKey);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByText("Confirm a decision", { exact: true }).click();
  await page.getByLabel("Final choice").selectOption({ label: "Saturday" });
  await page.getByLabel("Event starts").fill("2027-01-02T20:00");
  await page.getByRole("button", { name: "Publish decision" }).click();
  await page.getByRole("alert").getByText("Choose an event start and end time in order.").waitFor();
  await page.getByLabel("Event ends").fill("2027-01-02T21:00");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Publish decision" }).click();
  await page.getByRole("heading", { name: "Confirmed decision" }).waitFor();

  await visitor.evaluate(() => window.dispatchEvent(new Event("online")));
  const decision = visitor.locator("#confirmed-decision");
  await decision.getByRole("heading", { name: "Confirmed decision" }).waitFor();
  assert.public.match(await decision.innerText(), /Saturday[\s\S]*UTC\+09:00/);
  const download = visitor.waitForEvent("download");
  await decision.getByRole("link", { name: "Add event to calendar" }).click();
  assert.equal((await download).suggestedFilename(), `ScaleTag-event-${id}.ics`);
  assert.equal(visitor.url(), publicUrl);
  assert.public.deepEqual(errors, []);
});

test("a restored offline page retries its original address after a server outage", async (t) => {
  const { errors, origin, page, setUnavailablePath, store } = await fixture(t);
  const poll = await store.create({ title: "Recovered neighborhood poll", options: ["Yes", "No"], visibility: "unlisted" });
  const path = `/vote/${poll.id}`;
  const url = `${origin}${path}?lang=en#ballot`;
  setUnavailablePath(path);
  const unavailable = page.waitForResponse(response => response.request().method() === "HEAD" &&
    new URL(response.url()).pathname === path && response.status() === 503, { timeout: 5000 });
  await page.goto(url);
  await page.getByRole("heading", { name: "Connection unavailable.", exact: true }).waitFor();
  await unavailable;
  await page.locator("#offline-status").getByText(/ScaleTag is not reachable yet/).waitFor();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  setUnavailablePath();
  assert.public.equal(await page.evaluate(() => navigator.onLine), true);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await page.getByRole("heading", { name: poll.title, exact: true }).waitFor({ timeout: 5000 });
  assert.equal(page.url(), url);
  assert.public.deepEqual(errors, []);
});

test("a page restored from history resumes periodic service worker update checks", async (t) => {
  const { origin, page } = await fixture(t);
  const hour = 60 * 60 * 1000;
  await page.clock.install({ time: Date.now() });
  await page.addInitScript(() => {
    const register = ServiceWorkerContainer.prototype.register;
    ServiceWorkerContainer.prototype.register = async function (...args) {
      const registration = await register.apply(this, args);
      window.workerRegistered = true;
      return registration;
    };
    const update = ServiceWorkerRegistration.prototype.update;
    window.workerUpdateChecks = 0;
    ServiceWorkerRegistration.prototype.update = function () {
      window.workerUpdateChecks++;
      return update.call(this);
    };
  });
  await page.goto(`${origin}/privacy?lang=en`);
  await page.waitForFunction(() => window.workerRegistered, undefined, { timeout: 5000 });
  await page.clock.fastForward(hour);
  const checks = () => page.evaluate(() => window.workerUpdateChecks);
  assert.public.equal(await checks(), 1);

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await page.clock.fastForward(hour);
  assert.public.equal(await checks(), 1);
  const afterRestore = await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    return window.workerUpdateChecks;
  });
  await page.clock.fastForward(hour);
  assert.equal(await checks(), afterRestore + 1);
});

test("manual retry restores the original page once the public route responds", { timeout: 40000 }, async (t) => {
  const { context, errors, origin, page, setUnavailablePath } = await fixture(t);
  const path = "/vote/000000000000000000000000";
  const url = `${origin}${path}?lang=en#ballot`;
  assert.public.equal((await context.request.get(`${origin}/healthz`)).status(), 404);
  // Pause automatic retries so only the click can restore the page.
  const time = Date.now();
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 60000);
  setUnavailablePath(path);
  await page.goto(url);
  await page.getByRole("heading", { name: "Connection unavailable." }).waitFor();
  const status = page.locator("#offline-status");
  await status.getByText(/ScaleTag is not reachable yet/).waitFor();
  setUnavailablePath();
  const navigation = page.waitForResponse(
    (response) => response.request().isNavigationRequest() &&
      response.status() === 404 && new URL(response.url()).pathname === path,
  );
  await page.locator("#retry-connection").click();
  await navigation;
  await page.getByRole("heading", { name: "This page is unavailable." }).waitFor();
  assert.equal(page.url(), url);
  assert.public.deepEqual(errors, []);
});

test(
  "install help, native prompt, standalone mode and mobile layout",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page } = f;
    await page
      .getByRole("button", { name: "Install app", exact: true })
      .click();
    await page.getByRole("dialog", { name: "Install ScaleTag" }).waitFor();
    await page.getByText(/Open ScaleTag in Safari/).waitFor();
    await page
      .getByRole("button", { name: "Close installation guide" })
      .click();
    await page.evaluate(() => {
      const event = new Event("beforeinstallprompt", { cancelable: true });
      event.prompt = async () => {};
      event.userChoice = Promise.resolve({ outcome: "accepted" });
      dispatchEvent(event);
    });
    await page
      .getByRole("button", { name: "Install app", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Install ScaleTag", exact: true })
      .click();
    assert.public.equal(
      await page.locator("#install-dialog").evaluate((e) => e.open),
      false,
    );
    assert.public.equal(await page.locator("#install-app").isVisible(), false);
    const standalone = await f.browser.newContext();
    await standalone.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query) =>
        query === "(display-mode: standalone)"
          ? { matches: true, addEventListener() {} }
          : original(query);
    });
    const installed = await standalone.newPage();
    await installed.goto(f.origin);
    assert.public.equal(await installed.locator("#install-app").isVisible(), false);
    await page.reload();
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      await page
        .getByRole("button", { name: "Install app", exact: true })
        .click();
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      assert.ok(
        await page
          .locator("#install-dialog")
          .evaluate((e) => e.scrollWidth <= e.clientWidth),
      );
      await page
        .getByRole("button", { name: "Close installation guide" })
        .click();
    }
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "new worker waits for user approval, preserves draft, and clears old static cache",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page } = f;
    await page.goto(f.origin + "/create");
    await page.getByLabel("The question").fill("Keep this unsent draft");
    const originalCache = await page.evaluate(() => caches.keys());
    f.nextVersion();
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
    });
    await page.locator("#app-update").waitFor({ state: "visible" });
    assert.public.equal(
      await page.getByLabel("The question").inputValue(),
      "Keep this unsent draft",
    );
    await page.getByRole("button", { name: "Later", exact: true }).click();
    assert.public.equal(
      await page.getByLabel("The question").inputValue(),
      "Keep this unsent draft",
    );
    // A fresh visit can still show the waiting update and restore the local text.
    await page.reload();
    await page.locator("#app-update").waitFor({ state: "visible" });
    await page.getByLabel("The question").fill("Explicitly reload this draft");
    await page.getByRole("button", { name: "Update & reload" }).click();
    await page.waitForFunction(async (old) => {
      const keys = await caches.keys();
      return (
        keys.length === 1 &&
        !old.includes(keys[0]) &&
        !document.querySelector("#app-update")?.offsetHeight
      );
    }, originalCache);
    assert.public.equal(await page.getByLabel("The question").inputValue(), "Explicitly reload this draft");
    assert.deepEqual(await cachedPaths(page), [...STATIC_ASSETS].sort());
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "homepage QR leads to platform-specific installation; Android confirms directly",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const image = f.page.getByRole("img", {
      name: "QR code for the ScaleTag installation guide",
    });
    await image.waitFor();
    assert.public.equal(await image.getAttribute("src"), "/install/qr.png");
    const qr = await f.context.request.get(f.origin + "/install/qr.png", {
      headers: { host: "untrusted.example" },
    });
    assert.public.equal(qr.status(), 200);
    assert.public.equal(qr.headers()["content-type"], "image/png");
    await f.page
      .getByRole("link", { name: "Open the installation guide" })
      .click();
    // A changed URL can precede attachment of the destination document.
    // Wait for the guide itself before testing a direct reload.
    await f.page
      .getByRole("heading", { name: "Install ScaleTag.", exact: true })
      .waitFor();
    assert.equal(new URL(f.page.url()).pathname, "/install");
    assert.public.equal((await f.page.reload()).status(), 200);

    const iphone = await f.browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    });
    const ios = await iphone.newPage();
    await ios.goto(f.origin + "/install");
    assert.public.equal(
      await ios
        .locator('[data-install-platform="ios"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.public.equal(
      await ios.locator('[data-platform-panel="ios"]').isVisible(),
      true,
    );
    assert.public.equal(
      await ios.locator('[data-platform-panel="android"]').isVisible(),
      false,
    );
    await ios.getByRole("heading", { name: "Tap Share" }).waitFor();
    await ios
      .getByRole("heading", { name: "Add to Home Screen", exact: true })
      .waitFor();
    assert.public.equal(await ios.locator("#install-page-native").isVisible(), false);
    await ios.setViewportSize({ width: 320, height: 844 });
    assert.ok(
      await ios.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await ios.getByRole("button", { name: "Android / desktop" }).click();
    assert.public.equal(
      await ios.locator('[data-platform-panel="android"]').isVisible(),
      true,
    );

    const android = await f.browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      userAgent:
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
    });
    const phone = await android.newPage();
    await phone.goto(f.origin + "/install");
    assert.equal(
      await phone
        .locator('[data-install-platform="android"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    await phone.evaluate(() => {
      window.installRequests = 0;
      const event = new Event("beforeinstallprompt", { cancelable: true });
      event.prompt = async () => {
        window.installRequests++;
        dispatchEvent(new Event("appinstalled"));
      };
      event.userChoice = Promise.resolve({ outcome: "accepted" });
      dispatchEvent(event);
    });
    await phone.locator("#install-page-native").click();
    assert.equal(await phone.evaluate(() => window.installRequests), 1);
    assert.match(
      await phone.locator(".install-page-note").innerText(),
      /Publishing/,
    );
    assert.equal(await phone.locator("#install-page-done").isVisible(), true);
    assert.equal(
      await phone.locator("#install-page-native").isVisible(),
      false,
    );
    assert.public.equal(f.store.index.size, 0);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "vote page polling skips unchanged DOM writes, recovers its hint, survives bfcache and stops after 404",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;
    const poll = await store.create({
      title: "Polling regression poll", description: "", signature: "Tester",
      options: ["Yes", "No"], visibility: "unlisted", votingHours: 6, images: [],
      location: { latitude: 0, longitude: 0 },
    });
    const apiPath = `/api/polls/${poll.id}`;
    let apiRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === apiPath) apiRequests++;
    });
    // Track the vote page's 15s refresh interval so the test can fire it on
    // demand instead of waiting in real time.
    await page.addInitScript(() => {
      const setI = window.setInterval;
      const clearI = window.clearInterval;
      window.__pollTimers = new Map();
      window.setInterval = function (fn, ms, ...rest) {
        const handle = setI.call(this, fn, ms, ...rest);
        // mountSocial also registers a 15s `refresh` (for /api/posts/:id/social);
        // only track the vote page's own poller, which fetches /api/polls/:id.
        if (
          ms === 15000 &&
          fn?.name === "refresh" &&
          String(fn).includes("/api/polls/")
        )
          window.__pollTimers.set(handle, fn);
        return handle;
      };
      window.clearInterval = function (handle) {
        window.__pollTimers.delete(handle);
        return clearI.call(this, handle);
      };
      window.__tickPoll = () => {
        for (const fn of window.__pollTimers.values()) void fn();
        return window.__pollTimers.size;
      };
    });
    const tick = async () => {
      const response = page.waitForResponse(
        (r) => new URL(r.url()).pathname === apiPath,
      );
      assert.public.equal(await page.evaluate(() => window.__tickPoll()), 1);
      await response;
      await page.waitForTimeout(250);
    };
    const hint = "Results refresh every 15 seconds while this page is visible.";

    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    await page.locator("#results meter").first().waitFor();
    assert.public.equal(await page.locator("#total-votes").getAttribute("aria-live"), "polite");
    assert.equal(await page.locator("#results-updated").textContent(), hint);

    // 1. Unchanged data on a 15s refresh does not touch #total-votes/#results.
    await page.evaluate(() => {
      window.__mutations = 0;
      const observer = new MutationObserver((records) => {
        window.__mutations += records.length;
      });
      for (const selector of ["#total-votes", "#results"])
        observer.observe(document.querySelector(selector), {
          childList: true, subtree: true, characterData: true, attributes: true,
        });
    });
    await tick();
    await tick();
    assert.public.equal(await page.evaluate(() => window.__mutations), 0);

    // 2. A single failed refresh shows the error; the next success restores the hint.
    f.setUnavailablePath(apiPath);
    await tick();
    await page.locator("#results-updated").getByText(/Could not refresh results/).waitFor();
    f.setUnavailablePath(undefined);
    await tick();
    await page.locator("#results-updated").getByText(hint).waitFor();

    // 3. pagehide(persisted) stops polling; pageshow(persisted) resumes it and refreshes.
    await page.evaluate(() =>
      dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
    );
    assert.public.equal(await page.evaluate(() => window.__pollTimers.size), 0);
    const resumed = page.waitForResponse(
      (r) => new URL(r.url()).pathname === apiPath,
    );
    await page.evaluate(() =>
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    await resumed;
    assert.public.equal(await page.evaluate(() => window.__pollTimers.size), 1);
    await page.waitForTimeout(250);

    // 4. After a 404 polling stops for good: no timer and `online` sends nothing.
    f.advance(30 * DAY);
    await tick();
    await page.getByRole("heading", { name: "This page is unavailable." }).waitFor();
    assert.public.equal(await page.evaluate(() => window.__pollTimers.size), 0);
    const before = apiRequests;
    await page.evaluate(() => {
      dispatchEvent(new Event("online"));
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await page.waitForTimeout(500);
    assert.equal(apiRequests, before);
    assert.public.equal(await page.evaluate(() => window.__pollTimers.size), 0);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "poll results render accessible <meter> bars and vote-page 404 stops social polling",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;
    const poll = await store.create({
      title: "Meter regression poll", description: "", signature: "Tester",
      options: ["Yes", "No"], votingHours: 6, images: [],
      location: { latitude: 0, longitude: 0 },
    });
    const socialPath = `/api/posts/${poll.id}/social`;
    let socialRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === socialPath) socialRequests++;
    });
    const readMeter = (locator) =>
      locator.evaluate((m) => ({
        tag: m.tagName.toLowerCase(),
        min: m.getAttribute("min"),
        max: m.getAttribute("max"),
        value: m.getAttribute("value"),
        label: m.getAttribute("aria-label"),
        valuetext: m.getAttribute("aria-valuetext"),
        low: m.hasAttribute("low") || m.hasAttribute("high") || m.hasAttribute("optimum"),
        height: getComputedStyle(m).height,
      }));

    // 1. Vote page: <meter> with min/max/value, a plain label and localized valuetext.
    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    await page.getByRole("radio", { name: "Yes", exact: true }).check();
    await page.getByRole("button", { name: "Cast my vote" }).click();
    await page.getByRole("button", { name: "Your vote is counted" }).waitFor();
    await page.locator("#results meter").first().waitFor();
    assert.public.equal(await page.locator("#results progress").count(), 0);
    assert.public.equal(await page.locator("#results meter").count(), 2);
    const [yes, no] = await Promise.all([
      readMeter(page.locator("#results meter").nth(0)),
      readMeter(page.locator("#results meter").nth(1)),
    ]);
    assert.public.deepEqual(yes, {
      tag: "meter", min: "0", max: "1", value: "1", label: "Yes",
      valuetext: "100% (1 vote)", low: false, height: "7px",
    });
    assert.public.deepEqual(no, {
      tag: "meter", min: "0", max: "1", value: "0", label: "No",
      valuetext: "0% (0 votes)", low: false, height: "7px",
    });
    for (const m of [yes, no]) {
      assert.doesNotMatch(`${m.label} ${m.valuetext}`, /percent/i);
    }

    // 2. /PostList cards: compact 4px <meter> with a percentage valuetext.
    await page.goto(`${origin}/PostList`);
    const card = page.locator(".poll-list-card").filter({ hasText: poll.title });
    await card.locator(".mini-results meter").first().waitFor();
    assert.public.equal(await page.locator(".mini-results progress").count(), 0);
    const listYes = await readMeter(card.locator(".mini-results meter").first());
    assert.public.deepEqual(listYes, {
      tag: "meter", min: "0", max: "1", value: "1", label: "Yes",
      valuetext: "100%", low: false, height: "4px",
    });
    assert.doesNotMatch(`${listYes.label} ${listYes.valuetext}`, /percent/i);

    // 3. A vote-page 404 also stops mountSocial: later visibilitychange, online
    //    and pageshow(persisted) send no further /social requests. The social
    //    endpoint is made unavailable (503) so only votePage's 404 handler can
    //    stop it, not mountSocial's own 404 branch.
    const firstSocial = page.waitForResponse(
      (r) => new URL(r.url()).pathname === socialPath,
    );
    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    await firstSocial;
    f.setUnavailablePath(socialPath);
    f.advance(30 * DAY);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await page.getByRole("heading", { name: "This page is unavailable." }).waitFor();
    await page.waitForTimeout(300);
    f.setUnavailablePath(undefined);
    const before = socialRequests;
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      dispatchEvent(new Event("online"));
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await page.waitForTimeout(500);
    assert.equal(socialRequests, before);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "progressive Web Share button mounts only on public poll, task and giveaway pages",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, context, origin, store } = f;
    const poll = await store.create({
      title: "Shareable neighborhood poll",
      options: ["Yes", "No"],
      visibility: "unlisted",
    });
    const { password: taskPassword, ...taskCredentials } =
      await createTaskCredentials();
    const task = await store.create({
      ...taskCredentials,
      type: "task",
      title: "Shareable local task",
      description: "Carry two boxes.",
      signature: "Alex",
      reward: "Coffee",
      options: [],
      visibility: "unlisted",
    });
    const sale = await store.create({
      type: "sale",
      giveawayVersion: 1,
      title: "Shareable free giveaway",
      description: "Gently used lamp.",
      signature: "Alex",
      pickupLocation: "Front porch",
      options: [],
      visibility: "unlisted",
    });

    // 1. When navigator.share is absent, public pages do not render [data-native-share].
    await page.evaluate(() => {
      delete navigator.share;
      delete navigator.canShare;
    });
    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    assert.public.equal(await page.locator("[data-native-share]").count(), 0);

    // 2. When navigator.share is supported, test public pages, canonical URL, errors & exclusions.
    const sharePage = await context.newPage();
    const shareErrors = [];
    sharePage.on("pageerror", (e) => shareErrors.push(e.message));
    await sharePage.addInitScript(() => {
      window.__sharedCalls = [];
      window.__shareOutcome = "resolve";
      navigator.canShare = (data) => Boolean(data && data.url);
      navigator.share = async (data) => {
        window.__sharedCalls.push(data);
        if (window.__shareOutcome === "abort") {
          throw new DOMException("User cancelled", "AbortError");
        }
        if (window.__shareOutcome === "error") {
          throw new DOMException("Share failed", "NotAllowedError");
        }
      };
    });

    // Public poll page
    await sharePage.goto(`${origin}/vote/${poll.id}?created=1#extra`);
    await sharePage.getByRole("heading", { name: poll.title }).waitFor();
    const pollShare = sharePage.locator("[data-native-share]");
    assert.public.equal(await pollShare.count(), 1);
    assert.public.equal(await pollShare.textContent(), "Share link");
    await sharePage.getByRole("button", { name: "Copy poll link", exact: true }).waitFor();
    await pollShare.click();
    assert.deepEqual(await sharePage.evaluate(() => window.__sharedCalls), [
      { title: poll.title, url: `${origin}/vote/${poll.id}` },
    ]);

    // Clipboard fallback on poll page still works (nextElementSibling intact)
    await sharePage.evaluate(() => {
      navigator.clipboard.writeText = async () => {
        throw new DOMException("Denied", "NotAllowedError");
      };
    });
    await sharePage.getByRole("button", { name: "Copy poll link", exact: true }).click();
    const fallbackInput = sharePage.getByLabel("Public link", { exact: true });
    await fallbackInput.waitFor();
    assert.equal(await fallbackInput.inputValue(), `${origin}/vote/${poll.id}`);

    // AbortError is silent; other errors show fallback toast
    await sharePage.evaluate(() => {
      window.__shareOutcome = "abort";
      document.querySelector("#toast").classList.remove("show");
      document.querySelector("#toast").textContent = "";
    });
    await pollShare.click();
    assert.public.equal(await sharePage.locator("#toast").textContent(), "");

    await sharePage.evaluate(() => {
      window.__shareOutcome = "error";
    });
    await pollShare.click();
    await sharePage
      .locator("#toast")
      .getByText("Could not open share sheet. Use Copy link instead.", { exact: true })
      .waitFor();

    // Public task page
    await sharePage.goto(`${origin}/task/${task.id}?ref=1#hash`);
    await sharePage.getByRole("heading", { name: task.title }).waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 1);
    await sharePage.getByRole("button", { name: "Copy task link", exact: true }).waitFor();
    await sharePage.evaluate(() => {
      window.__sharedCalls = [];
      window.__shareOutcome = "resolve";
    });
    await sharePage.locator("[data-native-share]").click();
    assert.deepEqual(await sharePage.evaluate(() => window.__sharedCalls), [
      { title: task.title, url: `${origin}/task/${task.id}` },
    ]);

    // Public giveaway page
    await sharePage.goto(`${origin}/sale/${sale.id}?ref=1#hash`);
    await sharePage.getByRole("heading", { name: sale.title }).waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 1);
    await sharePage.getByRole("button", { name: "Copy public link", exact: true }).waitFor();
    await sharePage.evaluate(() => {
      window.__sharedCalls = [];
      window.__shareOutcome = "resolve";
    });
    await sharePage.locator("[data-native-share]").click();
    assert.deepEqual(await sharePage.evaluate(() => window.__sharedCalls), [
      { title: sale.title, url: `${origin}/sale/${sale.id}` },
    ]);

    // Management pages and /secrex never render [data-native-share]
    await sharePage.goto(`${origin}/vote/${poll.id}/manage`);
    await sharePage.getByLabel("Management password").fill(poll.manageKey);
    await sharePage.getByRole("button", { name: "Unlock", exact: true }).click();
    await sharePage.getByRole("heading", { name: "Manage this poll" }).waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 0);

    await sharePage.goto(`${origin}/task/${task.id}/manage`);
    await sharePage.getByLabel("Management password").fill(taskPassword);
    await sharePage.getByRole("button", { name: "Unlock", exact: true }).click();
    await sharePage.getByRole("heading", { name: "Manage this task" }).waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 0);

    await sharePage.goto(`${origin}/sale/${sale.id}/manage`);
    await sharePage.getByLabel("Management password").fill(sale.manageKey);
    await sharePage.getByRole("button", { name: "Unlock", exact: true }).click();
    await sharePage.getByRole("heading", { name: "Manage giveaway" }).waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 0);

    await sharePage.goto(`${origin}/secrex`);
    await sharePage.locator("#secrex-compose").waitFor();
    assert.public.equal(await sharePage.locator("[data-native-share]").count(), 0);

    assert.public.deepEqual(shareErrors, []);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "form error focus and locate button feedback across giveaway and task forms",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin } = f;

    // 1. /create/sale: #sale-location-status has aria-live="polite", locate button toggles Try again / Refresh location
    await page.goto(`${origin}/create/sale`);
    await page.locator("#sale-form").waitFor();
    assert.equal(
      await page.locator("#sale-location-status").getAttribute("aria-live"),
      "polite",
    );

    await page.evaluate(() => {
      window.__origGetCurrentPosition =
        navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = (_success, error) => {
        error({ code: 1, PERMISSION_DENIED: 1 });
      };
    });
    await page.locator("#sale-locate").click();
    await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
    assert.public.equal(await page.locator("#sale-locate").textContent(), "Try again");
    assert.public.equal(await page.locator("#sale-locate").isDisabled(), false);

    await page.evaluate(() => {
      navigator.geolocation.getCurrentPosition = window.__origGetCurrentPosition;
    });
    await page.locator("#sale-locate").click();
    await page.getByRole("button", { name: "Refresh location", exact: true }).waitFor();
    assert.equal(
      await page.locator("#sale-locate").textContent(),
      "Refresh location",
    );
    assert.public.equal(await page.locator("#sale-locate").isDisabled(), false);

    // 2. /create/sale submission error focuses #sale-error with tabIndex === -1
    await page.locator("#sale-title").fill("Free desk lamp");
    await page.locator("#sale-description").fill("Works well, warm bulb included.");
    await page.locator("#pickup-location").fill("Outside north entrance");
    await page.locator("#sale-pickup-start").fill("2026-06-10T15:00");
    await page.locator("#sale-pickup-end").fill("2026-06-10T14:00");
    await page.locator("#sale-map-consent").check();
    await page.locator("#sale-retention").check();
    await page.locator("#publish-sale").click();

    const saleErrorState = await page.evaluate(() => {
      const node = document.querySelector("#sale-error");
      return {
        hidden: node.hidden,
        text: node.textContent,
        tabIndex: node.tabIndex,
        isFocused: document.activeElement === node,
      };
    });
    assert.public.equal(saleErrorState.hidden, false);
    assert.public.equal(
      saleErrorState.text,
      "Choose a pickup start and end time in order.",
    );
    assert.public.equal(saleErrorState.tabIndex, -1);
    assert.public.equal(saleErrorState.isFocused, true);

    // 3. /create/task locate button toggles Try again / Refresh location
    await page.goto(`${origin}/create/task`);
    await page.locator("#task-form").waitFor();
    await page.evaluate(() => {
      window.__origGetCurrentPosition =
        navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      navigator.geolocation.getCurrentPosition = (_success, error) => {
        error({ code: 1, PERMISSION_DENIED: 1 });
      };
    });
    await page.locator("#task-locate").click();
    await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
    assert.public.equal(await page.locator("#task-locate").textContent(), "Try again");
    assert.public.equal(await page.locator("#task-locate").isDisabled(), false);

    await page.evaluate(() => {
      navigator.geolocation.getCurrentPosition = window.__origGetCurrentPosition;
    });
    await page.locator("#task-locate").click();
    await page.getByRole("button", { name: "Refresh location", exact: true }).waitFor();
    assert.equal(
      await page.locator("#task-locate").textContent(),
      "Refresh location",
    );
    assert.public.equal(await page.locator("#task-locate").isDisabled(), false);

    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "header navigation aria-current synchronization and 390x844 mobile touch targets",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;

    async function navState() {
      return page.evaluate(() =>
        [...document.querySelectorAll("header nav a[data-nav]")].map((link) => ({
          nav: link.dataset.nav,
          active: link.classList.contains("active"),
          ariaCurrent: link.getAttribute("aria-current"),
        })),
      );
    }

    const expectedRoutes = [
      { path: "/PostList", activeNav: "list", waitSelector: ".list-page" },
      { path: "/saved", activeNav: "saved", waitSelector: "main h1" },
      { path: "/create", activeNav: "create", waitSelector: "#create-form" },
      { path: "/create/task", activeNav: "create", waitSelector: "#task-form" },
      { path: "/create/sale", activeNav: "create", waitSelector: "#sale-form" },
      { path: "/secrex", activeNav: "create", waitSelector: "#secrex-compose" },
    ];

    for (const { path, activeNav, waitSelector } of expectedRoutes) {
      await page.goto(`${origin}${path}`);
      await page.locator(waitSelector).waitFor();
      const state = await navState();
      assert.public.deepEqual(state.map(item => item.nav), ["create", "saved", "list"], `Header navigation on ${path}`);
      for (const item of state) {
        if (item.nav === activeNav) {
          assert.public.equal(item.active, true, `${path} -> [data-nav="${item.nav}"] should have .active`);
          assert.public.equal(item.ariaCurrent, "page", `${path} -> [data-nav="${item.nav}"] should have aria-current="page"`);
        } else {
          assert.public.equal(item.active, false, `${path} -> [data-nav="${item.nav}"] should not have .active`);
          assert.public.equal(item.ariaCurrent, null, `${path} -> [data-nav="${item.nav}"] should not have aria-current`);
        }
      }
    }

    const poll = await store.create({
      title: "Nav reset detail poll",
      options: ["Yes", "No"],
      visibility: "unlisted",
    });
    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    const detailNav = await navState();
    for (const item of detailNav) {
      assert.public.equal(item.active, false, `/vote/:id -> [data-nav="${item.nav}"] should not have .active`);
      assert.public.equal(item.ariaCurrent, null, `/vote/:id -> [data-nav="${item.nav}"] should not have aria-current`);
    }

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto(`${origin}/PostList`);
    await page.locator(".list-page").waitFor();
    const postListMetrics = await page.evaluate(() => {
      const selectors = [
        'header nav a[data-nav="list"]',
        'header nav a[data-nav="saved"]',
        'header nav a[data-nav="create"]',
        ".filter-tabs button",
        ".view-switch button",
        ".near-button",
        ".language-control select",
      ];
      const heights = {};
      for (const sel of selectors) {
        const els = [...document.querySelectorAll(sel)];
        heights[sel] = els.map((el) => el.getBoundingClientRect().height);
      }
      return {
        heights,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    assert.ok(
      postListMetrics.scrollWidth <= postListMetrics.innerWidth,
      `Expected /PostList scrollWidth (${postListMetrics.scrollWidth}) <= innerWidth (${postListMetrics.innerWidth})`,
    );
    for (const [sel, list] of Object.entries(postListMetrics.heights)) {
      assert.ok(list.length > 0, `Expected elements for ${sel} on /PostList`);
      for (const h of list) {
        assert.ok(h >= 44, `Expected ${sel} height (${h}) >= 44 on /PostList at 390x844`);
      }
    }

    await page.goto(`${origin}/create`);
    await page.locator("#create-form").waitFor();
    const createMetrics = await page.evaluate(() => {
      const selectors = [
        'header nav a[data-nav="list"]',
        'header nav a[data-nav="saved"]',
        'header nav a[data-nav="create"]',
        ".language-control select",
      ];
      const heights = {};
      for (const sel of selectors) {
        const els = [...document.querySelectorAll(sel)];
        heights[sel] = els.map((el) => el.getBoundingClientRect().height);
      }
      return {
        heights,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    assert.ok(
      createMetrics.scrollWidth <= createMetrics.innerWidth,
      `Expected /create scrollWidth (${createMetrics.scrollWidth}) <= innerWidth (${createMetrics.innerWidth})`,
    );
    for (const [sel, list] of Object.entries(createMetrics.heights)) {
      assert.ok(list.length > 0, `Expected elements for ${sel} on /create`);
      for (const h of list) {
        assert.ok(h >= 44, `Expected ${sel} height (${h}) >= 44 on /create at 390x844`);
      }
    }

    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "saved link controls report unavailable Web Locks without unhandled rejections",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;
    const unavailableText = "This browser cannot store this item.";
    const savedKey = "scaletag-saved-posts";
    await page.addInitScript(() => {
      window.__rejections = [];
      window.addEventListener("unhandledrejection", (event) => window.__rejections.push(String(event.reason)));
    });
    const denyLocks = () => page.evaluate(() => {
      Object.defineProperty(navigator.locks, "request", {
        configurable: true,
        value: () => Promise.reject(new DOMException("Denied", "SecurityError")),
      });
    });
    const allowLocks = () => page.evaluate(() => { delete navigator.locks.request; });
    const rejections = () => page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return window.__rejections;
    });
    const readSaved = () => page.evaluate((key) => localStorage.getItem(key), savedKey);

    const poll = await store.create({ title: "Locked saved poll", options: ["A", "B"], visibility: "unlisted" });
    await page.goto(`${origin}/vote/${poll.id}`);
    await page.getByRole("heading", { name: poll.title }).waitFor();
    await denyLocks();
    await page.getByRole("button", { name: "Save post", exact: true }).click();
    await page.locator(".share-card").getByText(unavailableText, { exact: true }).waitFor();
    assert.public.equal(await readSaved(), null);
    assert.public.deepEqual(await rejections(), []);

    const other = { path: `/task/${"1".repeat(24)}`, title: "Neighbouring saved task" };
    const items = [{ path: `/vote/${poll.id}`, title: poll.title }, other];
    await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [savedKey, items]);
    await page.goto(`${origin}/saved`);
    const row = page.locator(".saved-posts li").filter({ hasText: poll.title });
    await row.waitFor();
    await denyLocks();
    await row.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("status").and(page.getByText(unavailableText, { exact: true })).waitFor();
    assert.public.equal(await row.count(), 1);
    assert.deepEqual(JSON.parse(await readSaved()), items);
    assert.public.deepEqual(await rejections(), []);

    await allowLocks();
    await row.getByRole("button", { name: "Remove", exact: true }).click();
    const undo = page.getByRole("button", { name: "Undo removal", exact: true });
    await undo.waitFor();
    await row.waitFor({ state: "detached" });
    await denyLocks();
    await undo.click();
    await page.locator(".saved-recovery-status").getByText(unavailableText, { exact: true }).waitFor();
    assert.deepEqual(JSON.parse(await readSaved()), [other]);
    assert.public.deepEqual(await rejections(), []);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "saving a removed link again in another tab clears the undo offer on /saved",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin } = f;
    const savedKey = "scaletag-saved-posts";
    const removed = { path: `/task/${"2".repeat(24)}`, title: "Saved again elsewhere" };
    const kept = { path: `/sale/${"3".repeat(24)}`, title: "Still saved giveaway" };
    await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [savedKey, [removed, kept]]);
    await page.goto(`${origin}/saved`);
    const rows = page.locator(".saved-posts li");
    const removedRow = rows.filter({ hasText: removed.title });
    await removedRow.getByRole("button", { name: "Remove", exact: true }).click();
    const undo = page.getByRole("button", { name: "Undo removal", exact: true });
    await undo.waitFor();
    await removedRow.waitFor({ state: "detached" });
    assert.public.equal(await page.locator(".saved-recovery-status").textContent(), "Saved link removed.");

    // Another tab saves the same link again and this tab receives the storage event.
    await page.evaluate(([key, value]) => {
      localStorage.setItem(key, JSON.stringify(value));
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
    }, [savedKey, [removed, kept]]);
    await page.getByRole("link", { name: removed.title }).waitFor();
    await undo.waitFor({ state: "hidden" });
    assert.public.equal(await page.locator(".saved-recovery-status").textContent(), "");
    assert.public.equal(await rows.count(), 2);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "management pages save the edited title to saved links",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;
    const savedKey = "scaletag-saved-posts";

    async function editTitleAndSave(newTitle, path) {
      await page.getByText("Edit public details", { exact: true }).click();
      await page.locator("#owner-title").fill(newTitle);
      await page.getByRole("button", { name: "Save changes", exact: true }).click();
      await page.getByText("Changes saved.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Save management link", exact: true }).click();
      await page.getByRole("button", { name: "Remove from saved links", pressed: true }).waitFor();
      assert.deepEqual(
        await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), savedKey),
        [{ path, title: newTitle }],
      );
      await page.evaluate((key) => localStorage.removeItem(key), savedKey);
    }

    const { password, ...credentials } = await createTaskCredentials();
    const task = await store.create({
      ...credentials, type: "task", title: "Original task title", description: "Water the plants.",
      signature: "Jules", reward: "Coffee", options: [], visibility: "unlisted",
    });
    await page.goto(`${origin}/task/${task.id}/manage`);
    await page.getByLabel("Management password").fill(password);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.getByRole("heading", { name: "Manage this task" }).waitFor();
    await editTitleAndSave("Edited task title", `/task/${task.id}/manage`);

    const sale = await store.create({
      type: "sale", giveawayVersion: 1, title: "Original giveaway title", description: "A small shelf.",
      signature: "Jules", pickupLocation: "Front porch", options: [], visibility: "unlisted",
    });
    await page.goto(`${origin}/sale/${sale.id}/manage`);
    await page.getByLabel("Management password").fill(sale.manageKey);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.getByRole("heading", { name: "Manage giveaway" }).waitFor();
    await editTitleAndSave("Edited giveaway title", `/sale/${sale.id}/manage`);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "batch removing verified unavailable links on /saved supports one-click undo and hides offline",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, context, origin, store } = f;
    const savedKey = "scaletag-saved-posts";
    await page.addInitScript(() => {
      window.__rejections = [];
      window.addEventListener("unhandledrejection", (event) => window.__rejections.push(String(event.reason)));
    });
    const rejections = () => page.evaluate(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return window.__rejections;
    });

    const availablePoll = await store.create({
      title: "Available community poll",
      options: ["Yes", "No"],
      visibility: "unlisted",
    });
    const unavailableFirst = { path: `/task/${"a".repeat(24)}`, title: "Expired task link 1" };
    const availableEntry = { path: `/vote/${availablePoll.id}`, title: availablePoll.title };
    const unavailableSecond = { path: `/sale/${"b".repeat(24)}`, title: "Expired giveaway link 2" };
    const initialEntries = [unavailableFirst, availableEntry, unavailableSecond];

    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, JSON.stringify(value)),
      [savedKey, initialEntries],
    );
    await page.goto(`${origin}/saved`);

    const batchRemove = page.locator("#remove-unavailable-saved");
    await batchRemove.waitFor({ state: "visible" });
    assert.public.equal(await batchRemove.textContent(), "Remove unavailable links");

    // Offline state hides #remove-unavailable-saved
    await context.setOffline(true);
    await batchRemove.waitFor({ state: "hidden" });
    await context.setOffline(false);
    await batchRemove.waitFor({ state: "visible" });

    // Clicking #remove-unavailable-saved removes the 2 unavailable links, keeps the available one, and focuses Undo removal
    await batchRemove.click();
    await batchRemove.waitFor({ state: "hidden" });
    const undo = page.getByRole("button", { name: "Undo removal", exact: true });
    await undo.waitFor({ state: "visible" });
    assert.public.equal(await undo.evaluate((el) => document.activeElement === el), true);
    assert.public.equal(await page.locator(".saved-posts li").count(), 1);
    assert.equal(
      await page.locator(".saved-posts li a").first().textContent(),
      availablePoll.title,
    );
    assert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), savedKey),
      [availableEntry],
    );

    // Clicking Undo removal restores both unavailable links in their original order
    await undo.click();
    await undo.waitFor({ state: "hidden" });
    assert.public.equal(await page.locator(".saved-posts li").count(), 3);
    assert.deepEqual(
      await page.evaluate(() =>
        [...document.querySelectorAll(".saved-posts li .saved-post-details > a")].map((a) => ({
          path: a.getAttribute("href"),
          title: a.textContent,
        })),
      ),
      initialEntries,
    );
    assert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), savedKey),
      initialEntries,
    );

    // Offline render (/saved loaded while offline) also keeps #remove-unavailable-saved hidden
    await context.setOffline(true);
    await page.goto(`${origin}/saved`);
    await page.getByRole("heading", { name: "Saved links", exact: true }).waitFor();
    assert.public.equal(await batchRemove.isHidden(), true);

    assert.public.deepEqual(await rejections(), []);
    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "removing poll options preserves keyboard focus and PostList search syncs on Escape and native clear",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, origin, store } = f;

    // 1. /create option removal focus management
    await page.goto(`${origin}/create`);
    const addOption = page.locator("#add-option");
    await addOption.waitFor();
    await addOption.click();
    await addOption.click();
    await page.getByLabel("Option 1", { exact: true }).fill("Alpha");
    await page.getByLabel("Option 2", { exact: true }).fill("Beta");
    await page.getByLabel("Option 3", { exact: true }).fill("Gamma");
    await page.getByLabel("Option 4", { exact: true }).fill("Delta");

    await page.getByRole("button", { name: "Remove option 2", exact: true }).click();
    assert.public.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "Option 2",
    );
    assert.public.equal(await page.evaluate(() => document.activeElement?.value), "Gamma");

    await page.getByRole("button", { name: "Remove option 3", exact: true }).click();
    assert.public.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "Option 2",
    );
    assert.public.equal(await page.evaluate(() => document.activeElement?.value), "Gamma");

    // 2. Owner-edit option removal focus management
    const editablePoll = await store.create({
      title: "Neighborhood garden vote",
      options: ["Tomatoes", "Herbs"],
      visibility: "public",
    });
    const secondPoll = await store.create({
      title: "Evening movie selection",
      options: ["Comedy", "Sci-Fi"],
      visibility: "public",
    });

    await page.goto(`${origin}/vote/${editablePoll.id}/manage`);
    await page.getByLabel("Management password").fill(editablePoll.manageKey);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.getByRole("heading", { name: "Manage this poll" }).waitFor();
    await page.getByText("Edit public details", { exact: true }).click();
    await page.locator("#owner-add-option").click();
    await page.locator("#owner-option-3").fill("Flowers");
    await page.getByRole("button", { name: "Remove option 3", exact: true }).click();
    assert.public.equal(await page.evaluate(() => document.activeElement?.id), "owner-option-2");

    // 3. /PostList search Escape & native clear sync
    await page.goto(`${origin}/PostList`);
    await page.getByRole("heading", { name: editablePoll.title }).waitFor();
    await page.getByRole("heading", { name: secondPoll.title }).waitFor();

    const searchInput = page.locator("#post-query");
    const clearSearch = page.locator("#clear-post-search");
    assert.public.equal(await clearSearch.isHidden(), true);

    // 3a. Typing an unsubmitted value into #post-query and pressing Escape clears #post-query cleanly
    await searchInput.fill("Unsubmitted draft");
    await searchInput.press("Escape");
    assert.public.equal(await searchInput.inputValue(), "");
    assert.public.equal(await clearSearch.isHidden(), true);

    // 3b. Submitting a search query filters the list and shows #clear-post-search; pressing Escape clears, hides #clear-post-search, and reloads unfiltered list
    await searchInput.fill("garden");
    await searchInput.press("Enter");
    await clearSearch.waitFor({ state: "visible" });
    await page.locator("#list-count").filter({ hasText: "1 post shown" }).waitFor();
    await page.getByRole("heading", { name: editablePoll.title }).waitFor({ state: "visible" });
    assert.public.equal(await page.getByRole("heading", { name: secondPoll.title }).isHidden(), true);

    await searchInput.focus();
    await searchInput.press("Escape");
    assert.public.equal(await searchInput.inputValue(), "");
    await clearSearch.waitFor({ state: "hidden" });
    await page.locator("#list-count").filter({ hasText: "2 posts shown" }).waitFor();
    await page.getByRole("heading", { name: secondPoll.title }).waitFor({ state: "visible" });
    await page.getByRole("heading", { name: editablePoll.title }).waitFor({ state: "visible" });

    // 3c. Submitting a search query again, then clearing #post-query and dispatching native "search" event hides #clear-post-search and reloads unfiltered list
    await searchInput.fill("movie");
    await searchInput.press("Enter");
    await clearSearch.waitFor({ state: "visible" });
    await page.locator("#list-count").filter({ hasText: "1 post shown" }).waitFor();
    await page.getByRole("heading", { name: secondPoll.title }).waitFor({ state: "visible" });
    assert.public.equal(await page.getByRole("heading", { name: editablePoll.title }).isHidden(), true);

    await searchInput.evaluate((input) => {
      input.value = "";
      input.dispatchEvent(new Event("search", { bubbles: true }));
    });
    assert.public.equal(await searchInput.inputValue(), "");
    await clearSearch.waitFor({ state: "hidden" });
    await page.locator("#list-count").filter({ hasText: "2 posts shown" }).waitFor();
    await page.getByRole("heading", { name: editablePoll.title }).waitFor({ state: "visible" });
    await page.getByRole("heading", { name: secondPoll.title }).waitFor({ state: "visible" });

    assert.public.deepEqual(f.errors, []);
  },
);

test(
  "code review round 51 fixes: password hygiene, bulk undo capacity, saved focus, and poll card option count",
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(t);
    const { page, context, origin, store } = f;

    // 1. Poll management page: whitespace-only submit, padded manageKey unlock, and copy fallback cleanup
    const poll3 = await store.create({
      title: "Three option poll",
      options: ["Alpha", "Beta", "Gamma"],
      visibility: "public",
    });
    const poll5 = await store.create({
      title: "Five option poll",
      options: ["One", "Two", "Three", "Four", "Five"],
      visibility: "public",
    });

    await page.goto(`${origin}/vote/${poll3.id}/manage`);
    const managePassword = page.locator("#manage-password");
    await managePassword.waitFor();
    await managePassword.fill("   ");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.locator("#manage-password-form .form-error").filter({ hasText: "The management password is invalid." }).waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => document.activeElement?.id), "manage-password");

    await managePassword.fill(` ${poll3.manageKey} `);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.getByRole("heading", { name: "Manage this poll" }).waitFor();

    const copyManage = page.locator("#copy-manage-link");
    const copyFallback = page.locator("#manage-copy-fallback");
    const copyText = page.locator("#manage-copy-text");

    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard denied"));
    });
    await copyManage.click();
    await copyFallback.waitFor({ state: "visible" });
    assert.equal((await copyText.inputValue()).includes(poll3.manageKey), true);

    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.resolve();
    });
    await copyManage.click();
    await copyFallback.waitFor({ state: "hidden" });
    assert.public.equal(await copyText.inputValue(), "");

    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard denied"));
    });
    await copyManage.click();
    await copyFallback.waitFor({ state: "visible" });
    assert.equal((await copyText.inputValue()).includes(poll3.manageKey), true);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    assert.public.equal(await copyFallback.isHidden(), true);
    assert.public.equal(await copyText.inputValue(), "");

    // 2. Task management page: short/non-64-hex password shows localized invalid password message and focuses #manage-password
    const { password: _taskPassword, ...taskCredentials } = await createTaskCredentials();
    const task = await store.create({
      ...taskCredentials,
      type: "task",
      title: "Managed task password validation",
      description: "Check short password behavior.",
      reward: "$10",
      signature: "Maya",
      options: [],
      visibility: "unlisted",
    });
    await page.goto(`${origin}/task/${task.id}/manage`);
    await managePassword.waitFor();
    await managePassword.fill("short");
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    const taskError = page.locator("#manage-password-form .form-error");
    await taskError.waitFor({ state: "visible" });
    assert.equal(await taskError.textContent(), "The management password is invalid.");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "manage-password");

    // 3. /PostList: 3-option poll card shows "+ 1 more option" and 5-option poll card shows "+ 3 more options"
    await page.goto(`${origin}/PostList`);
    const card3 = page.locator(".poll-list-card", { has: page.getByRole("heading", { name: poll3.title }) });
    const card5 = page.locator(".poll-list-card", { has: page.getByRole("heading", { name: poll5.title }) });
    await card3.waitFor();
    await card5.waitFor();
    assert.public.equal(await card3.locator(".mini-results small").textContent(), "+ 1 more option");
    assert.public.equal(await card5.locator(".mini-results small").textContent(), "+ 3 more options");

    // 4. /saved bulk undo capacity & focus preservation when #remove-unavailable-saved hides
    const savedKey = "scaletag-saved-posts";
    const unavailableIds = new Set(["dead00", "dead01", "dead02", "dead03"].map((p) => p.padEnd(24, "0")));
    const seedEntries = [];
    for (let i = 0; i < 96; i++) {
      const id = `aa${String(i).padStart(22, "0")}`;
      seedEntries.push({ path: `/vote/${id}`, title: `Available link ${i}` });
    }
    for (const [idx, id] of [...unavailableIds].entries()) {
      seedEntries.push({ path: `/task/${id}`, title: `Unavailable link ${idx}` });
    }

    await page.route("**/api/posts/statuses", async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      const statuses = (body.posts || []).map((p) =>
        unavailableIds.has(p.id) ? "unavailable" : "poll_open",
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ statuses }),
      });
    });

    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, JSON.stringify(value)),
      [savedKey, seedEntries],
    );
    await page.goto(`${origin}/saved`);

    const batchRemove = page.locator("#remove-unavailable-saved");
    await batchRemove.waitFor({ state: "visible" });

    // Focus #remove-unavailable-saved and toggle offline -> hides button and moves focus to #saved-status-filter
    await batchRemove.focus();
    assert.public.equal(await page.evaluate(() => document.activeElement?.id), "remove-unavailable-saved");
    await context.setOffline(true);
    await batchRemove.waitFor({ state: "hidden" });
    assert.public.equal(await page.evaluate(() => document.activeElement?.id), "saved-status-filter");
    await context.setOffline(false);
    await batchRemove.waitFor({ state: "visible" });

    // Remove the 4 unavailable links (96 left)
    await batchRemove.click();
    await batchRemove.waitFor({ state: "hidden" });
    const undo = page.getByRole("button", { name: "Undo removal", exact: true });
    await undo.waitFor({ state: "visible" });
    assert.public.equal(await page.locator(".saved-posts li").count(), 96);

    // Add 2 new saved links (98 left)
    await page.evaluate((key) => {
      const current = JSON.parse(localStorage.getItem(key));
      current.push(
        { path: `/vote/${"bb".padEnd(24, "0")}`, title: "Extra link 1" },
        { path: `/vote/${"cc".padEnd(24, "0")}`, title: "Extra link 2" },
      );
      localStorage.setItem(key, JSON.stringify(current));
    }, savedKey);

    // Click Undo removal -> 98 + 4 > 100, rejected upfront without partial drop
    await undo.click();
    await page.locator(".saved-recovery-status").filter({
      hasText: "Could not restore the link because this browser’s saved links are full.",
    }).waitFor();
    assert.public.equal(await undo.isVisible(), true);
    assert.equal(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).length, savedKey),
      98,
    );

    // Remove those 2 extra links (96 left) and click Undo removal again -> all 4 restored (100 total)
    await page.evaluate((key) => {
      const current = JSON.parse(localStorage.getItem(key)).slice(0, 96);
      localStorage.setItem(key, JSON.stringify(current));
    }, savedKey);
    await undo.click();
    await undo.waitFor({ state: "hidden" });
    assert.equal(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).length, savedKey),
      100,
    );
    assert.public.equal(await page.locator(".saved-posts li").count(), 100);

    await page.unroute("**/api/posts/statuses");
    assert.public.deepEqual(f.errors, []);
  },
);

test("scheduled poll choices stay local to the visitor and carry into the decision", async t => {
  const { browser, origin } = await fixture(t);
  const creator = await browser.newPage({ locale: "en-US", timezoneId: "America/Toronto", viewport: { width: 390, height: 844 } });
  const visitor = await browser.newPage({ locale: "en-US", timezoneId: "Asia/Tokyo", viewport: { width: 320, height: 844 } });
  await creator.goto(origin + "/create");
  await creator.locator("#title").fill("Choose a place and time to meet");
  await creator.locator("#signature").fill("Neighbour");
  await creator.locator("#selection-mode").selectOption("multiple");
  await creator.locator("#results-visibility").selectOption("after_close");
  await creator.locator("#ballot-changes").selectOption("allowed");
  await creator.locator("#post-visibility").selectOption("unlisted");
  const rows = creator.locator("#option-inputs .option-input");
  await rows.nth(0).locator(":scope > input").fill("Library");
  await rows.nth(1).locator(":scope > input").fill("Park");
  await rows.first().locator("summary").click({ timeout: 4000 });
  await rows.first().getByLabel("Start time").fill("2027-01-02T15:00");
  await rows.first().getByLabel("End time").fill("2027-01-02T16:00");
  await rows.first().getByRole("button", { name: "Move option 1 down" }).click();
  await creator.waitForFunction(() => {
    const stored = JSON.parse(localStorage.getItem("scaletag-text-draft-poll") ?? "null");
    const [first, second] = stored?.choices ?? [];
    return first === "Park" && second?.label === "Library"
      && second.startsAt === Date.UTC(2027, 0, 2, 20) && second.endsAt === Date.UTC(2027, 0, 2, 21);
  });
  await creator.reload();
  await rows.last().getByLabel("Start time").waitFor();
  assert.public.equal(await rows.last().getByLabel("Start time").inputValue(), "2027-01-02T15:00");
  assert.public.equal(await rows.last().getByLabel("End time").inputValue(), "2027-01-02T16:00");
  assert.public.equal(await rows.first().locator(":scope > input").inputValue(), "Park");
  await creator.locator("#retention").check();
  const pending = creator.waitForResponse(res => res.url() === origin + "/api/polls" && res.request().method() === "POST");
  await creator.locator("#publish").click();
  const response = await pending;
  assert.public.equal(response.status(), 201);
  const poll = await response.json();

  await creator.goto(origin + "/vote/" + poll.id + "/manage");
  await creator.locator("#manage-password").fill(poll.manageKey);
  await creator.locator("#manage-password-form button[type=submit]").click();
  await creator.getByText("Edit public details", { exact: true }).click();
  const edited = creator.locator("#owner-options > div").last();
  assert.public.equal(await edited.getByLabel("Start time").inputValue(), "2027-01-02T15:00");
  await edited.getByLabel("Start time").fill("2027-01-02T15:30");
  await creator.locator("#owner-edit-form button[type=submit]").click();
  await creator.locator("#owner-edit-form").getByText("Changes saved.", { exact: true }).waitFor();

  await visitor.goto(origin + "/vote/" + poll.id);
  const timed = visitor.getByRole("checkbox", { name: /Library.*5:30 AM.*UTC\+09:00/ });
  await timed.check();
  await visitor.getByRole("checkbox", { name: "Park" }).check();
  assert.public.equal(await visitor.locator("#results .result-row").count(), 0);
  await visitor.locator("#cast-vote").click();
  await visitor.locator("#change-vote").click();
  assert.ok(await timed.isChecked());
  assert.public.equal(await visitor.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await creator.locator("#poll-decision-editor summary").click();
  const decision = creator.locator("#decision-option");
  await decision.selectOption({ label: await decision.getByRole("option", { name: /Library/ }).textContent() });
  assert.public.equal(await creator.locator("#decision-start").inputValue(), "2027-01-02T15:30");
  assert.public.equal(await creator.locator("#decision-end").inputValue(), "2027-01-02T16:00");
  creator.once("dialog", dialog => dialog.accept());
  await creator.locator("#poll-decision-form button[type=submit]").click();
  await visitor.reload();
  await visitor.locator("#confirmed-decision").getByText(/UTC\+09:00/).waitFor();
  const event = await visitor.request.get(origin + "/api/polls/" + poll.id + "/event.ics");
  assert.public.equal(event.status(), 200);
  assert.match(await event.text(), /DTSTART:20270102T203000Z\r\nDTEND:20270102T210000Z/);
  await creator.getByRole("button", { name: "Copy to new draft" }).click();
  await rows.last().getByLabel("Start time").waitFor();
  assert.public.equal(await rows.last().getByLabel("Start time").inputValue(), "2027-01-02T15:30");
});

test("availability ballots show both answers to organizers and keep other ballots private", async t => {
  const { browser, origin } = await fixture(t);
  const owner = await browser.newPage({ locale: "en-US" });
  const voter = await browser.newPage({ locale: "en-US", viewport: { width: 320, height: 844 } });
  const other = await browser.newPage({ locale: "en-US" });
  await owner.context().grantPermissions(["geolocation"]);
  await owner.context().setGeolocation({ latitude: 43.65, longitude: -79.38 });

  await owner.goto(origin + "/create");
  await owner.locator("#title").fill("Which venue could work?");
  await owner.locator("#signature").fill("Neighbour");
  await owner.getByLabel("Option 1", { exact: true }).fill("Library");
  await owner.getByLabel("Option 2", { exact: true }).fill("Park");
  await owner.locator("#selection-mode").selectOption("availability", { timeout: 4000 });
  await owner.locator("#ballot-changes").selectOption("allowed");
  await owner.locator("#results-visibility").selectOption("after_close");
  await owner.locator("#map-consent").check();
  await owner.locator("#retention").check();
  const published = owner.waitForResponse(res => res.url() === origin + "/api/polls" && res.request().method() === "POST");
  await owner.locator("#publish").click();
  const response = await published;
  assert.public.equal(response.status(), 201);
  const poll = await response.json();
  const url = origin + "/vote/" + poll.id;

  await voter.goto(url);
  await voter.getByLabel("Library", { exact: true }).selectOption("available");
  await voter.getByLabel("Park", { exact: true }).selectOption("if-needed");
  await voter.locator("#cast-vote").click();
  await voter.locator("#change-vote").click();
  assert.equal(await voter.getByLabel("Park", { exact: true }).inputValue(), "if-needed");
  await voter.locator("#cancel-vote-change").click();
  await other.goto(url);
  assert.public.equal(await other.getByLabel("Park", { exact: true }).inputValue(), "unavailable");
  assert.public.equal(await other.locator("#results .result-row").count(), 0);
  assert.ok(await voter.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const allUnavailable = other.waitForEvent("dialog");
  const submit = other.locator("#cast-vote").click();
  const dialog = await allUnavailable;
  assert.equal(dialog.message(), "Submit a ballot with every option unavailable?");
  await dialog.accept();
  await submit;
  await other.locator("#change-vote").waitFor();

  const close = await owner.request.post(origin + "/api/polls/" + poll.id + "/state", {
    headers: { origin }, data: { key: poll.manageKey, state: "closed" },
  });
  assert.public.equal(close.status(), 200);
  await other.reload();
  await other.getByText("Ballots submitted: 2", { exact: true }).waitFor();
  const park = other.locator("#results .result-row").filter({ hasText: "Park" });
  await park.getByText(/1.*if needed/i).waitFor();
  const library = other.locator("#results .result-row").filter({ hasText: "Library" });
  await library.getByText(/1.*available/i).waitFor();
  await other.goto(origin + "/PostList");
  const card = other.getByRole("link", { name: /Which venue could work/ });
  await card.getByText("0 available · 1 if needed", { exact: true }).waitFor();
  assert.public.match(await card.locator(".card-bottom").textContent(), /Ballots submitted: 2/);
});

test("organizer compares and refreshes private totals before confirming a public decision", async t => {
  const { browser, origin } = await fixture(t);
  const owner = await browser.newPage({ locale: "en-US", viewport: { width: 320, height: 844 } });
  const first = await browser.newPage({ locale: "en-US" });
  const second = await browser.newPage({ locale: "en-US" });

  await owner.goto(origin + "/create");
  await owner.locator("#title").fill("Where should the group meet?");
  await owner.locator("#signature").fill("Neighbour");
  await owner.getByLabel("Option 1", { exact: true }).fill("Library");
  await owner.getByLabel("Option 2", { exact: true }).fill("Park");
  await owner.locator("#selection-mode").selectOption("availability");
  await owner.locator("#results-visibility").selectOption("organizer_first", { timeout: 4000 });
  await owner.locator("#post-visibility").selectOption("unlisted");
  await owner.locator("#retention").check();
  const publishing = owner.waitForResponse(r => r.url() === origin + "/api/polls" && r.request().method() === "POST");
  await owner.locator("#publish").click();
  const created = await publishing;
  assert.public.equal(created.status(), 201);
  const poll = await created.json();
  assert.public.equal(poll.organizerTally, undefined);
  const publicPath = origin + "/vote/" + poll.id;

  await first.goto(publicPath);
  await first.getByLabel("Library", { exact: true }).selectOption("available");
  await first.locator("#cast-vote").click();
  await first.getByText("Your vote is counted ✓", { exact: true }).waitFor();
  await first.locator("#results-updated").getByText(/The organizer can see the totals/).waitFor();
  assert.public.equal(await first.locator("#results .result-row").count(), 0);
  assert.public.equal(await first.locator("#download-result-card").isVisible(), false);

  await owner.goto(publicPath + "/manage");
  await owner.locator("#manage-password").fill(poll.manageKey);
  await owner.locator("#manage-password-form button[type=submit]").click();
  await owner.locator("#poll-decision-editor summary").click();
  const tally = owner.locator("#poll-manager-tally");
  await tally.getByRole("heading", { name: "Private tally" }).waitFor();
  await tally.getByText("1 available · 0 if needed", { exact: true }).waitFor();
  assert.public.match(await tally.textContent(), /Ballots submitted: 1/);
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await second.goto(publicPath);
  await second.getByLabel("Park", { exact: true }).selectOption("if-needed");
  await second.locator("#cast-vote").click();
  await second.getByText("Your vote is counted ✓", { exact: true }).waitFor();
  await tally.getByRole("button", { name: "Refresh tally" }).click();
  await tally.getByText("0 available · 1 if needed", { exact: true }).waitFor();
  assert.public.match(await tally.textContent(), /Ballots submitted: 2/);
  await tally.getByText("Tally updated.", { exact: true }).waitFor();

  await owner.locator("#decision-option").selectOption({ label: "Library" });
  owner.once("dialog", dialog => dialog.accept());
  await owner.locator("#poll-decision-form button[type=submit]").click();
  await owner.locator("#confirmed-decision").getByRole("heading", { name: "Confirmed decision" }).waitFor();
  await first.reload();
  await first.getByText("0 available · 1 if needed", { exact: true }).waitFor();
  assert.public.equal(await first.locator("#download-result-card").isVisible(), true);
});

test("the organizer can add, update and clear the confirmed meeting location", async t => {
  const { browser, origin, store } = await fixture(t);
  const owner = await browser.newPage({ locale: "en-US", timezoneId: "UTC", viewport: { width: 320, height: 844 } });
  const reader = await browser.newPage({ locale: "en-US" });
  const poll = await store.create({ title: "Neighbourhood meeting", options: ["Friday", "Saturday"], visibility: "unlisted" });
  const url = origin + "/vote/" + poll.id;
  const calendar = origin + "/api/polls/" + poll.id + "/event.ics";
  await owner.goto(url + "/manage");
  await owner.locator("#manage-password").fill(poll.manageKey);
  await owner.locator("#manage-password-form button[type=submit]").click();
  const summary = owner.locator("#poll-decision-editor summary");
  const location = owner.getByLabel("Meeting location (optional)", { exact: true });
  const confirm = async () => {
    const response = owner.waitForResponse(r => r.url().endsWith("/state") && r.request().method() === "POST");
    owner.once("dialog", dialog => dialog.accept());
    await owner.locator("#poll-decision-form button[type=submit]").click();
    assert.public.equal((await response).status(), 200);
    await owner.locator("#poll-decision-editor[open]").waitFor({ state: "hidden" });
  };

  await summary.click();
  await owner.locator("#decision-option").selectOption({ label: "Friday" });
  await location.fill("Central Library", { timeout: 4000 });
  await confirm();
  await reader.goto(url);
  const decision = reader.locator("#confirmed-decision");
  await decision.getByText("Central Library", { exact: true }).waitFor();
  assert.public.equal((await reader.request.get(calendar)).status(), 404);

  await summary.click();
  assert.equal(await location.inputValue(), "Central Library");
  await location.fill("Central Library, east entrance");
  await owner.locator("#decision-start").fill("2030-01-05T20:00");
  await owner.locator("#decision-end").fill("2030-01-05T21:00");
  await confirm();
  await reader.reload();
  await decision.getByText("Central Library, east entrance", { exact: true }).waitFor();
  let ics = await reader.request.get(calendar);
  assert.public.equal(ics.status(), 200);
  const text = await ics.text();
  assert.match(text, /\r\nLOCATION:Central Library\\, east entrance\r\n/);
  const id = text.match(/\r\nUID:([^\r\n]+)/)?.[1];
  assert.ok(id);
  assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await summary.click();
  await location.fill("");
  await confirm();
  await reader.reload();
  await decision.getByRole("heading", { name: "Confirmed decision" }).waitFor();
  assert.equal(await decision.getByText("Meeting location", { exact: true }).count(), 0);
  ics = await reader.request.get(calendar);
  const latest = await ics.text();
  assert.equal(latest.match(/\r\nUID:([^\r\n]+)/)?.[1], id);
  assert.doesNotMatch(latest, /\r\nLOCATION:/);
});

test("the offline page stays dark and reads the theme script from the cache", async (t) => {
  const { context, errors, origin, page } = await fixture(t);
  const { check, done } = themeChecks();
  await context.addInitScript(themeProbe);
  await page.locator("#theme-toggle").click();
  check("theme script in the cache", true, (await cachedPaths(page)).includes("/theme.js"));
  await context.setOffline(true);
  const served = [];
  page.on("response", response => {
    if (new URL(response.url()).pathname === "/theme.js") served.push(response.fromServiceWorker());
  });
  for (const step of ["opened", "reloaded"]) {
    if (step === "opened") await page.goto(`${origin}/create?lang=en`);
    else await page.reload();
    await page.getByRole("heading", { name: "Connection unavailable.", exact: true }).waitFor();
    await page.locator("#theme-toggle").waitFor();
    check(`offline page ${step}`, { theme: "dark", atBody: "dark", page: DARK_PAGE, icon: "sun" }, await themeState(page));
    check(`offline text ${step}`, DARK_TEXT, await page.evaluate(() => getComputedStyle(document.body).color));
  }
  check("theme script served by the service worker", [true, true], served);
  check("page errors", [], errors);
  done();
});
