#!/usr/bin/env node
// Pure Node 24 zero-dependency Playwright CI gate, allowlist validator,
// canary leak scanner, and GitHub Step Summary generator.
// Aligned with PR #3 contracts (standard v1 report & 6ea2e855 legacy v1 report).

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STANDARD_BROWSERS = Object.freeze(["chromium"]);

export const LEGACY_GROUPS = Object.freeze([
  Object.freeze({ id: "locale", script: "test/locale.browser.mjs", command: "npm run test:locale", expectedCases: 3 }),
  Object.freeze({ id: "reports", script: "test/reports.browser.mjs", command: "node --test test/reports.browser.mjs", expectedCases: 2 }),
  Object.freeze({ id: "tasks", script: "test/tasks.browser.mjs", command: "npm run test:tasks", expectedCases: 16 }),
  Object.freeze({ id: "secrex", script: "test/secrex.browser.mjs", command: "npm run test:secrex", expectedCases: 6 }),
  Object.freeze({ id: "sales", script: "test/sales.browser.mjs", command: "npm run test:sales", expectedCases: 12 }),
  Object.freeze({ id: "pwa", script: "test/pwa.browser.mjs", command: "npm run test:pwa", expectedCases: 50 }),
  Object.freeze({ id: "map", script: "test/map.browser.mjs", command: "npm run test:map", expectedCases: 29 }),
  Object.freeze({ id: "poster", script: "test/poster.browser.mjs", command: "node --test test/poster.browser.mjs", expectedCases: 6 }),
  Object.freeze({ id: "task-contact-privacy", script: "test/task-contact-privacy.browser.mjs", command: "node --test test/task-contact-privacy.browser.mjs", expectedCases: 2 }),
]);

export const LEGACY_GROUP_MAP = new Map(LEGACY_GROUPS.map((g) => [g.id, g]));
export const LEGACY_BASELINE_TOTAL = LEGACY_GROUPS.reduce((sum, g) => sum + g.expectedCases, 0); // 126
export const MAX_EVIDENCE_BYTES = 1024 * 1024; // 1 MiB

const SAFE_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const VALID_STATES = new Set(["pass", "fail", "not_run"]);
const VALID_STARTUPS = new Set(["ok", "failed"]);

// Exact frozen 6ea2e855 legacy (state, stage, code) tuples.
export const LEGACY_VALID_TUPLES = Object.freeze(
  new Set([
    "pass/complete/verified",
    "fail/wrapper/assertion",
    "fail/suite/test-failed",
    "fail/runner/incomplete",
  ]),
);

const DEFAULT_CANARY_LITERALS = Object.freeze([
  "::warning::SYNTHETIC_PRIVATE_MARKER",
  "SYNTHETIC_PRIVATE_MARKER",
  "CANARY_SYNTHETIC_SECRET",
]);

const SECRET_AND_UNTRUSTED_PATTERNS = Object.freeze([
  { name: "openai_key", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
  { name: "hex_secret_64", re: /\b[0-9a-fA-F]{64}\b/ },
  { name: "workflow_command", re: /::(?:warning|error|notice|add-mask|debug|group|endgroup|stop-commands)::/i },
  { name: "control_char", re: /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ },
]);

const EVIDENCE_ONLY_PATTERNS = Object.freeze([
  { name: "raw_url", re: /https?:\/\//i },
  { name: "runner_path", re: /(?:\/home\/runner\/|\/Users\/|[A-Za-z]:\\Users\\)/ },
]);

export function parseExtraCanaries(raw = "") {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
}

/**
 * Scans text for synthetic canary markers, credential patterns, workflow commands,
 * and (for evidence JSON) raw URLs/paths. Never returns matched secret material.
 */
export function scanForSensitiveLeaks(text, { isEvidence = true, extraCanaries = [] } = {}) {
  const findings = [];
  const input = String(text ?? "");
  const canaries = [...DEFAULT_CANARY_LITERALS, ...extraCanaries];
  for (const literal of canaries) {
    if (literal && input.includes(literal)) {
      findings.push("synthetic_canary");
      break;
    }
  }
  for (const { name, re } of SECRET_AND_UNTRUSTED_PATTERNS) {
    if (re.test(input)) findings.push(name);
  }
  if (isEvidence) {
    for (const { name, re } of EVIDENCE_ONLY_PATTERNS) {
      if (re.test(input)) findings.push(name);
    }
  }
  return [...new Set(findings)];
}

export function isSafeRegularFile(filePath, maxBytes = MAX_EVIDENCE_BYTES) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: "not_regular_file" };
    if (st.size <= 0 || st.size > maxBytes) return { ok: false, reason: "file_size_out_of_bounds" };
    return { ok: true, size: st.size };
  } catch {
    return { ok: false, reason: "missing_file" };
  }
}

function hasExactKeys(obj, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const actual = Object.keys(obj);
  return actual.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

function isSafeToken(value) {
  return typeof value === "string" && SAFE_TOKEN_RE.test(value);
}

/**
 * Dynamically loads expected standard case IDs from the checked-out repository
 * (prefers test/standard-matrix.mjs so 344 / 466 / future expansions are matched
 * dynamically; falls back to test/fixtures/standard-cases.json on main baseline).
 */
export async function loadExpectedStandardCatalog(repoRoot = process.cwd()) {
  const matrixPath = join(repoRoot, "test", "standard-matrix.mjs");
  if (existsSync(matrixPath)) {
    const mod = await import(pathToFileURL(matrixPath).href);
    if (Array.isArray(mod.matrix) && mod.matrix.length > 0) {
      const ids = mod.matrix.map((row) => row.id);
      return { source: "test/standard-matrix.mjs", ids, minBaseline: ids.length };
    }
  }
  const fixturePath = join(repoRoot, "test", "fixtures", "standard-cases.json");
  if (existsSync(fixturePath)) {
    const data = JSON.parse(readFileSync(fixturePath, "utf8"));
    const ids = [
      ...(Array.isArray(data.polls) ? data.polls : []),
      ...(Array.isArray(data.tasks) ? data.tasks : []),
    ].map((c) => c.id);
    if (ids.length > 0) {
      return { source: "test/fixtures/standard-cases.json", ids, minBaseline: ids.length };
    }
  }
  return { source: "none", ids: [], minBaseline: 2 };
}

/**
 * Loads legacy manifest preferring test/legacy-manifest.json (6ea2e855 contract)
 * and cross-checking against the verified 9-group 126-case baseline.
 */
export function loadExpectedLegacyCatalog(repoRoot = process.cwd()) {
  const manifestPath = join(repoRoot, "test", "legacy-manifest.json");
  if (existsSync(manifestPath)) {
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      raw &&
      raw.schemaVersion === 1 &&
      raw.browser === "chromium" &&
      raw.groups &&
      typeof raw.groups === "object" &&
      !Array.isArray(raw.groups)
    ) {
      const groups = LEGACY_GROUPS.map((base) => {
        const manifestCount = raw.groups[base.id];
        if (!Number.isInteger(manifestCount) || manifestCount < base.expectedCases) {
          throw new Error(`Legacy manifest count below baseline for group ${base.id}`);
        }
        return Object.freeze({ ...base, expectedCases: manifestCount });
      });
      const extraKeys = Object.keys(raw.groups).filter((k) => !LEGACY_GROUP_MAP.has(k));
      if (extraKeys.length > 0) {
        throw new Error(`Unexpected non-allowlisted group in test/legacy-manifest.json: ${extraKeys.join(",")}`);
      }
      return {
        source: "test/legacy-manifest.json",
        groups,
        totalBaseline: groups.reduce((sum, g) => sum + g.expectedCases, 0),
      };
    }
    throw new Error("Invalid test/legacy-manifest.json structure");
  }
  return {
    source: "builtin-baseline",
    groups: LEGACY_GROUPS,
    totalBaseline: LEGACY_BASELINE_TOTAL,
  };
}

export function validateStandardEvidence(rawText, expectedBrowser, expectedIds = [], extraCanaries = []) {
  const leaks = scanForSensitiveLeaks(rawText, { isEvidence: true, extraCanaries });
  if (leaks.length > 0) {
    return { ok: false, reason: `leak_detected:${leaks.join("+")}` };
  }
  let doc;
  try {
    doc = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!hasExactKeys(doc, ["schemaVersion", "browser", "startup", "cases"])) {
    return { ok: false, reason: "invalid_top_level_shape" };
  }
  if (doc.schemaVersion !== 1 || doc.browser !== expectedBrowser || !VALID_STARTUPS.has(doc.startup)) {
    return { ok: false, reason: "invalid_header_values" };
  }
  if (!Array.isArray(doc.cases) || doc.cases.length === 0) {
    return { ok: false, reason: "empty_cases" };
  }
  if (expectedIds.length > 0 && doc.cases.length !== expectedIds.length) {
    return { ok: false, reason: "catalog_count_mismatch" };
  }

  const seen = new Set();
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let notRunEvidence = "";
  const sanitizedCases = [];

  for (let i = 0; i < doc.cases.length; i++) {
    const row = doc.cases[i];
    if (!hasExactKeys(row, ["id", "expected", "observed", "state", "retry", "evidence"])) {
      return { ok: false, reason: "invalid_case_shape" };
    }
    if (
      !isSafeToken(row.id) ||
      !isSafeToken(row.expected) ||
      !isSafeToken(row.observed) ||
      !VALID_STATES.has(row.state) ||
      row.retry !== 0 ||
      !isSafeToken(row.evidence)
    ) {
      return { ok: false, reason: "invalid_case_values" };
    }
    if (expectedIds.length > 0 && row.id !== expectedIds[i]) {
      return { ok: false, reason: "catalog_order_or_id_mismatch" };
    }
    if (seen.has(row.id)) {
      return { ok: false, reason: "duplicate_case_id" };
    }
    seen.add(row.id);

    if (doc.startup === "failed") {
      if (row.state !== "not_run" || row.observed !== "unavailable") {
        return { ok: false, reason: "startup_failed_must_mark_all_not_run" };
      }
      notRun++;
      if (!notRunEvidence) notRunEvidence = row.evidence;
    } else if (row.state === "pass") {
      passed++;
    } else if (row.state === "fail") {
      failed++;
    } else {
      notRun++;
      if (!notRunEvidence) notRunEvidence = row.evidence;
    }

    sanitizedCases.push({
      id: row.id,
      expected: row.expected,
      observed: row.observed,
      state: row.state,
      retry: 0,
      evidence: row.evidence,
    });
  }

  const planned = sanitizedCases.length;
  // Critical rule: not_run is NEVER counted in executed or pass coverage.
  const executed = passed + failed;
  if (doc.startup === "failed" && executed !== 0) {
    return { ok: false, reason: "startup_failed_nonzero_executed" };
  }

  const allPassed = doc.startup === "ok" && failed === 0 && notRun === 0 && passed === planned;
  return {
    ok: true,
    sanitized: {
      schemaVersion: 1,
      browser: doc.browser,
      startup: doc.startup,
      cases: sanitizedCases,
    },
    stats: {
      browser: doc.browser,
      startup: doc.startup,
      planned,
      executed,
      passed,
      failed,
      not_run: notRun,
      gatePassed: allPassed,
      notRunReason: notRun > 0 ? (notRunEvidence || (doc.startup === "failed" ? "startup_failed" : "not_run")) : "-",
    },
  };
}

/**
 * Validates the exact frozen 6ea2e855 legacy group v1 JSON contract:
 * {schemaVersion:1, kind:"legacy", browser:"chromium", group, expected,
 *  passed, failed, skipped, cancelled, todo, state, stage, code}
 */
export function validateLegacyEvidence(rawText, expectedGroupObj, extraCanaries = []) {
  const leaks = scanForSensitiveLeaks(rawText, { isEvidence: true, extraCanaries });
  if (leaks.length > 0) {
    return { ok: false, reason: `leak_detected:${leaks.join("+")}` };
  }
  let doc;
  try {
    doc = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  const exactKeys = [
    "schemaVersion",
    "kind",
    "browser",
    "group",
    "expected",
    "passed",
    "failed",
    "skipped",
    "cancelled",
    "todo",
    "state",
    "stage",
    "code",
  ];
  if (!hasExactKeys(doc, exactKeys)) {
    return { ok: false, reason: "invalid_legacy_shape" };
  }
  if (
    doc.schemaVersion !== 1 ||
    doc.kind !== "legacy" ||
    doc.browser !== "chromium" ||
    doc.group !== expectedGroupObj.id
  ) {
    return { ok: false, reason: "invalid_legacy_header" };
  }

  const { expected, passed, failed, skipped, cancelled, todo, state, stage, code } = doc;
  const intsValid = [expected, passed, failed, skipped, cancelled, todo].every(
    (n) => Number.isInteger(n) && n >= 0,
  );
  if (!intsValid || expected !== expectedGroupObj.expectedCases) {
    return { ok: false, reason: "invalid_legacy_counts_or_expected" };
  }

  const tuple = `${state}/${stage}/${code}`;
  if (!LEGACY_VALID_TUPLES.has(tuple)) {
    return { ok: false, reason: "invalid_legacy_state_stage_code" };
  }

  const executed = passed + failed;
  const nonExecuted = skipped + cancelled + todo;
  if (executed > expected) {
    return { ok: false, reason: "legacy_executed_exceeds_expected" };
  }
  const notRun = Math.max(nonExecuted, expected - executed);

  if (tuple === "pass/complete/verified") {
    if (passed !== expected || failed !== 0 || nonExecuted !== 0) {
      return { ok: false, reason: "legacy_pass_count_mismatch" };
    }
  } else if (tuple === "fail/suite/test-failed") {
    if (failed === 0 && executed === expected && nonExecuted === 0) {
      return { ok: false, reason: "legacy_suite_fail_without_failure" };
    }
  } else if (tuple === "fail/wrapper/assertion") {
    // Synthetic drill: original suite must still have run cleanly; real/incomplete failures take precedence.
    if (failed !== 0 || nonExecuted !== 0 || passed !== expected) {
      return { ok: false, reason: "legacy_wrapper_drill_inconsistent_with_suite_counts" };
    }
  }

  const isStartupOrIncomplete = tuple === "fail/runner/incomplete" && executed === 0;
  const startup = isStartupOrIncomplete ? "failed" : "ok";
  const allPassed = tuple === "pass/complete/verified";
  const syntheticDrill = tuple === "fail/wrapper/assertion";

  return {
    ok: true,
    sanitized: {
      schemaVersion: 1,
      kind: "legacy",
      browser: "chromium",
      group: doc.group,
      expected,
      passed,
      failed,
      skipped,
      cancelled,
      todo,
      state,
      stage,
      code,
    },
    stats: {
      group: doc.group,
      browser: "chromium",
      startup,
      planned: expected,
      executed,
      passed,
      failed,
      skipped,
      cancelled,
      todo,
      not_run: notRun,
      state,
      stage,
      code,
      syntheticDrill,
      gatePassed: allPassed,
      notRunReason: notRun > 0 ? `${stage}/${code}` : "-",
    },
  };
}

function formatPct(passed, planned) {
  if (!planned || planned <= 0) return "0.0%";
  return `${((passed / planned) * 100).toFixed(1)}%`;
}

export function renderGateSummary(manifest) {
  const lines = [];
  lines.push(`## Playwright CI Deterministic Gate: ${manifest.gatePassed ? "PASS" : "FAIL"}`);
  lines.push("");
  lines.push(
    `- Upstream job results: \`standard-browser=${manifest.upstreamJobs.standard}\`, \`legacy-browser=${manifest.upstreamJobs.legacy}\``,
  );
  lines.push(
    `- Catalog sources: standard=\`${manifest.standardCatalog.count}\` (${manifest.standardCatalog.source}, min baseline \`${manifest.standardCatalog.minBaseline}\`), legacy=\`${manifest.legacyCatalog.totalBaseline}\` (${manifest.legacyCatalog.source}, ${manifest.legacyGroups.length} selected groups)`,
  );
  if (manifest.failureReasons.length > 0) {
    lines.push(`- Gate failure reasons: ${manifest.failureReasons.map((r) => `\`${r}\``).join(", ")}`);
  }
  lines.push("");
  lines.push("### Per-Browser & Suite Breakdown (`not_run` strictly excluded from Executed & Coverage)");
  lines.push("");
  lines.push("| Suite / Browser | Startup | Planned | Executed | Passed | Failed | Not Run | Coverage (Passed/Planned) | Gate | Not-Run Reason |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |");

  for (const row of manifest.perBrowser) {
    lines.push(
      `| ${row.label} | ${row.startup} | ${row.planned} | ${row.executed} | ${row.passed} | ${row.failed} | ${row.not_run} | ${formatPct(row.passed, row.planned)} | ${row.gatePassed ? "PASS" : "FAIL"} | ${row.notRunReason} |`,
    );
  }
  const totals = manifest.executionTotals;
  lines.push(
    `| **Total Executions** | - | **${totals.planned}** | **${totals.executed}** | **${totals.passed}** | **${totals.failed}** | **${totals.not_run}** | **${formatPct(totals.passed, totals.planned)}** | **${manifest.gatePassed ? "PASS" : "FAIL"}** | - |`,
  );

  lines.push("");
  lines.push("### Deduplicated Unique Business Scenarios");
  lines.push("");
  lines.push("| Scope | Unique Planned | Executed (All Required) | Passed (All Required) | Failed (Any) | Not Run (Any) | Full Pass Coverage |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  const d = manifest.deduplicated;
  lines.push(
    `| Standard Suite (Chromium, deduplicated) | ${d.standard.uniquePlanned} | ${d.standard.uniqueExecutedAllBrowsers} | ${d.standard.uniquePassedAllBrowsers} | ${d.standard.uniqueFailedAnyBrowser} | ${d.standard.uniqueNotRunAnyBrowser} | ${formatPct(d.standard.uniquePassedAllBrowsers, d.standard.uniquePlanned)} |`,
  );
  lines.push(
    `| Legacy selected groups (Chromium) | ${d.legacy.uniquePlanned} | ${d.legacy.uniqueExecuted} | ${d.legacy.uniquePassed} | ${d.legacy.uniqueFailed} | ${d.legacy.uniqueNotRun} | ${formatPct(d.legacy.uniquePassed, d.legacy.uniquePlanned)} |`,
  );
  lines.push(
    `| **Total Unique Scenarios** | **${d.total.uniquePlanned}** | **${d.total.uniqueExecuted}** | **${d.total.uniquePassed}** | **${d.total.uniqueFailed}** | **${d.total.uniqueNotRun}** | **${formatPct(d.total.uniquePassed, d.total.uniquePlanned)}** |`,
  );

  lines.push("");
  lines.push("### Legacy Selected Groups Detail (`kind: legacy`, Chromium)");
  lines.push("");
  lines.push("| Group | Startup | Expected | Executed | Passed | Failed | Not Run | State/Stage/Code | Origin | Gate |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |");
  for (const g of manifest.legacyGroups) {
    const origin = g.syntheticDrill ? "synthetic-drill" : (g.gatePassed ? "verified" : "real-or-runner");
    lines.push(
      `| \`${g.group}\` | ${g.startup} | ${g.planned} | ${g.executed} | ${g.passed} | ${g.failed} | ${g.not_run} | \`${g.state}/${g.stage}/${g.code}\` | ${origin} | ${g.gatePassed ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Ensures a standard evidence file exists after a standard-browser run,
 * generating a fallback startup-failed JSON if the process crashed before writing one,
 * and quarantining any file that contains sensitive canary/secret leaks prior to upload.
 */
export async function ensureStandardEvidence({
  browser,
  evidencePath,
  repoRoot = process.cwd(),
  extraCanaries = [],
}) {
  if (!STANDARD_BROWSERS.includes(browser)) {
    throw new Error("Invalid STANDARD_BROWSER");
  }
  const catalog = await loadExpectedStandardCatalog(repoRoot);
  const fileCheck = isSafeRegularFile(evidencePath);
  if (!fileCheck.ok) {
    const ids = catalog.ids.length > 0 ? catalog.ids : ["poll-availability", "task-link-only"];
    const fallback = {
      schemaVersion: 1,
      browser,
      startup: "failed",
      cases: ids.map((id) => ({
        id,
        expected: "pass",
        observed: "unavailable",
        state: "not_run",
        retry: 0,
        evidence: "launch-error",
      })),
    };
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, `${JSON.stringify(fallback, null, 2)}\n`, { mode: 0o600 });
    return { createdFallback: true, quarantined: false, leaks: [] };
  }
  const raw = readFileSync(evidencePath, "utf8");
  const leaks = scanForSensitiveLeaks(raw, { isEvidence: true, extraCanaries });
  if (leaks.length > 0) {
    const ids = catalog.ids.length > 0 ? catalog.ids : ["poll-availability", "task-link-only"];
    const quarantined = {
      schemaVersion: 1,
      browser,
      startup: "failed",
      cases: ids.map((id) => ({
        id,
        expected: "pass",
        observed: "unavailable",
        state: "not_run",
        retry: 0,
        evidence: "launch-error",
      })),
    };
    writeFileSync(evidencePath, `${JSON.stringify(quarantined, null, 2)}\n`, { mode: 0o600 });
    return { createdFallback: false, quarantined: true, leaks };
  }
  return { createdFallback: false, quarantined: false, leaks: [] };
}

export async function evaluateGate({
  evidenceInDir,
  validatedOutDir,
  repoRoot = process.cwd(),
  standardJobResult = "unknown",
  legacyJobResult = "unknown",
  expectedStandardIds = null,
  extraCanaries = [],
  summaryPath = "",
  selected = null, // Suites chosen by ci-scope.mjs; null means all of them.
}) {
  const wants = (suite) => !selected || selected.includes(suite);
  const requiredBrowsers = wants("standard") ? STANDARD_BROWSERS : [];
  const catalog = expectedStandardIds
    ? { source: "explicit", ids: expectedStandardIds, minBaseline: expectedStandardIds.length }
    : await loadExpectedStandardCatalog(repoRoot);
  const fullLegacyCatalog = loadExpectedLegacyCatalog(repoRoot);
  const requiredGroups = fullLegacyCatalog.groups.filter((group) => wants(group.id));
  const legacyCatalog = {
    source: fullLegacyCatalog.source,
    groups: requiredGroups,
    totalBaseline: requiredGroups.reduce((sum, group) => sum + group.expectedCases, 0),
  };

  mkdirSync(validatedOutDir, { recursive: true });

  const failureReasons = [];
  const failedStandardFiles = [];
  const failedLegacyFiles = [];
  const perBrowser = [];
  const validatedStandardDocs = new Map();

  // 1. Validate standard browser evidence (single-browser Chromium)
  for (const browser of requiredBrowsers) {
    const filename = `standard-${browser}.json`;
    const filePath = join(evidenceInDir, filename);
    const fileCheck = isSafeRegularFile(filePath);
    if (!fileCheck.ok) {
      const planned = catalog.ids.length;
      failureReasons.push(`standard:${browser}:${fileCheck.reason}`);
      failedStandardFiles.push(filename);
      perBrowser.push({
        label: `standard / ${browser}`,
        browser,
        suite: "standard",
        startup: "failed",
        planned,
        executed: 0,
        passed: 0,
        failed: 0,
        not_run: planned,
        gatePassed: false,
        notRunReason: fileCheck.reason,
      });
      const synth = {
        schemaVersion: 1,
        browser,
        startup: "failed",
        cases: catalog.ids.map((id) => ({
          id,
          expected: "pass",
          observed: "unavailable",
          state: "not_run",
          retry: 0,
          evidence: "launch-error",
        })),
      };
      if (synth.cases.length > 0) {
        writeFileSync(join(validatedOutDir, filename), `${JSON.stringify(synth, null, 2)}\n`, { mode: 0o600 });
      }
      continue;
    }

    const rawText = readFileSync(filePath, "utf8");
    const res = validateStandardEvidence(rawText, browser, catalog.ids, extraCanaries);
    if (!res.ok) {
      const planned = catalog.ids.length;
      failureReasons.push(`standard:${browser}:${res.reason}`);
      failedStandardFiles.push(filename);
      perBrowser.push({
        label: `standard / ${browser}`,
        browser,
        suite: "standard",
        startup: "failed",
        planned,
        executed: 0,
        passed: 0,
        failed: 0,
        not_run: planned,
        gatePassed: false,
        notRunReason: res.reason,
      });
      continue;
    }

    validatedStandardDocs.set(browser, res.sanitized);
    writeFileSync(join(validatedOutDir, filename), `${JSON.stringify(res.sanitized, null, 2)}\n`, { mode: 0o600 });

    perBrowser.push({
      label: `standard / ${browser}`,
      suite: "standard",
      ...res.stats,
    });

    if (!res.stats.gatePassed) {
      failureReasons.push(
        res.stats.startup === "failed"
          ? `standard:${browser}:startup_failed`
          : `standard:${browser}:cases_failed_or_not_run`,
      );
      failedStandardFiles.push(filename);
    }
  }

  // Deduplicated unique standard scenario stats across configured standard browsers
  const effectiveIds = !wants("standard")
    ? []
    : catalog.ids.length > 0
      ? catalog.ids
      : [...(validatedStandardDocs.values().next().value?.cases ?? [])].map((c) => c.id);

  let stdPassedAll = 0;
  let stdExecutedAll = 0;
  let stdFailedAny = 0;
  let stdNotRunAny = 0;

  for (const id of effectiveIds) {
    let passCount = 0;
    let execCount = 0;
    let failAny = false;
    let notRunAny = false;
    for (const browser of STANDARD_BROWSERS) {
      const doc = validatedStandardDocs.get(browser);
      const row = doc?.cases.find((c) => c.id === id);
      if (!row || doc.startup === "failed" || row.state === "not_run") {
        notRunAny = true;
      } else if (row.state === "pass") {
        passCount++;
        execCount++;
      } else {
        failAny = true;
        execCount++;
      }
    }
    if (passCount === STANDARD_BROWSERS.length) stdPassedAll++;
    if (execCount === STANDARD_BROWSERS.length) stdExecutedAll++;
    if (failAny) stdFailedAny++;
    if (notRunAny) stdNotRunAny++;
  }

  // 2. Validate every selected legacy group against frozen 6ea2e855 contract
  const legacyGroups = [];
  let legacyPlanned = 0;
  let legacyExecuted = 0;
  let legacyPassed = 0;
  let legacyFailed = 0;
  let legacyNotRun = 0;
  let legacyAllGreen = true;
  let legacyAnyStartupFail = false;
  const legacyNotRunReasons = [];

  for (const groupObj of legacyCatalog.groups) {
    const filename = `legacy-${groupObj.id}.json`;
    const filePath = join(evidenceInDir, filename);
    const fileCheck = isSafeRegularFile(filePath);
    if (!fileCheck.ok) {
      legacyAllGreen = false;
      legacyAnyStartupFail = true;
      failureReasons.push(`legacy:${groupObj.id}:${fileCheck.reason}`);
      failedLegacyFiles.push(filename);
      legacyNotRunReasons.push(`${groupObj.id}:${fileCheck.reason}`);
      legacyPlanned += groupObj.expectedCases;
      legacyNotRun += groupObj.expectedCases;
      legacyGroups.push({
        group: groupObj.id,
        browser: "chromium",
        startup: "failed",
        planned: groupObj.expectedCases,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        cancelled: 0,
        todo: 0,
        not_run: groupObj.expectedCases,
        state: "fail",
        stage: "runner",
        code: "incomplete",
        syntheticDrill: false,
        gatePassed: false,
        notRunReason: fileCheck.reason,
      });
      const synthLegacy = {
        schemaVersion: 1,
        kind: "legacy",
        browser: "chromium",
        group: groupObj.id,
        expected: groupObj.expectedCases,
        passed: 0,
        failed: 0,
        skipped: 0,
        cancelled: 0,
        todo: 0,
        state: "fail",
        stage: "runner",
        code: "incomplete",
      };
      writeFileSync(join(validatedOutDir, filename), `${JSON.stringify(synthLegacy, null, 2)}\n`, { mode: 0o600 });
      continue;
    }

    const rawText = readFileSync(filePath, "utf8");
    const res = validateLegacyEvidence(rawText, groupObj, extraCanaries);
    if (!res.ok) {
      legacyAllGreen = false;
      legacyAnyStartupFail = true;
      failureReasons.push(`legacy:${groupObj.id}:${res.reason}`);
      failedLegacyFiles.push(filename);
      legacyNotRunReasons.push(`${groupObj.id}:${res.reason}`);
      legacyPlanned += groupObj.expectedCases;
      legacyNotRun += groupObj.expectedCases;
      legacyGroups.push({
        group: groupObj.id,
        browser: "chromium",
        startup: "failed",
        planned: groupObj.expectedCases,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        cancelled: 0,
        todo: 0,
        not_run: groupObj.expectedCases,
        state: "fail",
        stage: "runner",
        code: "incomplete",
        syntheticDrill: false,
        gatePassed: false,
        notRunReason: res.reason,
      });
      continue;
    }

    writeFileSync(join(validatedOutDir, filename), `${JSON.stringify(res.sanitized, null, 2)}\n`, { mode: 0o600 });
    legacyGroups.push(res.stats);
    legacyPlanned += res.stats.planned;
    legacyExecuted += res.stats.executed;
    legacyPassed += res.stats.passed;
    legacyFailed += res.stats.failed;
    legacyNotRun += res.stats.not_run;
    if (res.stats.startup === "failed") legacyAnyStartupFail = true;
    if (!res.stats.gatePassed) {
      legacyAllGreen = false;
      failureReasons.push(`legacy:${groupObj.id}:${res.stats.stage}/${res.stats.code}`);
      failedLegacyFiles.push(filename);
      if (res.stats.not_run > 0) {
        legacyNotRunReasons.push(`${groupObj.id}:${res.stats.notRunReason}`);
      }
    }
  }

  if (requiredGroups.length > 0) perBrowser.push({
    label: `legacy (${requiredGroups.length} groups) / chromium`,
    browser: "chromium",
    suite: "legacy",
    startup: legacyAnyStartupFail ? "failed" : "ok",
    planned: legacyPlanned,
    executed: legacyExecuted,
    passed: legacyPassed,
    failed: legacyFailed,
    not_run: legacyNotRun,
    gatePassed: legacyAllGreen && legacyPlanned >= legacyCatalog.totalBaseline,
    notRunReason: legacyNotRunReasons.length > 0 ? legacyNotRunReasons.join("; ") : "-",
  });

  // 3. Cross-check upstream job results
  // A suite outside the selection must have been skipped; a selected one must have succeeded.
  if (standardJobResult && standardJobResult !== "unknown" && standardJobResult !== (wants("standard") ? "success" : "skipped")) {
    failureReasons.push(`upstream:standard-browser:${standardJobResult}`);
  }
  if (legacyJobResult && legacyJobResult !== "unknown" && legacyJobResult !== (requiredGroups.length ? "success" : "skipped")) {
    failureReasons.push(`upstream:legacy-browser:${legacyJobResult}`);
  }
  if (wants("standard") && effectiveIds.length < catalog.minBaseline) {
    failureReasons.push("standard:below_baseline_count");
  }
  if (legacyPlanned < legacyCatalog.totalBaseline) {
    failureReasons.push("legacy:below_baseline_count");
  }

  const executionTotals = perBrowser.reduce(
    (acc, row) => ({
      planned: acc.planned + row.planned,
      executed: acc.executed + row.executed,
      passed: acc.passed + row.passed,
      failed: acc.failed + row.failed,
      not_run: acc.not_run + row.not_run,
    }),
    { planned: 0, executed: 0, passed: 0, failed: 0, not_run: 0 },
  );

  const deduplicated = {
    standard: {
      uniquePlanned: effectiveIds.length,
      uniqueExecutedAllBrowsers: stdExecutedAll,
      uniquePassedAllBrowsers: stdPassedAll,
      uniqueFailedAnyBrowser: stdFailedAny,
      uniqueNotRunAnyBrowser: stdNotRunAny,
    },
    legacy: {
      uniquePlanned: legacyPlanned,
      uniqueExecuted: legacyExecuted,
      uniquePassed: legacyPassed,
      uniqueFailed: legacyFailed,
      uniqueNotRun: legacyNotRun,
    },
    total: {
      uniquePlanned: effectiveIds.length + legacyPlanned,
      uniqueExecuted: stdExecutedAll + legacyExecuted,
      uniquePassed: stdPassedAll + legacyPassed,
      uniqueFailed: stdFailedAny + legacyFailed,
      uniqueNotRun: stdNotRunAny + legacyNotRun,
    },
  };

  const gatePassed =
    failureReasons.length === 0 &&
    executionTotals.failed === 0 &&
    executionTotals.not_run === 0 &&
    executionTotals.passed === executionTotals.planned &&
    executionTotals.planned > 0;

  const manifest = {
    schemaVersion: 1,
    gatePassed,
    hasBrowserFailure: !gatePassed,
    upstreamJobs: {
      standard: standardJobResult,
      legacy: legacyJobResult,
    },
    standardCatalog: {
      source: catalog.source,
      count: effectiveIds.length,
      minBaseline: catalog.minBaseline,
    },
    legacyCatalog: {
      source: legacyCatalog.source,
      totalBaseline: legacyCatalog.totalBaseline,
    },
    failedStandardFiles,
    failedLegacyFiles,
    failureReasons: [...new Set(failureReasons)],
    perBrowser,
    executionTotals,
    deduplicated,
    legacyGroups,
  };

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestLeaks = scanForSensitiveLeaks(manifestText, { isEvidence: true, extraCanaries });
  if (manifestLeaks.length > 0) {
    throw new Error(`Refusing to emit manifest containing sensitive patterns: ${manifestLeaks.join(",")}`);
  }
  writeFileSync(join(validatedOutDir, "manifest.json"), manifestText, { mode: 0o600 });

  const summaryMd = renderGateSummary(manifest);
  const summaryLeaks = scanForSensitiveLeaks(summaryMd, { isEvidence: false, extraCanaries });
  if (summaryLeaks.length > 0) {
    throw new Error(`Refusing to emit summary containing sensitive patterns: ${summaryLeaks.join(",")}`);
  }
  if (summaryPath) {
    appendFileSync(summaryPath, `${summaryMd}\n`, "utf8");
  }

  return { manifest, summaryMd };
}

async function main() {
  const args = process.argv.slice(2);
  const extraCanaries = parseExtraCanaries(process.env.EXTRA_CANARY_MARKERS);

  if (args[0] === "--ensure-standard") {
    const browser = process.env.STANDARD_BROWSER || "";
    const evidencePath = process.env.STANDARD_EVIDENCE_PATH || "";
    const result = await ensureStandardEvidence({ browser, evidencePath, extraCanaries });
    if (result.quarantined) {
      console.error(`Sensitive pattern detected and quarantined for standard/${browser}: ${result.leaks.join(",")}`);
      process.exit(1);
    }
    console.log(
      `Standard evidence ready for ${browser} (fallback=${result.createdFallback ? "yes" : "no"})`,
    );
    return;
  }

  const evidenceInDir = process.env.EVIDENCE_IN_DIR;
  const validatedOutDir = process.env.VALIDATED_OUT_DIR;
  if (!evidenceInDir || !validatedOutDir) {
    console.error("EVIDENCE_IN_DIR and VALIDATED_OUT_DIR are required.");
    process.exit(1);
  }

  const { manifest, summaryMd } = await evaluateGate({
    evidenceInDir,
    validatedOutDir,
    repoRoot: process.cwd(),
    standardJobResult: process.env.STANDARD_JOB_RESULT || "unknown",
    legacyJobResult: process.env.LEGACY_JOB_RESULT || "unknown",
    selected: process.env.SELECTED_SUITES ? JSON.parse(process.env.SELECTED_SUITES) : null,
    extraCanaries,
    summaryPath: process.env.GITHUB_STEP_SUMMARY || "",
  });

  console.log(summaryMd);

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `gate_passed=${manifest.gatePassed ? "true" : "false"}\nhas_browser_failure=${manifest.hasBrowserFailure ? "true" : "false"}\n`,
      "utf8",
    );
  }

  if (!manifest.gatePassed && process.env.GATE_DEFER_EXIT !== "1") {
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`Playwright gate failed: ${err?.message || "unknown_error"}`);
    process.exit(1);
  });
}
