import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { createApp } from "../src/app.js";
import { PollStore } from "../src/store.js";
import { CASE_IDS, createRecorder } from "./standard-evidence.mjs";

const cases = JSON.parse(await readFile(new URL("./fixtures/standard-cases.json", import.meta.url), "utf8"));
const ids = [...cases.polls, ...cases.tasks].map(scenario => scenario.id);
assert.deepEqual([...ids].sort(), [...CASE_IDS].sort(), "Fixture IDs must match the reviewed evidence allowlist");
const recorder = createRecorder();
after(async () => {
  if (process.env.STANDARD_EVIDENCE_PATH) {
    await writeFile(process.env.STANDARD_EVIDENCE_PATH, JSON.stringify(recorder.snapshot()), { mode: 0o600 });
  }
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "scaletag-standard-"));
  let browser, server;
  t.after(async () => {
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
  });
  const store = new PollStore(directory);
  await store.init();
  let app;
  server = createServer((req, res) => app(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  app = createApp(store, { origin });
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  async function newPage() {
    const context = await browser.newContext({ locale: "en-US" });
    // No fixture data, paths, or browser traffic leaves this disposable local app.
    await context.route("**/*", route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    return context.newPage();
  }
  const page = await newPage();
  page.setDefaultTimeout(7000);
  return { origin, newPage, page };
}

for (const scenario of cases.polls) {
  test(`initial standardized case: ${scenario.id}`, async t => recorder.runCase(scenario.id, async () => {
    const { origin, newPage, page: owner } = await fixture(t);
    const { input, expected } = scenario;
    await owner.goto(`${origin}/create?lang=en`);
    await owner.locator("#title").fill(input.title);
    await owner.locator("#signature").fill(input.signature);
    for (const [index, option] of input.options.entries()) {
      await owner.getByLabel(`Option ${index + 1}`, { exact: true }).fill(option);
    }
    await owner.locator("#selection-mode").selectOption(input.selectionMode);
    await owner.locator("#results-visibility").selectOption(input.resultsVisibility);
    await owner.locator("#post-visibility").selectOption(input.visibility);
    await owner.locator("#retention").check();
    const publishing = owner.waitForResponse(response =>
      response.url() === `${origin}/api/polls` && response.request().method() === "POST");
    await owner.locator("#publish").click();
    const response = await publishing;
    assert.equal(response.status(), expected.publicationStatus);
    const poll = await response.json();
    const voter = await newPage();
    voter.setDefaultTimeout(7000);
    await voter.goto(`${origin}/vote/${poll.id}?lang=en`);
    for (const [index, option] of input.options.entries()) {
      await voter.getByLabel(option, { exact: true }).selectOption(input.vote[index]);
    }
    await voter.locator("#cast-vote").click();
    await voter.getByText(expected.confirmation, { exact: true }).waitFor();
    assert.equal(await voter.locator("#results .result-row").count(), expected.visibleResultRows);
  }));
}

for (const scenario of cases.tasks) {
  test(`initial standardized case: ${scenario.id}`, async t => recorder.runCase(scenario.id, async () => {
    const { origin, newPage, page: owner } = await fixture(t);
    const { input, expected } = scenario;
    await owner.goto(`${origin}/create/task?lang=en`);
    await owner.locator("#task-title").fill(input.title);
    await owner.locator("#task-description").fill(input.description);
    await owner.locator("#task-reward").fill(input.reward);
    await owner.locator("#post-visibility").selectOption(input.visibility);
    await owner.locator("#task-retention").check();
    await owner.locator("#publish-task").click();
    await owner.getByRole("heading", { name: expected.managementHeading, exact: true }).waitFor();
    const publicPath = new URL(owner.url()).pathname.replace(/\/manage$/, "");
    const visitor = await newPage();
    visitor.setDefaultTimeout(7000);
    await visitor.goto(`${origin}${publicPath}?lang=en`);
    await visitor.getByText(expected.visitorTitle, { exact: true }).first().waitFor();
    await visitor.getByText(expected.visitorDescription, { exact: true }).first().waitFor();
    await visitor.getByText(expected.visitorReward, { exact: true }).first().waitFor();
    assert.equal(await visitor.locator("#reply-form").isVisible(), expected.replyFormVisible);
  }));
}
