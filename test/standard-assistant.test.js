import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPT, MODEL, diagnose } from "./standard-assistant.mjs";
import { failure, report, sanitizeEvidence } from "./standard-evidence.mjs";
import { compare } from "./standard-compare.mjs";
import { groups, legacyReport, sanitizeLegacy } from "./legacy-evidence.mjs";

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

test("legacy manifest covers all existing registrations without skips or fixture text", async () => {
  assert.equal(Object.keys(groups).length, 9);
  assert.equal(Object.values(groups).reduce((a, b) => a + b), 126);
  for (const [group, expected] of Object.entries(groups)) {
    const source = await readFile(new URL(`./${group}.browser.mjs`, import.meta.url), "utf8");
    assert.equal(source.match(/^test\(/gm).length, expected);
    const passed = legacyReport(group, { passed: expected }, false, true);
    assert.deepEqual(sanitizeLegacy(passed).failures, []);
    assert.equal(legacyReport(group).code, "incomplete");
    assert.equal(legacyReport(group, { passed: expected - 1, skipped: 1 }, false, true).code, "incomplete");
    assert.equal(legacyReport(group, { passed: expected - 1, failed: 1 }, true, true).code, "test-failed");
  }
});

test("legacy-only early assertion is separately diagnosed without changing a clean standard gate", async () => {
  const standard = report("chromium");
  const fault = legacyReport("locale", { passed: 3 }, true, true);
  let calls = 0;
  const options = { key, fetchImpl: (_, options) => {
    calls++;
    assert.ok(!options.body.includes(marker));
    assert.ok(options.body.includes("legacy-locale"));
    return response('["legacy_assertion"]');
  } };
  assert.equal((await diagnose(standard, options)).mode, "clean");
  for (const bad of [{ extra: marker }, { group: marker }, { expected: 4 }, { passed: 1 }, { state: "pass" }])
    assert.equal((await diagnose({ ...fault, ...bad }, options)).mode, "invalid-report");
  assert.equal((await diagnose(fault, options)).diagnoses[0].code, "legacy_assertion");
  assert.equal(calls, 1);
  assert.equal(fault.state, "fail");
  assert.equal(sanitizeEvidence(standard).failures.length, 0);
});

test("comparison requires all six reports, rejects disagreements and even identical failures", () => {
  const clean = ["chromium", "firefox", "webkit"].flatMap(browser => [report(browser), report(browser)]);
  assert.deepEqual(compare(clean), []);
  assert.ok(compare(clean.slice(1)).includes("chromium: expected two runs"));
  assert.ok(compare([mixed, ...clean.slice(1)]).includes("chromium: disagreement"));
  assert.ok(compare([...clean.slice(0, 4), startup, startup]).length > 0);
  assert.ok(compare([...clean, null]).includes("Invalid or missing report"));
});

test("startup CLI fails the gate, explains every omission and never prints untrusted details", async t => {
  const dir = await mkdtemp(join(tmpdir(), "standard-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "evidence.json");
  const env = { ...process.env, STANDARD_EVIDENCE_PATH: path, STANDARD_BROWSER: "webkit",
    STANDARD_FAULT: "startup", STANDARD_AI: "off" };
  delete env.OPENAI_API_KEY;
  function run(script, expectedExit) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))],
      { encoding: "utf8", env, timeout: 30000 });
    assert.equal(result.status, expectedExit);
    assert.ok(!(result.stderr + result.stdout).includes(marker));
    return result.stdout;
  }
  run("./standard.browser.mjs", 1);
  const artifact = await readFile(path, "utf8");
  assert.ok(!artifact.includes(marker));
  assert.deepEqual(JSON.parse(artifact), startup);
  assert.match(run("./standard-assistant.mjs", 0), /"mode":"disabled"/);
  assert.equal(await readFile(path, "utf8"), artifact);
  await writeFile(path, JSON.stringify({ ...startup, note: marker }));
  assert.match(run("./standard-assistant.mjs", 0), /"mode":"invalid-report"/);
});

test("unexpected service claims cannot replace unknowns or expose failed assertion details", async () => {
  const value = report("firefox");
  for (const row of value.cases.slice(0, 13)) failure(row, "fixture", new Error(marker));
  const result = await diagnose(value, { key, fetchImpl: (_, options) => {
    assert.ok(!options.body.includes(marker));
    return response(JSON.stringify(Array(12).fill("unknown")));
  } });
  assert.equal(result.affected, 13);
  assert.equal(result.sample.length, 12);
  assert.ok(result.diagnoses.every(d => d.code === "unknown"));
  assert.ok(!JSON.stringify([value, result]).includes(marker));
});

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
