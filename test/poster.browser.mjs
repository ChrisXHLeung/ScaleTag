import test from "node:test";
import assert from "./evidence.mjs";
import { themeChecks, themeProbe } from "./theme.mjs";
import { chromium } from "playwright";
import sharp from "sharp";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";
import { DAY, PollStore } from "../src/store.js";

async function makePhotoDataUrl(r, g, b) {
  const buf = await sharp({
    create: { width: 120, height: 90, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${buf.toString("base64")}`;
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-poster-"));
  let now = Date.now();
  const store = new PollStore(directory, { clock: () => now });
  await store.init();
  let app;
  const server = createServer((req, res) => app(req, res)).listen(
    0,
    "127.0.0.1",
  );
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = createApp(store, { origin });
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  t.after(async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
    await rm(directory, { recursive: true, force: true });
  });

  return { store, origin, page, errors, advance: (ms) => { now += ms; } };
}

test("poll, task, and sale generate 2480x3508 A4 posters, preserve pure QR, follow language, and invoke print", async (t) => {
  const { store, origin, page, errors } = await fixture(t);

  const img1 = await makePhotoDataUrl(23, 70, 162);
  const img2 = await makePhotoDataUrl(199, 40, 61);
  const img3 = await makePhotoDataUrl(83, 100, 127);

  const poll = await store.create({
    type: "poll",
    title: "Community Garden Watering Schedule",
    description: "Should we water the raised beds on Tuesday and Friday evenings?",
    options: ["Tuesday & Friday 6 PM", "Wednesday & Saturday 7 AM", "Keep current schedule"],
    signature: "Maple Block",
    images: [img1, img2],
    location: { latitude: 43.65, longitude: -79.38 },
    retentionAccepted: true,
  });

  const task = await store.create({
    type: "task",
    title: "Help carry donated chairs to Room B",
    description: "Need two people for 20 minutes before the Saturday meetup.",
    reward: "Fresh coffee and muffins",
    signature: "Alex",
    authKey: "a".repeat(64),
    options: [],
    images: [],
    location: { latitude: 43.65, longitude: -79.38 },
    retentionAccepted: true,
  });

  const sale = await store.create({
    type: "sale",
    title: "Wooden Kids Bookshelf",
    description: "Solid pine, gently used, clean and ready for pickup at the lobby.",
    pickupLocation: "Outside the north library entrance",
    giveawayVersion: 1,
    signature: "Sam",
    options: [],
    images: [img1, img2],
    location: { latitude: 43.65, longitude: -79.38 },
    retentionAccepted: true,
  });

  for (const [path, qrHref, hasSaveQr] of [
    [`/vote/${poll.id}`, `/api/polls/${poll.id}/qr.png`, true],
    [`/task/${task.id}`, `/api/tasks/${task.id}/qr.png`, true],
    [`/sale/${sale.id}`, `/api/sales/${sale.id}/qr.png`, false],
  ]) {
    await page.goto(`${origin}${path}?lang=en`, { waitUntil: "networkidle" });
    await page.waitForSelector("#print-poster-btn");

    // Pure QR image remains intact
    const qrSrc = await page.getAttribute(".qr-frame img", "src");
    assert.equal(qrSrc, qrHref);
    if (hasSaveQr) {
      const saveQrText = await page.textContent(`.share-card a[href^="${qrHref}"]`);
      assert.match(saveQrText, /Save QR image/);
    }

    // Stub window.print to verify it is invoked and inspect #poster-print-root
    await page.evaluate(() => {
      window.__printCalls = 0;
      window.print = () => {
        window.__printCalls += 1;
      };
    });

    await page.click("#print-poster-btn");
    await page.waitForFunction(() => window.__printCalls === 1);

    const dims = await page.evaluate(() => {
      const img = document.querySelector("#poster-print-root img");
      return img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
    });
    assert.public.deepEqual(dims, { w: 2480, h: 3508 });

    // Save A4 poster download produces a real 2480x3508 PNG
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.click("#save-poster-btn"),
    ]);
    assert.match(download.suggestedFilename(), /^ScaleTag-poster-.*\.png$/);
    const downloadedPath = await download.path();
    const meta = await sharp(await readFile(downloadedPath)).metadata();
    assert.public.equal(meta.format, "png");
    assert.public.equal(meta.width, 2480);
    assert.public.equal(meta.height, 3508);
  }

  // Switch to Chinese via the UI language selector and verify Chinese poster UI + generation
  await page.selectOption("#language-select", "zh");
  await page.waitForSelector("#print-poster-btn");
  assert.public.match(await page.textContent("#print-poster-btn"), /打印 A4 海报/);
  assert.public.match(await page.textContent("#save-poster-btn"), /保存 A4 海报/);

  await page.evaluate(() => {
    window.__printCalls = 0;
    window.print = () => {
      window.__printCalls += 1;
    };
  });
  await page.click("#print-poster-btn");
  await page.waitForFunction(() => window.__printCalls === 1);

  const zhDims = await page.evaluate(() => {
    const img = document.querySelector("#poster-print-root img");
    return img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
  });
  assert.public.deepEqual(zhDims, { w: 2480, h: 3508 });

  assert.public.deepEqual(errors, []);
});

test("poll result cards download public totals and never offer withheld counts", async (t) => {
  const { store, origin, page, errors, advance } = await fixture(t);
  const options = ["Morning", "Evening", ...Array.from({ length: 10 }, (_, i) =>
    `${i + 1} ${"社区花园使用时间".repeat(13)}`)];
  const input = {
    type: "poll",
    title: "When should the community garden open?",
    options,
    signature: "Maple Block",
    images: [],
    location: { latitude: 43.65, longitude: -79.38 },
  };
  const live = await store.create(input);
  const withheld = await store.create({ ...input, resultsVisibility: "after_close" });
  for (const poll of [live, withheld]) {
    await store.vote(poll.id, "first-browser", 1);
    await store.vote(poll.id, "second-browser", 2);
    await store.vote(poll.id, "third-browser", 2);
  }
  await page.addInitScript(() => {
    window.resultCardText = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.resultCardText.push(text);
      return fillText.call(this, text, ...args);
    };
  });

  const downloadButton = page.getByRole("button", { name: "Download result card" });
  const copyButton = page.getByRole("button", { name: "Copy results as text", exact: true });
  await page.goto(`${origin}/vote/${live.id}?lang=en`);
  await downloadButton.waitFor({ timeout: 3500 });
  const [liveDownload] = await Promise.all([page.waitForEvent("download"), downloadButton.click()]);
  assert.equal(liveDownload.suggestedFilename(), `ScaleTag-results-${live.id}.png`);
  const liveMeta = await sharp(await readFile(await liveDownload.path())).metadata();
  assert.public.equal(liveMeta.format, "png");
  assert.ok(liveMeta.height > liveMeta.width);
  const drawn = await page.evaluate(() => window.resultCardText);
  assert.ok(drawn.join(" ").includes(input.title), "The full question is present after wrapping");
  for (const value of ["Morning", "Evening", "33.3%", "66.7%", "Total votes", "3", "Voting closes", "Snapshot time"]) {
    assert.ok(drawn.includes(value), `Expected the card to draw ${value}`);
  }
  assert.ok(drawn.join("").includes(options.at(-1)), "The last long option is complete");

  await page.goto(`${origin}/vote/${withheld.id}`);
  await page.getByText("Results will appear when voting closes.").first().waitFor();
  assert.public.equal(await downloadButton.count(), 0);
  assert.public.equal(await copyButton.count(), 0);
  await page.locator("#download-result-card").evaluate((button) => button.click());
  await page.locator("#toast", { hasText: "Could not download the result card" }).waitFor();
  assert.public.deepEqual(await page.evaluate(() => window.resultCardText), []);

  advance(7 * DAY + 1);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await downloadButton.waitFor();
  await copyButton.waitFor();
  const [finalDownload] = await Promise.all([page.waitForEvent("download"), downloadButton.click()]);
  assert.equal(finalDownload.suggestedFilename(), `ScaleTag-results-${withheld.id}.png`);
  assert.public.equal((await sharp(await readFile(await finalDownload.path())).metadata()).format, "png");
  assert.ok((await page.evaluate(() => window.resultCardText)).includes("Final results"));

  const multiple = await store.create({ ...input, selectionMode: "multiple", options: ["Morning", "Evening"] });
  await store.vote(multiple.id, "multi-browser", [1, 2]);
  await page.goto(`${origin}/vote/${multiple.id}?lang=en`);
  const [multipleDownload] = await Promise.all([page.waitForEvent("download"), downloadButton.click()]);
  assert.equal(multipleDownload.suggestedFilename(), `ScaleTag-results-${multiple.id}.png`);
  const multipleText = await page.evaluate(() => window.resultCardText);
  assert.ok(multipleText.includes("Ballots submitted"));
  assert.ok(multipleText.includes("Share of ballots"));
  assert.public.equal(multipleText.filter(value => value === "100%").length, 2);
  assert.public.deepEqual(errors, []);
});

test("copy fresh aggregate poll results as text with a permission fallback", async (t) => {
  const { store, origin, page, errors } = await fixture(t);
  const poll = await store.create({ title: "Watering schedule", options: ["Morning", "Evening"], visibility: "unlisted" });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const url = `${origin}/vote/${poll.id}`;
  await page.goto(`${url}?lang=en#results`);
  const copy = page.getByRole("button", { name: "Copy results as text", exact: true });
  await copy.waitFor({ timeout: 5000 });
  await store.vote(poll.id, "next-browser", 2);
  await copy.click();
  await page.getByText("Results copied.", { exact: true }).waitFor();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /^Watering schedule\nLive results\nTotal votes: 1\n/u);
  assert.match(text, /Morning: 0 votes \(0%\)\nEvening: 1 vote \(100%\)\n/u);
  assert.ok(text.endsWith(url));
  assert.ok(!text.includes(poll.manageKey) && !text.includes("?lang=") && !text.includes("#results"));

  await page.evaluate(() => { navigator.clipboard.write = async () => { throw new DOMException("Denied", "NotAllowedError"); }; });
  await copy.click();
  const fallback = page.getByRole("textbox", { name: "Results text", exact: true });
  await fallback.waitFor();
  assert.equal(await fallback.inputValue(), text);
  assert.ok(await fallback.evaluate(input => document.activeElement === input && input.selectionStart === 0 &&
    input.selectionEnd === input.value.length));
  await store.setPollState(poll.id, poll.manageKey, "withdrawn");
  await copy.click();
  await page.getByText("Could not copy results. Please try again.", { exact: true }).waitFor();
  assert.public.equal(await fallback.isVisible(), false);
  assert.public.deepEqual(errors, []);
});

test("availability exports label both answer counts and all submitted ballots", async (t) => {
  const { store, origin, page, errors } = await fixture(t);
  const poll = await store.create({
    title: "When can you help?", options: ["Morning", "Evening"], visibility: "unlisted",
    selectionMode: "multiple", allowIfNeeded: true, resultsVisibility: "after_close",
  });
  await store.vote(poll.id, "first-browser", { optionIds: [1], ifNeededOptionIds: [2] });
  await store.vote(poll.id, "second-browser", { optionIds: [], ifNeededOptionIds: [1, 2] });
  await store.vote(poll.id, "third-browser", { optionIds: [], ifNeededOptionIds: [] });
  await page.addInitScript(() => {
    window.resultCardText = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.resultCardText.push(text);
      return fillText.call(this, text, ...args);
    };
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const copy = page.getByRole("button", { name: "Copy results as text", exact: true });
  const download = page.getByRole("button", { name: "Download result card", exact: true });
  const url = `${origin}/vote/${poll.id}`;
  await page.goto(`${url}?lang=en`);
  await page.getByText("Results will appear when voting closes.").first().waitFor();
  assert.public.equal(await copy.count(), 0);
  assert.public.equal(await download.count(), 0);
  await store.setPollState(poll.id, poll.manageKey, "closed");
  await page.reload();

  await copy.click();
  await page.getByText("Results copied.", { exact: true }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /Ballots submitted: 3/u);
  assert.match(copied, /Morning: 1 available · 1 if needed/u);
  assert.match(copied, /Evening: 0 available · 2 if needed/u);
  assert.ok(copied.endsWith(url));
  assert.ok(!copied.includes(poll.manageKey));

  const [card] = await Promise.all([page.waitForEvent("download"), download.click()]);
  assert.equal(card.suggestedFilename(), `ScaleTag-results-${poll.id}.png`);
  assert.public.equal((await sharp(await readFile(await card.path())).metadata()).format, "png");
  const drawn = await page.evaluate(() => window.resultCardText);
  for (const value of ["Ballots submitted", "3", "1 available · 1 if needed", "0 available · 2 if needed"]) {
    assert.ok(drawn.includes(value), `Expected the card to draw ${value}`);
  }
  assert.public.deepEqual(errors, []);
});

test("a withdrawn poll cannot copy a delayed result after the page becomes unavailable", async (t) => {
  const { store, origin, page, errors } = await fixture(t);
  const poll = await store.create({ title: "Old snapshot", options: ["Morning", "Evening"], visibility: "unlisted" });
  const apiUrl = `${origin}/api/polls/${poll.id}`;
  await page.goto(`${origin}/vote/${poll.id}`);
  const copy = page.getByRole("button", { name: "Copy results as text", exact: true });
  await copy.waitFor();
  await page.evaluate(() => {
    navigator.clipboard.write = async ([item]) => {
      window.testClipboardStarted = true;
      try { window.testClipboard = await (await item.getType("text/plain")).text(); }
      finally { window.testClipboardSettled = true; }
    };
  });
  let entered, release;
  const captured = new Promise(resolve => { entered = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  let interceptFirst = true;
  await page.route(apiUrl, async route => {
    if (route.request().method() !== "GET" || !interceptFirst) return route.continue();
    interceptFirst = false;
    const response = await route.fetch();
    entered();
    await delayed;
    await route.fulfill({ response });
  });
  try {
    await copy.click();
    await captured;
    assert.public.equal(await page.evaluate(() => window.testClipboardStarted), true);
    await store.setPollState(poll.id, poll.manageKey, "withdrawn");
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await page.getByRole("heading", { name: "This page is unavailable.", exact: true }).waitFor();
  } finally { release(); }
  await page.waitForFunction(() => window.testClipboardSettled);
  assert.public.equal(await page.evaluate(() => window.testClipboard), undefined);
  assert.public.deepEqual(errors, []);
});

test("A4 poster renders scheduled option time slots for same-venue options", async (t) => {
  const { store, origin, page, errors } = await fixture(t);
  const baseTime = Math.floor(Date.now() / 60000) * 60000 + 3600000;
  const scheduled = await store.create({
    type: "poll",
    title: "Study session slot",
    options: [
      { label: "Library", startsAt: baseTime, endsAt: baseTime + 3600000 },
      { label: "Library", startsAt: baseTime + 7200000, endsAt: baseTime + 10800000 },
    ],
    signature: "Study Group",
    visibility: "unlisted",
  });
  await page.addInitScript(() => {
    window.posterText = [];
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.posterText.push(text);
      return fillText.call(this, text, ...args);
    };
  });
  await page.goto(`${origin}/vote/${scheduled.id}?lang=en`);
  await page.waitForSelector("#save-poster-btn");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click("#save-poster-btn"),
  ]);
  assert.equal(download.suggestedFilename(), `ScaleTag-poster-${scheduled.id}.png`);
  const drawn = await page.evaluate(() => window.posterText);
  const slotLines = drawn.filter(text => /^Library · .+ – .+ \(UTC.*\)$/.test(text));
  assert.public.equal(slotLines.length, 2, `Expected 2 scheduled option lines, got: ${JSON.stringify(drawn)}`);
  assert.notEqual(slotLines[0], slotLines[1]);
  assert.public.deepEqual(errors, []);
});

test("posters, result cards, QR frames and print do not change with the theme", async (t) => {
  const { store, origin, page, errors } = await fixture(t);
  const { check, done } = themeChecks();
  const post = { signature: "Maple Block", images: [await makePhotoDataUrl(23, 70, 162)],
    location: { latitude: 43.65, longitude: -79.38 } };
  const poll = await store.create({ ...post, type: "poll", title: "When should the garden open?", options: ["Morning", "Evening"] });
  await store.vote(poll.id, "first-browser", 1);
  await store.vote(poll.id, "second-browser", 2);
  await store.vote(poll.id, "third-browser", 2);
  const task = await store.create({ ...post, type: "task", title: "Help carry chairs", description: "Two people, 20 minutes.",
    reward: "Coffee", authKey: "a".repeat(64), options: [], images: [] });
  const sale = await store.create({ ...post, type: "sale", title: "Wooden bookshelf", description: "Ready for pickup.",
    pickupLocation: "North library entrance", giveawayVersion: 1, options: [] });
  await page.addInitScript(themeProbe);
  const save = async selector => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
    return sharp(await readFile(await download.path())).raw().toBuffer({ resolveWithObject: true });
  };
  const files = {}, frames = {};
  for (const theme of ["light", "dark"]) {
    await page.goto(`${origin}/?lang=en`);
    if (theme === "dark") await page.click("#theme-toggle");
    check(`${theme} home QR background`, "rgb(255, 255, 255)",
      await page.locator(".home-install-qr").evaluate(frame => getComputedStyle(frame).backgroundColor));
    for (const [name, path] of [["poll", `/vote/${poll.id}`], ["task", `/task/${task.id}`], ["sale", `/sale/${sale.id}`]]) {
      await page.goto(`${origin}${path}?lang=en`, { waitUntil: "networkidle" });
      await page.waitForSelector("#save-poster-btn");
      check(`${theme} ${name} page theme`, theme, await page.evaluate(() => document.documentElement.dataset.theme));
      files[`${name} poster ${theme}`] = await save("#save-poster-btn");
      if (name === "poll") files[`result card ${theme}`] = await save("#download-result-card");
      frames[`${name} ${theme}`] = await page.locator(".qr-frame").evaluate(frame => {
        const { backgroundColor, borderTopColor } = getComputedStyle(frame);
        return { backgroundColor, borderTopColor };
      });
    }
  }
  for (const name of ["poll poster", "task poster", "sale poster", "result card"]) {
    const [light, dark] = [files[`${name} light`], files[`${name} dark`]];
    const size = ({ info }) => `${info.width}x${info.height}`;
    check(`${name} size, light and dark`, size(light), size(dark));
    let changed = 0;
    for (let i = 0; i < light.data.length; i++) if (light.data[i] !== dark.data[i]) changed++;
    check(`${name} color values that differ`, 0, changed);
  }
  for (const name of ["poll", "task", "sale"]) {
    check(`${name} QR frame, light`, { backgroundColor: "rgb(255, 255, 255)", borderTopColor: "rgb(217, 227, 244)" }, frames[`${name} light`]);
    check(`${name} QR frame, dark`, frames[`${name} light`], frames[`${name} dark`]);
  }

  // Still on the dark giveaway page.
  await page.evaluate(() => { window.printed = 0; window.print = () => { window.printed++; }; });
  await page.click("#print-poster-btn");
  await page.waitForFunction(() => window.printed === 1);
  await page.emulateMedia({ media: "print" });
  check("print in the dark theme", { theme: "dark", page: "rgb(255, 255, 255)", poster: true }, await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    page: themeProbe.background(document.body),
    poster: document.querySelector("#poster-print-root img").checkVisibility(),
  })));
  check("page errors", [], errors);
  done();
});
