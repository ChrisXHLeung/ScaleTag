import { appendFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { browsers, report, sanitizeEvidence } from "../../test/standard-evidence.mjs";
import { groups, legacyReport, sanitizeLegacy } from "../../test/legacy-evidence.mjs";

const folder = process.env.EVIDENCE_IN_DIR;
const output = process.env.VALIDATED_OUT_DIR;
const entries = [
  ...browsers.map(browser => ({
    name: `standard-${browser}`, validate: sanitizeEvidence,
    matches: row => row.browser === browser, missing: () => report(browser, "report-unavailable"),
  })),
  ...Object.keys(groups).map(group => ({
    name: `legacy-${group}`, validate: sanitizeLegacy,
    matches: row => row.group === group, missing: () => legacyReport(group),
  })),
];

async function checked(path, entry) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 1024 * 1024) throw Error();
    const evidence = JSON.parse(await readFile(path, "utf8"));
    if (!entry.matches(evidence)) throw Error();
    return { evidence, failed: Boolean(entry.validate(evidence).failures.length) };
  } catch {
    return { evidence: entry.missing(), failed: true, unavailable: true };
  }
}

if (process.argv[2] === "--ensure") {
  const entry = entries.find(({ name }) => name === process.env.EVIDENCE_TARGET);
  const path = process.env.STANDARD_EVIDENCE_PATH;
  if (!entry || !path) throw Error("Invalid evidence target");
  const { evidence, unavailable } = await checked(path, entry);
  await mkdir(dirname(path), { recursive: true });
  const replacement = `${path}.validated`;
  await writeFile(replacement, JSON.stringify(evidence), { flag: "wx", mode: 0o600 });
  await rename(replacement, path);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, "sanitized=true\n");
  if (unavailable) process.exitCode = 1;
} else {
  await mkdir(output, { recursive: true });
  let failed = [process.env.STANDARD_JOB_RESULT, process.env.LEGACY_JOB_RESULT].some(value => value !== "success");
  for (const entry of entries) {
    const name = `${entry.name}.json`;
    const result = await checked(join(folder, name), entry);
    await writeFile(join(output, name), JSON.stringify(result.evidence), { mode: 0o600 });
    console.log(`${entry.name}: ${result.unavailable ? "missing or invalid evidence" : result.failed ? "failed" : "passed"}`);
    failed ||= result.failed;
  }
  if (failed) process.exitCode = 1;
}
