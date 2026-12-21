import { matrix } from "./standard-matrix.mjs";

export const browsers = ["chromium", "firefox", "webkit"];
export const CASE_IDS = matrix.map(row => row.id);
if (CASE_IDS.length !== 10 || CASE_IDS.length !== new Set(CASE_IDS).size) throw Error("Expected ten distinct case IDs");
const startup = ["executable-missing", "launch-error", "report-unavailable"];
const phases = ["fixture", "publication", "confirmation", "results", "management", "visitor",
  "reply-form", "response", "refusal", "persistence", "cleanup"];
const observations = ["mismatch", "timeout", "exception", "visible", "hidden",
  ...[200, 201, 204, 400, 403, 404, 409, 410, 429, 500, 503].map(n => `http-${n}`)];

export function report(browser, reason) {
  return { schemaVersion: 1, browser, startup: reason ? "failed" : "ok",
    cases: matrix.map(({ id, expected }) => ({
      id, expected, observed: reason ? "unavailable" : expected,
      state: reason ? "not_run" : "pass", retry: 0, evidence: reason || "verified",
    })) };
}

function requireValid(condition) {
  if (!condition) throw Error("Invalid standardized evidence");
}
function shape(value, keys) {
  requireValid(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}

// Treat even a trusted job's artifact as untrusted. Never forward the local row.
export function sanitizeEvidence(value) {
  shape(value, ["schemaVersion", "browser", "startup", "cases"]);
  const { browser, cases } = value;
  requireValid(value.schemaVersion === 1 && browsers.includes(browser) && ["ok", "failed"].includes(value.startup));
  requireValid(Array.isArray(cases) && cases.length === matrix.length);
  const failures = [];
  for (const [i, row] of cases.entries()) {
    shape(row, ["id", "expected", "observed", "state", "retry", "evidence"]);
    const { id, expected } = matrix[i];
    const { observed, state, evidence } = row;
    requireValid(row.id === id && row.retry === 0);
    const injection = (id === "poll-availability" && row.expected === "http-202" && evidence === "publication" && observed === "http-201") ||
      (id === "task-link-only" && row.expected === "hidden" && evidence === "reply-form" && observed === "visible");
    requireValid(row.expected === expected || (state === "fail" && injection));
    if (value.startup === "failed") {
      requireValid(state === "not_run" && observed === "unavailable" && startup.includes(evidence) && cases[0].evidence === evidence);
    } else if (state === "pass") {
      requireValid(observed === expected && evidence === "verified");
      continue;
    } else {
      requireValid(state === "fail" && phases.includes(evidence) && observations.includes(observed));
    }
    failures.push({ id, expected: row.expected, observed, evidence });
  }
  return { browser, failures };
}

export function failure(row, phase, error) {
  const observed = error?.name === "TimeoutError" ? "timeout" :
    error?.code === "ERR_ASSERTION" ? "mismatch" : "exception";
  Object.assign(row, { state: "fail", evidence: phase, observed });
  if (error?.code === "ERR_ASSERTION" && phase === "reply-form" && typeof error.actual === "boolean") {
    row.observed = error.actual ? "visible" : "hidden";
    if (error.expected === false) row.expected = "hidden";
  }
  if (error?.code === "ERR_ASSERTION" && ["publication", "response"].includes(phase) &&
      Number.isInteger(error.actual) && observations.includes(`http-${error.actual}`)) {
    row.observed = `http-${error.actual}`;
    if (phase === "publication" && error.expected === 202 && error.actual === 201) row.expected = "http-202";
  }
}
