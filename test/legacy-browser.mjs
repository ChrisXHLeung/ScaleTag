import assert, { formatEvent } from "./evidence.mjs";
import { run } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { groups, legacyReport, sanitizeLegacy } from "./legacy-evidence.mjs";

const group = process.argv[2];
const path = process.env.STANDARD_EVIDENCE_PATH;
const fault = process.env.LEGACY_FAULT;
process.exitCode = 1;

async function main() {
  if (!path || !Object.hasOwn(groups, group)) return console.error("Missing evidence path or invalid group");
  const save = row => writeFile(path, JSON.stringify(row), { mode: 0o600 });
  await mkdir(dirname(path), { recursive: true });
  await save(legacyReport(group));
  if (fault && !Object.hasOwn(groups, fault)) return console.error("Invalid legacy exercise selector");
  let injected = false;
  if (fault === group) {
    try {
      assert.equal(legacyReport(group).browser, "firefox", "::warning::SYNTHETIC_PRIVATE_MARKER");
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      injected = true;
    }
  }
  // Keep the child isolated. Forward only sanitized evidence lines; never replay raw test output.
  delete process.env.OPENAI_API_KEY;
  delete process.env.LEGACY_FAULT;
  delete process.env.STANDARD_EVIDENCE_PATH;
  const file = fileURLToPath(new URL(`./${group}.browser.mjs`, import.meta.url));
  let summary;
  for await (const event of run({ files: [file], isolation: "process" })) {
    const line = formatEvent(event);
    if (line) console.log(line);
    if (event.type === "test:summary" && !event.data.file) summary = event.data;
  }
  const counts = summary?.counts;
  const finished = counts?.tests === groups[group] && (summary.success || counts.failed > 0);
  const result = legacyReport(group, counts, injected, finished);
  sanitizeLegacy(result);
  await save(result);
  console.log(`Legacy browser: ${JSON.stringify(result)}`);
  if (result.state === "pass") process.exitCode = 0;
}
try { await main(); } catch { console.error("Legacy browser infrastructure failure"); }
