import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PROMPT, MODEL, diagnose } from "./standard-assistant.mjs";
import { failure, report, sanitizeEvidence } from "./standard-evidence.mjs";

const marker = "::warning::SYNTHETIC_PRIVATE_MARKER";
const response = text => ({ ok: true, json: async () => ({
  status: "completed", output: [{ content: [{ type: "output_text", text }] }],
}) });
const key = "synthetic-test-key";
const mixed = report("chromium");
failure(mixed.cases[0], "publication", new assert.AssertionError({ message: marker, actual: 201, expected: 202 }));
const reply = report("firefox");
failure(reply.cases[1], "reply-form", new assert.AssertionError({ message: marker, actual: true, expected: false }));
const startup = report("webkit", "executable-missing");

test("mocked classifications use only bounded failure projections and preserve the original gate", async () => {
  for (const [evidence, code] of [[mixed, "publication_expectation"], [reply, "reply_expectation"], [startup, "missing_binary"]]) {
    const before = structuredClone(evidence);
    let sent;
    const result = await diagnose(evidence, { key, fetchImpl: async (url, options) => {
      sent = { url, options };
      return response(JSON.stringify([code]));
    } });
    assert.equal(sent.url, "https://api.openai.com/v1/responses");
    assert.equal(sent.options.redirect, "error");
    const { browser, failures } = sanitizeEvidence(evidence);
    assert.deepEqual(JSON.parse(sent.options.body), {
      model: MODEL, input: `${PROMPT}\n${JSON.stringify({ browser, failures: failures.slice(0, 1) })}`,
      max_output_tokens: 800, reasoning: { effort: "low" }, store: false,
    });
    assert.equal(MODEL, "gpt-6.1-terra");
    assert.equal(result.diagnoses[0].code, code);
    assert.deepEqual(evidence, before);
    assert.ok(!JSON.stringify([sent, result, evidence]).includes(marker));
    assert.ok(!JSON.stringify([result, evidence, sent.options.body]).includes(key));
  }
});

test("clean, offline and malformed reports never reach the API", async () => {
  let calls = 0;
  const options = { key, fetchImpl: () => { calls++; } };
  assert.equal((await diagnose(report("webkit"), options)).mode, "clean");
  assert.equal((await diagnose(mixed, { ...options, disabled: true })).mode, "disabled");
  assert.equal((await diagnose(mixed, { ...options, key: "" })).mode, "missing-key");
  for (const evidence of [null, {}, { ...mixed, schemaVersion: 2 }, { ...mixed, browser: marker },
    { ...mixed, extra: marker }, { ...mixed, cases: [] }, { ...startup, startup: "ok" },
    ...[...Object.keys(mixed.cases[0]), "extra"].map(field => ({
      ...mixed, cases: [{ ...mixed.cases[0], [field]: marker }, ...mixed.cases.slice(1)],
    }))]) {
    assert.deepEqual(await diagnose(evidence, options), { mode: "invalid-report" });
  }
  assert.equal(calls, 0);
});

test("assistant handles missing key, API errors, network errors and invalid responses without leaking details", async () => {
  for (const [fetchImpl, mode] of [
    [() => { throw new DOMException(marker, "TimeoutError"); }, "timeout"],
    [() => { throw Error(marker); }, "service-error"],
    [() => ({ ok: false, status: 429 }), "service-error"],
    [() => response(marker), "service-error"],
    [() => response(JSON.stringify([marker])), "unsupported-response"],
    [() => response('["missing_binary"]'), "unsupported-response"],
    [() => ({ ok: true, json: () => ({ status: "incomplete" }) }), "incomplete"],
  ]) {
    const result = await diagnose(mixed, { key, fetchImpl });
    assert.equal(result.mode, mode);
    assert.ok(!JSON.stringify(result).includes(marker));
  }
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
