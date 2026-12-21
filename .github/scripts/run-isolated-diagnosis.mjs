import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browsers } from "../../test/standard-evidence.mjs";
import { groups } from "../../test/legacy-evidence.mjs";
import { diagnose } from "../../test/standard-assistant.mjs";

const input = process.env.EVIDENCE_IN_DIR;
const output = process.env.DIAGNOSIS_OUT_DIR;
const trusted = process.env.DIAGNOSIS_MODE === "trusted";
const filenames = [...browsers.map(name => `standard-${name}`), ...Object.keys(groups).map(name => `legacy-${name}`)];

try {
  await mkdir(output, { recursive: true });
  for (const name of filenames) {
    let value;
    try {
      const path = join(input, `${name}.json`);
      const info = await lstat(path);
      if (info.isFile() && info.size <= 1024 * 1024) value = JSON.parse(await readFile(path, "utf8"));
    } catch { /* Report the missing input without echoing it. */ }
    if (value && (name.startsWith("legacy-") ? `legacy-${value.group}` : `standard-${value.browser}`) !== name) value = undefined;
    const result = await diagnose(value, {
      disabled: !trusted || process.env.STANDARD_AI === "off",
      key: trusted ? process.env.OPENAI_API_KEY : "",
    });
    if (result.mode === "clean") continue;
    await writeFile(join(output, `diagnosis-${name}.json`),
      JSON.stringify({ schemaVersion: 1, target: name, ...result }), { mode: 0o600 });
    console.log(`${name}: ${result.mode}`);
  }
} catch {
  console.log("Diagnosis unavailable: local report error");
}
