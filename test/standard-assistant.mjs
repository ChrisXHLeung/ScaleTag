import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { sanitizeEvidence } from "./standard-evidence.mjs";
import { sanitizeLegacy } from "./legacy-evidence.mjs";

export const MODEL = "gpt-6.1-terra";
export const PROMPT = `Classify each failed synthetic browser check from evidence alone.
Publication requires HTTP 201. Link-only visitors should see the reply form.
Use publication_expectation or reply_expectation only if the observed value matches that contract
and the assertion asks for a different value. Use missing_binary only for explicit missing executable
evidence. Use report_unavailable for missing or invalid gate evidence, without inferring why.
Use timeout only for a timed-out check. Use request_refused for unexpected HTTP 400,
access_denied for 403, resource_missing for 404, state_conflict for 409, throttled for 429,
service_failed for 500 or 503, unexpected_success for 2xx when 4xx was required.
For legacy groups use legacy_assertion for wrapper assertion, legacy_incomplete for an incomplete
runner, and unknown for a suite failure without individual assertion evidence.
Otherwise choose unknown. Return only a JSON array
of cause codes in input order. Do not speculate about infrastructure or application internals.`;

// Only publish pre-reviewed, evidence-checked conclusions; never print arbitrary service text.
const findings = {
  legacy_assertion: "The legacy Chromium wrapper failed its browser expectation before the suite. The original checks passed. Restore the Chromium expectation, clear the exercise flag and rerun this group. No failing product case is identified.",
  legacy_incomplete: "The runner did not establish complete coverage. Check installation, process exit and manifest counts, then rerun this group. Individual case and underlying cause unknown.",
  publication_expectation: "The publication assertion requires 202; the endpoint returned the contracted 201. Restore the 201 expectation and rerun through vote confirmation.",
  reply_expectation: "The visitor assertion requires a hidden reply form; the link-only task correctly shows it. Restore the visible expectation and rerun in a new visitor context.",
  missing_binary: "Playwright could not find the selected executable. Check the configured path, install the matching Playwright browser and rerun launch. Why the file is absent is unknown.",
  report_unavailable: "No valid browser report reached the gate. Check the job status, artifact and report schema, then rerun that engine. Browser launch status and individual outcomes are unknown.",
  timeout: "The check exceeded its deadline. Recheck the named phase locally with the same browser and inspect readiness before changing any timeout. Underlying cause unknown.",
  request_refused: "HTTP 400 interrupted the case. Compare the synthetic fields and consent with the route validator and verify the store is unchanged. The rejected field is unknown.",
  access_denied: "The server refused authorization (403). Check the role, same-origin context and cookie or owner credential setup; rerun the corresponding positive and denied cases. Which check refused access is unknown.",
  resource_missing: "The requested resource was unavailable (404). Verify the fixture created the correct post type and that its route, clock and visibility match the case. The reason for unavailability is unknown.",
  state_conflict: "A state conflict (409) blocked the operation. Compare the persisted starting state with the required transition, then replay it in a fresh context. The conflicting condition is unknown.",
  throttled: "The operation hit a rate limit (429). Verify isolation and elapsed fixture time before repeating near the documented boundary. The specific limiter is unknown.",
  service_failed: "A server-side failure blocked the request. Check local fixture initialization and available capacity, then rerun a single creation and readback. The internal cause is unknown.",
  unexpected_success: "A request in a refusal case succeeded. Identify the exact request, compare the returned status and saved state with the negative case, and rerun with the specified role. Whether the target write occurred is unknown.",
  unknown: "Root cause unknown. Repeat this case in the same browser and compare the indicated phase with its contract and persisted state.",
};

function supported({ id, expected, observed, evidence }) {
  if (evidence === "wrapper") return "legacy_assertion";
  if (evidence === "runner") return "legacy_incomplete";
  if (evidence === "executable-missing") return "missing_binary";
  if (evidence === "report-unavailable") return "report_unavailable";
  if (id === "poll-availability" && expected === "http-202" && observed === "http-201" && evidence === "publication")
    return "publication_expectation";
  if (id === "task-link-only" && expected === "hidden" && observed === "visible" && evidence === "reply-form")
    return "reply_expectation";
  if (observed === "timeout") return "timeout";
  if (evidence === "response") {
    if (/^4\d\d-/.test(expected) && observed.startsWith("http-2")) return "unexpected_success";
    return ({ "http-400": "request_refused", "http-403": "access_denied", "http-404": "resource_missing",
      "http-409": "state_conflict", "http-429": "throttled", "http-500": "service_failed",
      "http-503": "service_failed" })[observed] ?? "unknown";
  }
  return "unknown";
}

export async function diagnose(value, { key, disabled, fetchImpl = fetch } = {}) {
  let sanitized;
  try { sanitized = value?.kind === "legacy" ? sanitizeLegacy(value) : sanitizeEvidence(value); }
  catch { return { mode: "invalid-report" }; }
  const { browser, failures } = sanitized;
  if (!failures.length) return { browser, mode: "clean" };
  // A launch failure has a single shared cause. Bound independent failures per request.
  const sample = failures.slice(0, value.startup === "failed" ? 1 : 12);
  const summary = { browser, affected: failures.length, sample };
  if (disabled || !key) return { ...summary, mode: disabled ? "disabled" : "missing-key" };
  const signal = AbortSignal.timeout(30000);
  try {
    const response = await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, store: false, reasoning: { effort: "low" },
        max_output_tokens: 800, input: `${PROMPT}\n${JSON.stringify({ browser, failures: sample })}` }),
    });
    if (!response.ok) return { ...summary, mode: "service-error" };
    const data = await response.json();
    if (data.status !== "completed") return { ...summary, mode: "incomplete" };
    const texts = data.output.flatMap(item => item.content ?? []).filter(item => item.type === "output_text");
    if (texts.length !== 1 || typeof texts[0].text !== "string") return { ...summary, mode: "invalid-response" };
    const codes = JSON.parse(texts[0].text);
    if (!Array.isArray(codes) || codes.length !== sample.length ||
        codes.some((code, i) => code !== "unknown" && code !== supported(sample[i])))
      return { ...summary, mode: "unsupported-response" };
    return { ...summary, mode: "advisory", diagnoses: codes.map((code, i) =>
      ({ id: sample[i].id, code, finding: findings[code] })) };
  } catch (error) {
    return { ...summary, mode: signal.aborted || error?.name === "TimeoutError" ? "timeout" : "service-error" };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let result = { mode: "invalid-report" };
  try {
    const path = process.env.STANDARD_EVIDENCE_PATH;
    const info = await stat(path);
    if (info.isFile() && info.size <= 1024 * 1024) {
      result = await diagnose(JSON.parse(await readFile(path, "utf8")), {
        key: process.env.OPENAI_API_KEY, disabled: process.env.STANDARD_AI === "off",
      });
    }
  } catch { /* No paths, exception details or untrusted content in output. */ }
  console.log(`Standard diagnostic (advisory only): ${JSON.stringify(result)}`);
}
