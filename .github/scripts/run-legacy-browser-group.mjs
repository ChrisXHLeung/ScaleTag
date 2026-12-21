#!/usr/bin/env node
// Pure Node 24 zero-dependency isolated runner for each of the 9 allowlisted
// legacy Chromium browser test groups (aligned with PR #3 6ea2e855 contract).
// - Invokes `node test/legacy-browser.mjs <group>` when present in the checkout,
//   or directly executes `node --test --test-reporter=spec <group.script>` on
//   older baselines before test/legacy-browser.mjs lands.
// - Isolates TMPDIR/XDG_*/DATA_DIR per group and preserves real non-zero exit codes.
// - Guarantees a sanitized v1 legacy JSON report even on crash/timeout/startup fail,
//   never writing raw logs, DOM, URLs, or secrets into the evidence file.
// - Real or incomplete suite failures ALWAYS take precedence over LEGACY_FAULT drills.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isSafeRegularFile,
  loadExpectedLegacyCatalog,
  parseExtraCanaries,
  scanForSensitiveLeaks,
  validateLegacyEvidence,
} from "./playwright-gate.mjs";

const DEFAULT_TIMEOUT_MS = 360_000;
const PWA_TIMEOUT_MS = 480_000;
const MAX_TIMEOUT_MS = 540_000;

/**
 * Parses integer summary counts from Node's built-in test runner output (spec or TAP).
 * Extracts ONLY integer counters; never retains raw logs, stack traces, or strings.
 */
export function parseNodeTestOutput(combinedOutput) {
  const text = String(combinedOutput ?? "");
  const readLastInt = (re) => {
    let val = null;
    for (const m of text.matchAll(re)) {
      val = Number.parseInt(m[1], 10);
    }
    return Number.isInteger(val) && val >= 0 ? val : null;
  };

  return {
    tests: readLastInt(/(?:ℹ|#)\s+tests\s+(\d+)/g),
    pass: readLastInt(/(?:ℹ|#)\s+pass\s+(\d+)/g),
    fail: readLastInt(/(?:ℹ|#)\s+fail\s+(\d+)/g),
    cancelled: readLastInt(/(?:ℹ|#)\s+cancelled\s+(\d+)/g) ?? 0,
    skipped: readLastInt(/(?:ℹ|#)\s+skipped\s+(\d+)/g) ?? 0,
    todo: readLastInt(/(?:ℹ|#)\s+todo\s+(\d+)/g) ?? 0,
  };
}

export function makeIncompleteLegacyReport(groupObj, partial = {}) {
  const expected = groupObj.expectedCases;
  const passed = Math.min(expected, Math.max(0, partial.passed ?? 0));
  const failed = Math.min(expected - passed, Math.max(0, partial.failed ?? 0));
  const skipped = Math.max(0, partial.skipped ?? 0);
  const cancelled = Math.max(0, partial.cancelled ?? 0);
  const todo = Math.max(0, partial.todo ?? 0);
  return {
    schemaVersion: 1,
    kind: "legacy",
    browser: "chromium",
    group: groupObj.id,
    expected,
    passed,
    failed,
    skipped,
    cancelled,
    todo,
    state: "fail",
    stage: "runner",
    code: "incomplete",
  };
}

/**
 * Builds the exact 6ea2e855 v1 legacy JSON report from raw node:test counts.
 * Real or incomplete suite failures ALWAYS take precedence over synthetic LEGACY_FAULT drills.
 */
export function buildLegacyEvidence(groupObj, outcome) {
  const { exitCode, timedOut = false, parsed = {}, drillFault = false } = outcome;
  const expected = groupObj.expectedCases;
  const passed = parsed.pass ?? 0;
  const failed = parsed.fail ?? 0;
  const skipped = parsed.skipped ?? 0;
  const cancelled = parsed.cancelled ?? 0;
  const todo = parsed.todo ?? 0;
  const reportedTests = parsed.tests ?? 0;

  // 1. Runner incomplete (timeout, crash before running all expected tests, skip/cancel/todo > 0, or count mismatch)
  if (
    timedOut ||
    skipped > 0 ||
    cancelled > 0 ||
    todo > 0 ||
    reportedTests !== expected ||
    passed + failed !== expected
  ) {
    return makeIncompleteLegacyReport(groupObj, { passed, failed, skipped, cancelled, todo });
  }

  // 2. Real suite test failure (always takes precedence over synthetic wrapper drill!)
  if (failed > 0 || exitCode !== 0) {
    return {
      schemaVersion: 1,
      kind: "legacy",
      browser: "chromium",
      group: groupObj.id,
      expected,
      passed,
      failed,
      skipped: 0,
      cancelled: 0,
      todo: 0,
      state: "fail",
      stage: "suite",
      code: "test-failed",
    };
  }

  // 3. Controlled synthetic drill (only if all original tests ran and passed, non-main workflow_dispatch)
  if (drillFault) {
    return {
      schemaVersion: 1,
      kind: "legacy",
      browser: "chromium",
      group: groupObj.id,
      expected,
      passed,
      failed: 0,
      skipped: 0,
      cancelled: 0,
      todo: 0,
      state: "fail",
      stage: "wrapper",
      code: "assertion",
    };
  }

  // 4. Clean verified pass
  return {
    schemaVersion: 1,
    kind: "legacy",
    browser: "chromium",
    group: groupObj.id,
    expected,
    passed,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    todo: 0,
    state: "pass",
    stage: "complete",
    code: "verified",
  };
}

export function isDrillFaultAllowed({ groupId, legacyFault, allowFault, githubRef }) {
  // Strictly forbidden on refs/heads/main or without explicit non-main workflow_dispatch opt-in.
  if (githubRef === "refs/heads/main" || allowFault !== "1" || !legacyFault || legacyFault === "none") {
    return false;
  }
  return legacyFault === groupId;
}

function writeSanitizedEvidence(evidencePath, doc, extraCanaries = []) {
  const serialized = `${JSON.stringify(doc, null, 2)}\n`;
  const leaks = scanForSensitiveLeaks(serialized, { isEvidence: true, extraCanaries });
  if (leaks.length > 0) {
    throw new Error(`Refusing to write tainted legacy evidence: ${leaks.join(",")}`);
  }
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(evidencePath, serialized, { mode: 0o600 });
}

export async function runLegacyGroup({
  groupId,
  evidencePath,
  workDir = "",
  repoRoot = process.cwd(),
  timeoutMs = null,
  legacyFault = "",
  allowFault = "0",
  githubRef = "",
  extraCanaries = [],
  spawnImpl = spawn,
}) {
  const catalog = loadExpectedLegacyCatalog(repoRoot);
  const groupObj = catalog.groups.find((g) => g.id === groupId);
  if (!groupObj) {
    throw new Error("Invalid or non-allowlisted LEGACY_GROUP");
  }
  if (!evidencePath) {
    throw new Error("STANDARD_EVIDENCE_PATH is required");
  }

  const effectiveTimeout = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(
      1000,
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : (groupObj.id === "pwa" ? PWA_TIMEOUT_MS : DEFAULT_TIMEOUT_MS),
    ),
  );

  const drillFault = isDrillFaultAllowed({
    groupId: groupObj.id,
    legacyFault,
    allowFault,
    githubRef,
  });

  const ownsWorkDir = !workDir;
  const isolatedRoot = workDir || mkdtempSync(join(tmpdir(), `scaletag-legacy-${groupObj.id}-`));
  const subdirs = {
    tmp: join(isolatedRoot, "tmp"),
    xdgConfig: join(isolatedRoot, "xdg-config"),
    xdgCache: join(isolatedRoot, "xdg-cache"),
    xdgData: join(isolatedRoot, "xdg-data"),
    data: join(isolatedRoot, "data"),
  };
  for (const dir of Object.values(subdirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  mkdirSync(dirname(evidencePath), { recursive: true });

  const qaWrapperPath = join(repoRoot, "test", "legacy-browser.mjs");
  const useQaWrapper = existsSync(qaWrapperPath);

  // Minimal clean env (never passes OPENAI_API_KEY or deploy secrets).
  const childEnv = {
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || isolatedRoot,
    USERPROFILE: process.env.USERPROFILE || isolatedRoot,
    SYSTEMROOT: process.env.SYSTEMROOT || "",
    NODE_ENV: "test",
    TMPDIR: subdirs.tmp,
    TMP: subdirs.tmp,
    TEMP: subdirs.tmp,
    XDG_CONFIG_HOME: subdirs.xdgConfig,
    XDG_CACHE_HOME: subdirs.xdgCache,
    XDG_DATA_HOME: subdirs.xdgData,
    DATA_DIR: subdirs.data,
    STANDARD_EVIDENCE_PATH: evidencePath,
  };
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    childEnv.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
  }
  if (useQaWrapper && drillFault) {
    childEnv.LEGACY_FAULT = groupObj.id;
  }

  const spawnArgs = useQaWrapper
    ? [qaWrapperPath, groupObj.id]
    : ["--test", "--test-reporter=spec", groupObj.script];

  let output = "";
  let exitCode = 1;
  let timedOut = false;

  try {
    await new Promise((resolveRun) => {
      const child = spawnImpl(process.execPath, spawnArgs, {
        cwd: repoRoot,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 5000).unref();
      }, effectiveTimeout);
      timer.unref();

      const appendChunk = (chunk) => {
        output += chunk.toString("utf8");
        if (output.length > 2 * 1024 * 1024) {
          output = output.slice(-1024 * 1024);
        }
      };

      child.stdout?.on("data", appendChunk);
      child.stderr?.on("data", appendChunk);
      child.on("error", () => {
        clearTimeout(timer);
        exitCode = 1;
        resolveRun();
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        exitCode = typeof code === "number" ? code : 1;
        resolveRun();
      });
    });
  } finally {
    if (ownsWorkDir) {
      rmSync(isolatedRoot, { recursive: true, force: true });
    }
  }

  if (useQaWrapper) {
    // Validate QA wrapper's emitted JSON; if missing/corrupt/tainted/timed-out, write fallback runner/incomplete JSON.
    const fileCheck = isSafeRegularFile(evidencePath);
    if (!timedOut && fileCheck.ok) {
      const raw = readFileSync(evidencePath, "utf8");
      const validated = validateLegacyEvidence(raw, groupObj, extraCanaries);
      if (validated.ok) {
        writeSanitizedEvidence(evidencePath, validated.sanitized, extraCanaries);
        const finalExit = validated.sanitized.state === "pass" && exitCode === 0 ? 0 : (exitCode !== 0 ? exitCode : 1);
        return { exitCode: finalExit, evidence: validated.sanitized };
      }
    }
    const fallback = makeIncompleteLegacyReport(groupObj);
    writeSanitizedEvidence(evidencePath, fallback, extraCanaries);
    return { exitCode: exitCode !== 0 ? exitCode : 1, evidence: fallback };
  }

  // Fallback path when test/legacy-browser.mjs is not yet present in checkout:
  const parsed = parseNodeTestOutput(output);
  const evidence = buildLegacyEvidence(groupObj, {
    exitCode,
    timedOut,
    parsed,
    drillFault,
  });
  writeSanitizedEvidence(evidencePath, evidence, extraCanaries);
  const finalExit = evidence.state === "pass" && exitCode === 0 ? 0 : (exitCode !== 0 ? exitCode : 1);
  return { exitCode: finalExit, evidence };
}

async function main() {
  const groupId = process.env.LEGACY_GROUP || "";
  const evidencePath = process.env.STANDARD_EVIDENCE_PATH || "";
  const extraCanaries = parseExtraCanaries(process.env.EXTRA_CANARY_MARKERS);
  const timeoutRaw = Number.parseInt(process.env.LEGACY_TIMEOUT_MS || "", 10);

  const { exitCode, evidence } = await runLegacyGroup({
    groupId,
    evidencePath,
    workDir: process.env.LEGACY_WORK_DIR || "",
    repoRoot: process.cwd(),
    timeoutMs: Number.isFinite(timeoutRaw) ? timeoutRaw : null,
    legacyFault: process.env.LEGACY_FAULT || "",
    allowFault: process.env.LEGACY_ALLOW_FAULT || "0",
    githubRef: process.env.GITHUB_REF || "",
    extraCanaries,
  });

  console.log(
    `Legacy group [${evidence.group}] expected=${evidence.expected} passed=${evidence.passed} failed=${evidence.failed} skipped=${evidence.skipped} cancelled=${evidence.cancelled} todo=${evidence.todo} outcome=${evidence.state}/${evidence.stage}/${evidence.code}`,
  );
  process.exit(exitCode);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`Legacy runner failed: ${err?.message || "unknown_error"}`);
    process.exit(1);
  });
}
