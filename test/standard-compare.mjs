import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browsers, sanitizeEvidence } from "./standard-evidence.mjs";

// An optional local cross-check. CI must still require every original process exit.
export function compare(reports) {
  const runs = new Map(browsers.map(browser => [browser, []]));
  const problems = [];
  for (const report of reports) {
    try {
      const { browser, failures } = sanitizeEvidence(report);
      runs.get(browser).push(report);
      if (failures.length) problems.push(`${browser}: ${failures.length} failed or not run`);
    } catch {
      problems.push("Invalid or missing report");
    }
  }
  for (const [browser, pair] of runs) {
    if (pair.length !== 2) problems.push(`${browser}: expected two runs`);
    else if (!isDeepStrictEqual(...pair)) problems.push(`${browser}: disagreement`);
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2).map(file => resolve(file));
  const reports = await Promise.all(files.map(async file => {
    try { return JSON.parse(await readFile(file, "utf8")); }
    catch { return null; }
  }));
  const problems = compare(reports);
  if (new Set(files).size !== files.length) problems.push("Duplicate file argument");
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
  } else console.log(`Three browsers agree across two clean runs each (${reports[0].cases.length} cases per run)`);
}
