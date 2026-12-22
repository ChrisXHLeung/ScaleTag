import test from "node:test";
import assert from "./evidence.mjs";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPT, MODEL, diagnose } from "./standard-assistant.mjs";
import { failure, report, sanitizeEvidence } from "./standard-evidence.mjs";
import { groups, legacyReport, sanitizeLegacy } from "./legacy-evidence.mjs";
import { runIsolatedDiagnosis } from "../.github/scripts/run-isolated-diagnosis.mjs";
import { matrix } from "./standard-matrix.mjs";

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

test("standard catalog and documentation agree on exactly ten distinct IDs", async () => {
  const ids = [
    "poll-availability", "task-link-only", "poll-schedule-validation", "sale-quantity-boundary",
    "sale-invalid-photo", "task-wanted-drafts", "sale-pickup-draft", "poll-cancel-unavailable",
    "task-deadline-rejection", "sale-photo-removal",
  ];
  assert.deepEqual(matrix.map(row => row.id), ids);
  assert.public.equal(new Set(ids).size, 10);
  const documentation = await readFile(new URL("../docs/standard.md", import.meta.url), "utf8");
  const actions = await readFile(new URL("./standard-actions.mjs", import.meta.url), "utf8");
  for (const id of ids) {
    assert.ok(documentation.includes(`\`${id}\``));
    assert.ok(actions.includes(`"${id}"`));
  }
});

test("legacy manifest covers all existing registrations without skips or fixture text", async () => {
  assert.equal(Object.keys(groups).length, 9);
  assert.public.equal(Object.values(groups).reduce((a, b) => a + b), 126);
  for (const [group, expected] of Object.entries(groups)) {
    const source = await readFile(new URL(`./${group}.browser.mjs`, import.meta.url), "utf8");
    assert.equal(source.match(/^test\(/gm).length, expected);
    const passed = legacyReport(group, { passed: expected }, false, true);
    assert.public.deepEqual(sanitizeLegacy(passed).failures, []);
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
  assert.public.equal((await diagnose(standard, options)).mode, "clean");
  for (const bad of [{ extra: marker }, { group: marker }, { expected: 4 }, { passed: 1 }, { state: "pass" }])
    assert.public.equal((await diagnose({ ...fault, ...bad }, options)).mode, "invalid-report");
  assert.equal((await diagnose(fault, options)).diagnoses[0].code, "legacy_assertion");
  assert.public.equal(calls, 1);
  assert.public.equal(fault.state, "fail");
  assert.public.equal(sanitizeEvidence(standard).failures.length, 0);
});

test("trusted CLI emits exactly one parseable line for a legacy-only drill", async t => {
  const dir = await mkdtemp(join(tmpdir(), "legacy-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "reports.json");
  const evidence = JSON.stringify(legacyReport("reports", { passed: 2 }, true, true));
  await writeFile(path, evidence);
  const env = { ...process.env, STANDARD_EVIDENCE_PATH: path, STANDARD_AI: "off" };
  delete env.OPENAI_API_KEY;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./standard-assistant.mjs", import.meta.url))],
    { encoding: "utf8", env, cwd: dir, timeout: 10000 });
  assert.public.equal(result.status, 0);
  assert.public.equal(result.stderr, "");
  const prefix = "Standard diagnostic (advisory only): ";
  assert.ok(result.stdout.startsWith(prefix));
  assert.public.equal(result.stdout.trimEnd().split(/\r?\n/).length, 1);
  assert.public.deepEqual(JSON.parse(result.stdout.slice(prefix.length)), {
    mode: "disabled", browser: "chromium", affected: 1,
    sample: [{ id: "legacy-reports", expected: "verified", observed: "assertion", evidence: "wrapper" }],
  });
  assert.equal(await readFile(path, "utf8"), evidence);
  assert.ok(!(result.stdout + evidence).includes(marker));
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
  assert.public.equal(value.cases.length, 10);
  for (const row of value.cases) failure(row, "fixture", new Error(marker));
  const result = await diagnose(value, { key, fetchImpl: (_, options) => {
    assert.ok(!options.body.includes(marker));
    return response(JSON.stringify(Array(10).fill("unknown")));
  } });
  assert.public.equal(result.affected, 10);
  assert.public.equal(result.sample.length, 10);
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
    assert.public.equal(sent.options.redirect, "error");
    const { browser, failures } = sanitizeEvidence(evidence);
    assert.deepEqual(JSON.parse(sent.options.body), {
      model: MODEL, input: `${PROMPT}\n${JSON.stringify({ browser, failures: failures.slice(0, 1) })}`,
      max_output_tokens: 800, reasoning: { effort: "low" }, store: false,
    });
    assert.public.equal(MODEL, "gpt-6.1-terra");
    assert.equal(result.diagnoses[0].code, code);
    assert.deepEqual(evidence, before);
    assert.ok(!JSON.stringify([sent, result, evidence]).includes(marker));
    assert.ok(!JSON.stringify([result, evidence, sent.options.body]).includes(key));
  }
});

test("clean, offline and malformed reports never reach the API", async () => {
  let calls = 0;
  const options = { key, fetchImpl: () => { calls++; } };
  assert.public.equal((await diagnose(report("webkit"), options)).mode, "clean");
  assert.public.equal((await diagnose(mixed, { ...options, disabled: true })).mode, "disabled");
  assert.equal((await diagnose(mixed, { ...options, key: "" })).mode, "missing-key");
  for (const evidence of [null, {}, { ...mixed, schemaVersion: 2 }, { ...mixed, browser: marker },
    { ...mixed, extra: marker }, { ...mixed, cases: [] }, { ...startup, startup: "ok" },
    ...[...Object.keys(mixed.cases[0]), "extra"].map(field => ({
      ...mixed, cases: [{ ...mixed.cases[0], [field]: marker }, ...mixed.cases.slice(1)],
    }))]) {
    assert.public.deepEqual(await diagnose(evidence, options), { mode: "invalid-report" });
  }
  assert.public.equal(calls, 0);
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

test("CI runs deterministic cases in the pinned image and exposes the AI secret only on trusted main runs", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /^on:\s*\n  push:\s*\n\s*branches: \[main\]\s*\n  workflow_dispatch:/m);
  const [jobs] = workflow.split("\n  publish:");
  const between = (from, to) => jobs.split(`\n  ${from}:`)[1].split(`\n  ${to}:`)[0];
  const standard = between("standard-browser", "legacy-browser");
  const legacy = between("legacy-browser", "playwright-gate");
  assert.doesNotMatch(standard, /matrix:/);
  assert.match(standard, /STANDARD_BROWSER: chromium/);
  assert.match(standard, /image: \$\{\{ needs\.scope\.outputs\.image \}\}/);
  assert.match(standard, /npm run test:standard/);
  assert.match(legacy, /fail-fast: false/);
  assert.match(legacy, /image: \$\{\{ needs\.scope\.outputs\.image \}\}/);
  assert.match(legacy, /^ {10}node \.github\/scripts\/run-legacy-browser-group\.mjs$/m);
  for (const job of [standard, legacy]) assert.match(job, /if-no-files-found: ignore/);
  const gate = between("playwright-gate", "diagnose-p0");
  assert.match(gate, /needs: \[scope, standard-browser, legacy-browser\]/);
  assert.match(gate, /STANDARD_JOB_RESULT: \$\{\{ needs\.standard-browser\.result \}\}/);
  assert.match(gate, /LEGACY_JOB_RESULT: \$\{\{ needs\.legacy-browser\.result \}\}/);
  assert.match(workflow, /publish:\s*\n\s*needs: \[scope, ci-gate\]/);
  const step = between("diagnose-p0", "diagnose-p0-offline");
  for (const condition of [
    "!cancelled()", "needs.playwright-gate.result == 'failure'",
    "github.repository == 'ChrisXHLeung/ScaleTag'", "github.ref == 'refs/heads/main'",
    "github.event_name == 'push'", "github.event_name == 'workflow_dispatch'",
    "OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}",
    "ref: ${{ github.sha }}", "persist-credentials: false", "name: validated-browser-evidence",
  ]) assert.ok(step.includes(condition), condition);
  assert.equal((workflow.match(/secrets\.OPENAI_API_KEY/g) ?? []).length, 1);
  assert.doesNotMatch(step, /pull_request|npm (?:ci|install|run)/);
  assert.doesNotMatch(between("diagnose-p0-offline", "container"), /OPENAI_API_KEY|secrets\./);
  // With STANDARD_AI unset the key reaches no job; the offline job takes exactly the failures the trusted job leaves.
  const condition = job => job.match(/\n    if: >-\n((?: {6}.*\n)+)/)[1].replace(/\s+/g, " ").trim();
  const failed = "always() && !cancelled() && needs.playwright-gate.result == 'failure' && ";
  const trusted = "vars.STANDARD_AI == 'on' && github.repository == 'ChrisXHLeung/ScaleTag' && " +
    "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')";
  assert.public.equal(condition(step), failed + trusted);
  assert.public.equal(condition(between("diagnose-p0-offline", "container")), `${failed}!(${trusted})`);
});

test("offline diagnosis links every standard failure to sanitized evidence and a verification suggestion", async t => {
  const dir = await mkdtemp(join(tmpdir(), "standard-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const evidence = report("chromium");
  failure(evidence.cases[0], "publication", new Error(marker));
  failure(evidence.cases[1], "visitor", new Error(marker));
  await writeFile(join(dir, "standard-chromium.json"), JSON.stringify(evidence));
  const result = await runIsolatedDiagnosis({
    evidenceInDir: dir,
    diagnosisOutDir: join(dir, "out"),
    repoRoot: fileURLToPath(new URL("..", import.meta.url)),
    diagnosisMode: "offline",
  });
  assert.public.equal(result.report.aiInvoked, false);
  assert.public.equal(result.report.originalGatePreserved, "failed");
  for (const row of evidence.cases.slice(0, 2)) {
    assert.ok(result.summaryMd.includes(row.id));
    assert.ok(result.summaryMd.includes(row.evidence));
  }
  assert.match(result.summaryMd, /standard-chromium\.json/);
  assert.match(result.summaryMd, /Insufficient evidence/);
  assert.match(result.summaryMd, /Verification suggestion/);
  assert.ok(!result.summaryMd.includes(marker));
});
