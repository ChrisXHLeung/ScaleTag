import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PROMPT, MODEL, requestGuidance } from "./standard-assistant.mjs";
import { createRecorder, sanitizeEvidence } from "./standard-evidence.mjs";

const passing = { "poll-availability": "pass", "task-link-only": "pass" };
const mixed = { "poll-availability": "fail", "task-link-only": "not_run" };
const response = { ok: true, json: async () => ({
  status: "completed", output: [{ content: [{ type: "output_text", text: "Check timing.\n::warning::not a command" }] }],
}) };

test("assistant sends only allowlisted synthetic IDs and predefined case outcome labels", async () => {
  for (const evidence of [passing, mixed]) {
    let sent;
    const result = await requestGuidance("synthetic-test-key", evidence, async (url, options) => {
      sent = { url, options };
      return response;
    });
    assert.equal(sent.url, "https://api.openai.com/v1/responses");
    assert.deepEqual(JSON.parse(sent.options.body), {
      model: MODEL, input: `${PROMPT}\n${JSON.stringify(sanitizeEvidence(evidence))}`,
      max_output_tokens: 400, reasoning: { effort: "low" }, store: false,
    });
    assert.equal(MODEL, "gpt-6.1-terra");
    assert.equal(result, "Check timing. ::warning::not a command");
  }
});

test("recorder captures actual case assertion flow results and preserves errors", async () => {
  const recorder = createRecorder();
  assert.deepEqual(recorder.snapshot(), { "poll-availability": "not_run", "task-link-only": "not_run" });
  await recorder.runCase("poll-availability", async () => {});
  await assert.rejects(recorder.runCase("task-link-only", async () => { throw new Error("test failure"); }), /test failure/);
  assert.deepEqual(recorder.snapshot(), { "poll-availability": "pass", "task-link-only": "fail" });
  await assert.rejects(recorder.runCase("unknown", async () => assert.fail()), /allowlisted/);
});

test("malformed evidence never reaches the API", async () => {
  for (const evidence of [
    null, {}, { ...passing, extra: "private data" },
    { ...passing, "task-link-only": "private data" },
    { "poll-availability": "pass", "unknown": "pass" },
  ]) {
    await assert.rejects(requestGuidance("key", evidence, () => assert.fail("must not call API")), /Invalid standardized case evidence/);
  }
});

test("assistant handles missing key, API errors, network errors and invalid responses without leaking details", async () => {
  await assert.rejects(requestGuidance("", passing, () => assert.fail()), /unavailable/);
  for (const status of [401, 403, 404, 429, 500]) {
    await assert.rejects(requestGuidance("key", passing, async () => ({ ok: false, status })), new RegExp(`HTTP ${status}`));
  }
  await assert.rejects(requestGuidance("key", passing, async () => { throw new Error("sensitive"); }), /failed or timed out/);
  await assert.rejects(requestGuidance("key", passing, async () => ({ ok: true, json: async () => { throw new Error("sensitive"); } })), /invalid JSON/);
  await assert.rejects(requestGuidance("key", passing, async () => ({ ok: true, json: async () => ({ status: "incomplete" }) })), /incomplete or empty/);
  await assert.rejects(requestGuidance("key", passing, async () => ({ ok: true, json: async () => ({ status: "completed", output: {} }) })), /incomplete or empty/);
});

test("CI runs deterministic cases on PRs but exposes the AI secret only on trusted main runs", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /pull_request:\s*\n\s*branches: \[main\]/);
  const testStep = workflow.split("- name: Run standardized Playwright input-output cases")[1].split("- name: Request bounded AI test guidance")[0];
  assert.match(testStep, /id: standard_playwright/);
  assert.match(testStep, /run: npm run test:standard/);
  assert.ok(testStep.includes("STANDARD_EVIDENCE_PATH: ${{ runner.temp }}/standard-playwright-evidence.json"));
  const step = workflow.split("- name: Request bounded AI test guidance")[1].split("\n  container:")[0];
  for (const condition of [
    "!cancelled()", "steps.standard_playwright.outcome == 'success'", "steps.standard_playwright.outcome == 'failure'",
    "github.repository == 'ChrisXHLeung/ScaleTag'", "github.ref == 'refs/heads/main'",
    "github.event_name == 'push'", "github.event_name == 'workflow_dispatch'",
    "OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}",
    "STANDARD_EVIDENCE_PATH: ${{ runner.temp }}/standard-playwright-evidence.json",
  ]) assert.ok(step.includes(condition), condition);
  assert.equal((workflow.match(/secrets\.OPENAI_API_KEY/g) ?? []).length, 1);
  assert.doesNotMatch(step, /pull_request_target|pull_request'/);
});
