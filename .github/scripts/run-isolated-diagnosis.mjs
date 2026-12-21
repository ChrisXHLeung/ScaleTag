#!/usr/bin/env node
// Pure Node 24 zero-dependency isolated P0 diagnosis wrapper.
// - Treats downloaded evidence strictly as untrusted data (lstat, size, allowlist, canary scan).
// - Invokes `node <trusted-checkout>/test/standard-assistant.mjs` (zero npm ci, zero PR code in trusted mode).
// - Parses single-line `Standard diagnostic (advisory only): <JSON>` stdout and persists validated JSON reports.
// - Default request timeout 30000ms (with bounded subprocess & total budget), visible degradation reasons,
//   zero secret/canary leaks, and advisory exit 0 preserving the original deterministic gate verdict.

import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_EVIDENCE_BYTES,
  STANDARD_BROWSERS,
  isSafeRegularFile,
  loadExpectedLegacyCatalog,
  parseExtraCanaries,
  scanForSensitiveLeaks,
  validateLegacyEvidence,
  validateStandardEvidence,
} from "./playwright-gate.mjs";

const DEFAULT_PER_FILE_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 500;
const MAX_PER_FILE_TIMEOUT_MS = 45_000;

const DIAGNOSTIC_PREFIX = "Standard diagnostic (advisory only): ";

function clampTimeout(value, fallback, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS) return fallback;
  return Math.min(n, max);
}

function scrubSecretString(text, secret) {
  let out = String(text ?? "");
  if (secret && secret.length >= 6) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function invokeAssistantSubprocess({
  assistantPath,
  evidencePath,
  trustedMode,
  disabled,
  apiKey,
  timeoutMs,
}) {
  return new Promise((resolveCall) => {
    const childEnv = {
      PATH: process.env.PATH || "",
      SYSTEMROOT: process.env.SYSTEMROOT || "",
      STANDARD_EVIDENCE_PATH: evidencePath,
      STANDARD_AI: disabled || !trustedMode ? "off" : "",
      STANDARD_AI_TIMEOUT_MS: String(timeoutMs),
    };
    if (trustedMode && !disabled && apiKey) {
      childEnv.OPENAI_API_KEY = apiKey;
    }

    let stdout = "";
    let timedOut = false;

    const child = spawn(process.execPath, [assistantPath], {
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
      }, 2000).unref();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 256 * 1024) {
        stdout = stdout.slice(0, 256 * 1024);
      }
    });

    child.on("error", () => {
      clearTimeout(timer);
      resolveCall({ ok: false, mode: "service-error", reason: "assistant_spawn_error" });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolveCall({ ok: false, mode: "timeout", reason: "diagnosis_subprocess_timeout" });
        return;
      }
      const cleanStdout = scrubSecretString(stdout, apiKey);
      const lines = cleanStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const matched = [...lines].reverse().find((l) => l.startsWith(DIAGNOSTIC_PREFIX));
      if (!matched) {
        resolveCall({
          ok: false,
          mode: code === 0 ? "invalid-response" : "service-error",
          reason: code === 0 ? "missing_structured_output" : "assistant_exit_nonzero",
        });
        return;
      }
      try {
        const parsed = JSON.parse(matched.slice(DIAGNOSTIC_PREFIX.length));
        if (!parsed || typeof parsed !== "object" || typeof parsed.mode !== "string") {
          resolveCall({ ok: false, mode: "invalid-response", reason: "malformed_assistant_json" });
          return;
        }
        resolveCall({ ok: true, mode: parsed.mode, payload: parsed });
      } catch {
        resolveCall({ ok: false, mode: "invalid-response", reason: "unparseable_assistant_json" });
      }
    });
  });
}

function summarizeRecord(rec) {
  if (rec.diagnoses && rec.diagnoses.length > 0) {
    return rec.diagnoses.map((d) => `${d.id}:${d.code}`).slice(0, 4).join(", ");
  }
  if (rec.suite === "legacy" && rec.stage && rec.code) {
    const tag = rec.syntheticDrill ? "synthetic-drill" : "real-or-runner";
    return `${rec.stage}/${rec.code} (${tag})`;
  }
  return rec.reason || rec.mode;
}

export function renderDiagnosisSummary(report) {
  const lines = [];
  lines.push("## Isolated P0 Diagnosis (Advisory Only)");
  lines.push("");
  lines.push(`- Execution mode: \`${report.executionMode}\` (live AI requested: \`${report.aiInvoked ? "yes" : "no"}\`)`);
  lines.push(`- Original deterministic gate: **FAILED (preserved unchanged; advisory exit 0)**`);
  lines.push(
    `- Targets inspected: failed standard=\`${report.counts.failedStandard}\`, failed legacy=\`${report.counts.failedLegacy}\`, clean skipped=\`${report.counts.cleanSkipped}\``,
  );
  lines.push("");

  if (report.entries.length === 0) {
    lines.push("- No failed evidence JSON files were available (`insufficient_evidence`).");
    lines.push("");
    return lines.join("\n");
  }

  lines.push("| Evidence File | Suite / Target | Startup | Diagnosis Mode | Degradation / Reason | Summary |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const e of report.entries) {
    lines.push(
      `| \`${e.sourceEvidence}\` | ${e.suite}/${e.target} | ${e.startup} | \`${e.mode}\` | \`${e.reason}\` | ${summarizeRecord(e)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export async function runIsolatedDiagnosis({
  evidenceInDir,
  diagnosisOutDir,
  assistantPath = "",
  repoRoot = process.cwd(),
  diagnosisMode = "offline", // "trusted" | "offline"
  aiDisabled = false,
  apiKey = "",
  perFileTimeoutMs = DEFAULT_PER_FILE_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  extraCanaries = [],
  summaryPath = "",
}) {
  const trustedMode = diagnosisMode === "trusted";
  const effectiveDisabled = !trustedMode || aiDisabled;
  const effectiveKey = trustedMode && !effectiveDisabled ? String(apiKey || "") : "";
  const perFileBudget = clampTimeout(perFileTimeoutMs, DEFAULT_PER_FILE_TIMEOUT_MS, MAX_PER_FILE_TIMEOUT_MS);
  const totalBudget = clampTimeout(totalTimeoutMs, DEFAULT_TOTAL_TIMEOUT_MS, 180_000);
  const deadline = Date.now() + totalBudget;

  mkdirSync(diagnosisOutDir, { recursive: true });

  const legacyCatalog = loadExpectedLegacyCatalog(repoRoot);
  const entries = [];
  let failedStandard = 0;
  let failedLegacy = 0;
  let cleanSkipped = 0;
  let aiInvoked = false;

  const assistantExists = Boolean(assistantPath && existsSync(assistantPath));

  // 1. Inspect allowlisted standard browser evidence file (Chromium)
  for (const browser of STANDARD_BROWSERS) {
    const filename = `standard-${browser}.json`;
    const filePath = join(evidenceInDir, filename);
    const check = isSafeRegularFile(filePath, MAX_EVIDENCE_BYTES);
    if (!check.ok) continue;

    const rawText = readFileSync(filePath, "utf8");
    const validation = validateStandardEvidence(rawText, browser, [], extraCanaries);
    if (!validation.ok) {
      failedStandard++;
      const entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: "unknown",
        mode: "invalid-report",
        reason: validation.reason,
        advisoryOnly: true,
      };
      entries.push(entry);
      writeDiagnosisFile(diagnosisOutDir, `diagnosis-standard-${browser}.json`, entry, extraCanaries, effectiveKey);
      continue;
    }

    if (validation.stats.gatePassed) {
      cleanSkipped++;
      continue;
    }

    failedStandard++;
    const remaining = deadline - Date.now();
    let entry;

    if (remaining < MIN_TIMEOUT_MS) {
      entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: validation.stats.startup,
        affected: validation.stats.failed + validation.stats.not_run,
        mode: "timeout",
        reason: "total_diagnosis_budget_exhausted",
        advisoryOnly: true,
      };
    } else if (!assistantExists) {
      entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: validation.stats.startup,
        affected: validation.stats.failed + validation.stats.not_run,
        mode: "insufficient_evidence",
        reason: "trusted_assistant_unavailable",
        advisoryOnly: true,
      };
    } else if (!trustedMode) {
      const res = await invokeAssistantSubprocess({
        assistantPath,
        evidencePath: filePath,
        trustedMode: false,
        disabled: true,
        apiKey: "",
        timeoutMs: Math.min(perFileBudget, remaining),
      });
      entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: validation.stats.startup,
        affected: validation.stats.failed + validation.stats.not_run,
        mode: res.ok ? res.mode : "disabled",
        reason: "untrusted_pr_or_non_main_offline_only",
        advisoryOnly: true,
      };
    } else if (effectiveDisabled) {
      const res = await invokeAssistantSubprocess({
        assistantPath,
        evidencePath: filePath,
        trustedMode: true,
        disabled: true,
        apiKey: "",
        timeoutMs: Math.min(perFileBudget, remaining),
      });
      entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: validation.stats.startup,
        affected: validation.stats.failed + validation.stats.not_run,
        mode: res.ok ? res.mode : "disabled",
        reason: "standard_ai_disabled",
        advisoryOnly: true,
      };
    } else if (!effectiveKey) {
      const res = await invokeAssistantSubprocess({
        assistantPath,
        evidencePath: filePath,
        trustedMode: true,
        disabled: false,
        apiKey: "",
        timeoutMs: Math.min(perFileBudget, remaining),
      });
      entry = {
        schemaVersion: 1,
        suite: "standard",
        target: browser,
        sourceEvidence: filename,
        startup: validation.stats.startup,
        affected: validation.stats.failed + validation.stats.not_run,
        mode: res.ok ? res.mode : "missing-key",
        reason: "openai_api_key_missing",
        advisoryOnly: true,
      };
    } else {
      aiInvoked = true;
      const res = await invokeAssistantSubprocess({
        assistantPath,
        evidencePath: filePath,
        trustedMode: true,
        disabled: false,
        apiKey: effectiveKey,
        timeoutMs: Math.min(perFileBudget, remaining),
      });
      if (res.ok) {
        entry = {
          schemaVersion: 1,
          suite: "standard",
          target: browser,
          sourceEvidence: filename,
          startup: validation.stats.startup,
          affected: res.payload.affected ?? (validation.stats.failed + validation.stats.not_run),
          mode: res.mode,
          reason: res.mode === "advisory" ? "ok" : res.mode,
          diagnoses: Array.isArray(res.payload.diagnoses) ? res.payload.diagnoses : undefined,
          advisoryOnly: true,
        };
      } else {
        entry = {
          schemaVersion: 1,
          suite: "standard",
          target: browser,
          sourceEvidence: filename,
          startup: validation.stats.startup,
          affected: validation.stats.failed + validation.stats.not_run,
          mode: res.mode,
          reason: res.reason,
          advisoryOnly: true,
        };
      }
    }

    entries.push(entry);
    writeDiagnosisFile(diagnosisOutDir, `diagnosis-standard-${browser}.json`, entry, extraCanaries, effectiveKey);
  }

  // 2. Inspect allowlisted legacy 9-group evidence files (exact 6ea2e855 v1 schema)
  for (const groupObj of legacyCatalog.groups) {
    const filename = `legacy-${groupObj.id}.json`;
    const filePath = join(evidenceInDir, filename);
    const check = isSafeRegularFile(filePath, MAX_EVIDENCE_BYTES);
    if (!check.ok) continue;

    const rawText = readFileSync(filePath, "utf8");
    const validation = validateLegacyEvidence(rawText, groupObj, extraCanaries);
    if (!validation.ok) {
      failedLegacy++;
      const entry = {
        schemaVersion: 1,
        suite: "legacy",
        kind: "legacy",
        target: groupObj.id,
        browser: "chromium",
        sourceEvidence: filename,
        startup: "unknown",
        mode: "invalid-report",
        reason: validation.reason,
        advisoryOnly: true,
      };
      entries.push(entry);
      writeDiagnosisFile(diagnosisOutDir, `diagnosis-legacy-${groupObj.id}.json`, entry, extraCanaries, effectiveKey);
      continue;
    }

    if (validation.stats.gatePassed) {
      cleanSkipped++;
      continue;
    }

    failedLegacy++;
    const remaining = deadline - Date.now();
    let mode = "insufficient_evidence";
    let reason = "legacy_schema_not_yet_supported_by_assistant";
    let diagnoses;
    let sample;

    if (remaining < MIN_TIMEOUT_MS) {
      mode = "timeout";
      reason = "total_diagnosis_budget_exhausted";
    } else if (!trustedMode) {
      mode = "disabled";
      reason = "untrusted_pr_or_non_main_offline_only";
      if (assistantExists) {
        const res = await invokeAssistantSubprocess({
          assistantPath,
          evidencePath: filePath,
          trustedMode: false,
          disabled: true,
          apiKey: "",
          timeoutMs: Math.min(perFileBudget, remaining),
        });
        if (res.ok && res.mode !== "invalid-report") {
          mode = res.mode;
          if (Array.isArray(res.payload?.sample)) sample = res.payload.sample;
        }
      }
    } else if (effectiveDisabled) {
      mode = "disabled";
      reason = "standard_ai_disabled";
      if (assistantExists) {
        const res = await invokeAssistantSubprocess({
          assistantPath,
          evidencePath: filePath,
          trustedMode: true,
          disabled: true,
          apiKey: "",
          timeoutMs: Math.min(perFileBudget, remaining),
        });
        if (res.ok && res.mode !== "invalid-report") {
          mode = res.mode;
          if (Array.isArray(res.payload?.sample)) sample = res.payload.sample;
        }
      }
    } else if (!effectiveKey) {
      mode = "missing-key";
      reason = "openai_api_key_missing";
      if (assistantExists) {
        const res = await invokeAssistantSubprocess({
          assistantPath,
          evidencePath: filePath,
          trustedMode: true,
          disabled: false,
          apiKey: "",
          timeoutMs: Math.min(perFileBudget, remaining),
        });
        if (res.ok && res.mode !== "invalid-report") {
          mode = res.mode;
          if (Array.isArray(res.payload?.sample)) sample = res.payload.sample;
        }
      }
    } else if (assistantExists) {
      aiInvoked = true;
      const res = await invokeAssistantSubprocess({
        assistantPath,
        evidencePath: filePath,
        trustedMode: true,
        disabled: false,
        apiKey: effectiveKey,
        timeoutMs: Math.min(perFileBudget, remaining),
      });
      if (res.ok && res.mode !== "invalid-report") {
        mode = res.mode;
        reason = res.mode === "advisory" ? "ok" : res.mode;
        if (Array.isArray(res.payload?.sample)) sample = res.payload.sample;
        if (Array.isArray(res.payload?.diagnoses)) {
          diagnoses = res.payload.diagnoses;
        }
      } else if (!res.ok) {
        mode = res.mode;
        reason = res.reason;
      } else {
        mode = "insufficient_evidence";
        reason = "legacy_schema_not_yet_supported_by_assistant";
      }
    }

    const entry = {
      schemaVersion: 1,
      suite: "legacy",
      kind: "legacy",
      target: groupObj.id,
      browser: "chromium",
      sourceEvidence: filename,
      startup: validation.stats.startup,
      expected: validation.sanitized.expected,
      passed: validation.sanitized.passed,
      failed: validation.sanitized.failed,
      notRun: validation.stats.not_run,
      state: validation.sanitized.state,
      stage: validation.sanitized.stage,
      code: validation.sanitized.code,
      syntheticDrill: validation.stats.syntheticDrill,
      mode,
      reason,
      ...(sample ? { sample } : {}),
      ...(diagnoses ? { diagnoses } : {}),
      advisoryOnly: true,
    };

    entries.push(entry);
    writeDiagnosisFile(diagnosisOutDir, `diagnosis-legacy-${groupObj.id}.json`, entry, extraCanaries, effectiveKey);
  }

  if (entries.length === 0) {
    entries.push({
      schemaVersion: 1,
      suite: "gate",
      target: "all",
      sourceEvidence: "none",
      startup: "unknown",
      mode: "insufficient_evidence",
      reason: "no_failed_evidence_files_found",
      advisoryOnly: true,
    });
  }

  const report = {
    schemaVersion: 1,
    executionMode: trustedMode ? "trusted-main" : "offline-pr-no-key",
    aiInvoked,
    advisoryOnly: true,
    originalGatePreserved: "failed",
    counts: {
      failedStandard,
      failedLegacy,
      cleanSkipped,
    },
    entries,
  };

  writeDiagnosisFile(diagnosisOutDir, "diagnosis-summary.json", report, extraCanaries, effectiveKey);

  const summaryMd = renderDiagnosisSummary(report);
  const summaryLeaks = scanForSensitiveLeaks(summaryMd, { isEvidence: false, extraCanaries });
  if (summaryLeaks.length > 0) {
    const safeFallback =
      "## Isolated P0 Diagnosis (Advisory Only)\n\n- Summary suppressed due to sensitive pattern safeguard (`invalid-report`). Original gate verdict remains FAILED.\n";
    if (summaryPath) appendFileSync(summaryPath, safeFallback, "utf8");
    return { report, summaryMd: safeFallback, suppressed: true };
  }

  if (summaryPath) {
    appendFileSync(summaryPath, `${summaryMd}\n`, "utf8");
  }

  return { report, summaryMd, suppressed: false };
}

function writeDiagnosisFile(outDir, filename, payload, extraCanaries, apiKey) {
  let serialized = `${JSON.stringify(payload, null, 2)}\n`;
  serialized = scrubSecretString(serialized, apiKey);
  const leaks = scanForSensitiveLeaks(serialized, { isEvidence: true, extraCanaries });
  if (leaks.length > 0) {
    const sanitizedFallback = {
      schemaVersion: 1,
      mode: "invalid-report",
      reason: "output_redacted_sensitive_pattern",
      advisoryOnly: true,
    };
    writeFileSync(join(outDir, filename), `${JSON.stringify(sanitizedFallback, null, 2)}\n`, { mode: 0o600 });
    return;
  }
  writeFileSync(join(outDir, filename), serialized, { mode: 0o600 });
}

async function main() {
  const evidenceInDir = process.env.EVIDENCE_IN_DIR || "";
  const diagnosisOutDir = process.env.DIAGNOSIS_OUT_DIR || "";
  const extraCanaries = parseExtraCanaries(process.env.EXTRA_CANARY_MARKERS);

  if (!evidenceInDir || !diagnosisOutDir) {
    console.log("Isolated P0 diagnosis skipped: EVIDENCE_IN_DIR or DIAGNOSIS_OUT_DIR unavailable.");
    process.exit(0);
  }

  const { summaryMd } = await runIsolatedDiagnosis({
    evidenceInDir,
    diagnosisOutDir,
    assistantPath: process.env.TRUSTED_ASSISTANT_PATH || "",
    repoRoot: process.env.TRUSTED_REPO_ROOT || process.cwd(),
    diagnosisMode: process.env.DIAGNOSIS_MODE === "trusted" ? "trusted" : "offline",
    aiDisabled: process.env.STANDARD_AI === "off" || process.env.STANDARD_AI_DISABLED === "1",
    apiKey: process.env.DIAGNOSIS_MODE === "trusted" ? (process.env.OPENAI_API_KEY || "") : "",
    perFileTimeoutMs: process.env.STANDARD_AI_TIMEOUT_MS,
    totalTimeoutMs: process.env.DIAGNOSIS_TOTAL_TIMEOUT_MS,
    extraCanaries,
    summaryPath: process.env.GITHUB_STEP_SUMMARY || "",
  });

  console.log(summaryMd);
  // Always advisory exit 0; never alter the original deterministic gate verdict.
  process.exit(0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.log("Isolated P0 diagnosis degraded safely (advisory exit 0).");
    process.exit(0);
  });
}
