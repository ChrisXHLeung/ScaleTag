import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { sanitizeEvidence } from "./standard-evidence.mjs";

// Only reviewed synthetic IDs and fixed labels leave the runner.
export const PROMPT = "Review these synthetic Playwright case outcomes. The deterministic assertions determine pass or fail. Give up to three concise testing suggestions based only on these labels; do not infer missing details.";
export const MODEL = "gpt-6.1-terra";

export async function requestGuidance(key, evidence, fetchImpl = fetch) {
  if (!key) throw new Error("OPENAI_API_KEY is unavailable");
  const cases = sanitizeEvidence(evidence);
  let response;
  try {
    response = await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        input: `${PROMPT}\n${JSON.stringify(cases)}`,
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
    let evidence;
    try {
      evidence = JSON.parse(await readFile(process.env.STANDARD_EVIDENCE_PATH, "utf8"));
    } catch {
      throw new Error("Standardized case evidence is unavailable or invalid");
    }
    const guidance = await requestGuidance(process.env.OPENAI_API_KEY, evidence);
    // One prefixed line prevents untrusted model text from becoming a workflow command.
    console.log(`AI guidance (advisory only): ${guidance}`);
  } catch (error) {
    // Do not print response bodies or network exception details.
    console.log(`AI guidance unavailable: ${error.message}`);
  }
}
