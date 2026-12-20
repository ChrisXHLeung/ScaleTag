import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// Deliberately fixed: no logs, fixture contents, repository files, screenshots,
// URLs, environment values, or raw errors are transmitted.
export const FAILURE_PROMPT = "A local synthetic Playwright input-output suite failed. It covers an availability poll with organizer-first results and a link-only task. Give up to three general debugging checks. No tools or code execution.";
export const SUCCESS_PROMPT = "A local synthetic Playwright input-output suite passed. It covers an availability poll with organizer-first results and a link-only task. Give up to three general suggestions for future test coverage. No tools or code execution.";
export const MODEL = "gpt-6.1-terra";

export async function requestGuidance(key, outcome, fetchImpl = fetch) {
  if (!key) throw new Error("OPENAI_API_KEY is unavailable");
  if (outcome !== "success" && outcome !== "failure") throw new Error("Invalid standardized test outcome");
  let response;
  try {
    response = await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        input: outcome === "success" ? SUCCESS_PROMPT : FAILURE_PROMPT,
        max_output_tokens: 400,
        reasoning: { effort: "low" },
        store: false,
      }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new Error("OpenAI request failed or timed out");
  }
  if (!response.ok) throw new Error(`OpenAI request returned HTTP ${response.status}`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("OpenAI returned invalid JSON");
  }
  const text = (Array.isArray(data?.output) ? data.output : [])
    .flatMap(item => Array.isArray(item?.content) ? item.content : [])
    .filter(item => item?.type === "output_text" && typeof item.text === "string")
    .map(item => item.text).join(" ");
  if (data?.status !== "completed" || !text) throw new Error("OpenAI returned incomplete or empty guidance");
  return text.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 2000);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const guidance = await requestGuidance(process.env.OPENAI_API_KEY, process.env.STANDARD_OUTCOME);
    // One prefixed line prevents untrusted model text from becoming a workflow command.
    console.log(`AI guidance (advisory only): ${guidance}`);
  } catch (error) {
    // Do not print response bodies or network exception details.
    console.log(`AI guidance unavailable: ${error.message}`);
  }
}
