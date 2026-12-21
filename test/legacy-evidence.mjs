import manifest from "./legacy-manifest.json" with { type: "json" };

export const groups = manifest.groups;
const keys = ["schemaVersion", "kind", "browser", "group", "expected", "passed", "failed", "skipped",
  "cancelled", "todo", "state", "stage", "code"];

export function legacyReport(group, counts = {}, injected = false, finished = false) {
  if (!Object.hasOwn(groups, group)) throw Error("Unknown legacy group");
  const expected = groups[group];
  const { passed = 0, failed = 0, skipped = 0, cancelled = 0, todo = 0 } = counts;
  const complete = finished && passed + failed === expected && !skipped && !cancelled && !todo;
  const [state, stage, code] = !complete ? ["fail", "runner", "incomplete"] :
    failed ? ["fail", "suite", "test-failed"] :
    injected ? ["fail", "wrapper", "assertion"] : ["pass", "complete", "verified"];
  return { schemaVersion: 1, kind: "legacy", browser: "chromium", group, expected,
    passed, failed, skipped, cancelled, todo, state, stage, code };
}

export function sanitizeLegacy(row) {
  if (!row || Array.isArray(row) || Object.keys(row).length !== keys.length ||
      !keys.every(key => Object.hasOwn(row, key)) || typeof row.group !== "string" ||
      !Object.hasOwn(groups, row.group) || ![row.passed, row.failed, row.skipped, row.cancelled, row.todo]
        .every(n => Number.isSafeInteger(n) && n >= 0 && n <= groups[row.group]))
    throw Error("Invalid legacy evidence");
  const fixed = legacyReport(row.group, row, row.stage === "wrapper", row.stage !== "runner");
  if (!keys.every(key => fixed[key] === row[key])) throw Error("Invalid legacy evidence");
  return { browser: "chromium", failures: fixed.state === "pass" ? [] : [{
    id: `legacy-${fixed.group}`, expected: "verified", observed: fixed.code, evidence: fixed.stage,
  }] };
}
