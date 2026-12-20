import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { FAILURE_PROMPT, SUCCESS_PROMPT, MODEL, requestGuidance } from "./standard-assistant.mjs";

test("assistant sends only the fixed bounded prompt with the documented model and no tools", async () => {
  let sent;
  const result = await requestGuidance("synthetic-test-key", "failure", async (url, options) => {
    sent = { url, options };
    return { ok: true, json: async () => ({
      status: "completed", output: [{ content: [{ type: "output_text", text: "Check timing.\n::warning::not a command" }] }],
    }) };
  });
  assert.equal(sent.url, "https://api.openai.com/v1/responses");
  assert.deepEqual(JSON.parse(sent.options.body), {
    model: MODEL, input: FAILURE_PROMPT, max_output_tokens: 400,
    reasoning: { effort: "low" }, store: false,
  });
  assert.equal(MODEL, "gpt-6.1-terra");
  assert.equal(result, "Check timing. ::warning::not a command");
});

test("assistant handles missing key, API errors, network errors and invalid responses without leaking details", async () => {
  await assert.rejects(requestGuidance("", "failure", () => assert.fail()), /unavailable/);
  await assert.rejects(requestGuidance("key", "unexpected user data", () => assert.fail()), /Invalid standardized test outcome/);
  for (const status of [401, 403, 404, 429, 500]) {
    await assert.rejects(requestGuidance("key", "failure", async () => ({ ok: false, status })), new RegExp(`HTTP ${status}`));
  }
  await assert.rejects(requestGuidance("key", "failure", async () => { throw new Error("sensitive"); }), /failed or timed out/);
  await assert.rejects(requestGuidance("key", "failure", async () => ({ ok: true, json: async () => { throw new Error("sensitive"); } })), /invalid JSON/);
  await assert.rejects(requestGuidance("key", "failure", async () => ({ ok: true, json: async () => ({ status: "incomplete" }) })), /incomplete or empty/);
  await assert.rejects(requestGuidance("key", "failure", async () => ({ ok: true, json: async () => ({ status: "completed", output: {} }) })), /incomplete or empty/);
});

test("assistant uses a separate fixed prompt for successful test runs", async () => {
  await requestGuidance("key", "success", async (_url, options) => {
    assert.equal(JSON.parse(options.body).input, SUCCESS_PROMPT);
    return { ok: true, json: async () => ({
      status: "completed", output: [{ content: [{ type: "output_text", text: "Expand coverage." }] }],
    }) };
  });
});

test("CI runs deterministic cases on PRs but exposes the AI secret only on trusted main runs", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /pull_request:\s*\n\s*branches: \[main\]/);
  assert.match(workflow, /id: standard_playwright\s*\n\s*run: npm run test:standard/);
  const step = workflow.split("- name: Request bounded AI test guidance")[1].split("\n  container:")[0];
  for (const condition of [
    "!cancelled()", "steps.standard_playwright.outcome == 'success'", "steps.standard_playwright.outcome == 'failure'",
    "github.repository == 'ChrisXHLeung/ScaleTag'", "github.ref == 'refs/heads/main'",
    "github.event_name == 'push'", "github.event_name == 'workflow_dispatch'",
    "OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}",
    "STANDARD_OUTCOME: ${{ steps.standard_playwright.outcome }}",
  ]) assert.ok(step.includes(condition), condition);
  assert.equal((workflow.match(/secrets\.OPENAI_API_KEY/g) ?? []).length, 1);
  assert.doesNotMatch(step, /pull_request_target|pull_request'/);
});
