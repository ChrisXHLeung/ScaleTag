import assert from "./evidence.mjs";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const deployScript = join(repoRoot, "deploy/deploy.sh");
const deployWorkflow = join(repoRoot, ".github/workflows/deploy.yml");
const nginxConfig = join(repoRoot, "deploy/nginx.conf");
const composeFile = join(repoRoot, "compose.ha.yaml");

const OLD_SHA = "1".repeat(40);
const NEW_SHA = "2".repeat(40);
const IMAGE_REPO = "chrisxhleung/scaletag";
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_C = "c".repeat(64);
const KEY_D = "d".repeat(64);
const KEY_MIXED = "AbCdEf0123456789".repeat(4);
const KEY_MIXED_LOWER = KEY_MIXED.toLowerCase();

function createHarness({
  remoteMain = NEW_SHA,
  backupInstalled = false,
  failApp2Revision = "",
  initialState = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "scaletag-deploy-test-"));
  const binDir = join(root, "bin");
  const releaseDir = join(root, "ScaleTag/release");
  const dataDir = join(root, "ScaleTag/data");
  const backupDir = join(root, "ScaleTag/backups");
  const envFile = join(root, "etc/scaletag-fresh/scaletag.env");
  const lockFile = join(root, "run/lock/scaletag-pipeline.lock");
  const stateFile = join(root, "state.json");
  const logFile = join(root, "calls.jsonl");

  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    stateFile,
    JSON.stringify(
      initialState ?? {
        containers: {},
        pulled: [],
        tagged: [],
        ingressRevision: "",
      },
    ),
  );
  writeFileSync(logFile, "");

  const writeShim = (name, source) => {
    const filePath = join(binDir, name);
    writeFileSync(filePath, source);
    chmodSync(filePath, 0o755);
  };

  writeShim(
    "git",
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "ls-remote" ]]; then
  printf '%s\\trefs/heads/main\\n' ${JSON.stringify(remoteMain)}
  exit 0
fi
echo "Unexpected git args: $*" >&2
exit 1
`,
  );

  writeShim(
    "systemctl",
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: "systemctl", args }) + "\\n");
if (args[0] === "list-unit-files" && args[1] === "scaletag-backup.service") {
  if (${backupInstalled ? "true" : "false"}) {
    process.stdout.write("UNIT FILE                STATE   PRESET\\n");
    process.stdout.write("scaletag-backup.service  static  -\\n\\n");
    process.stdout.write("1 unit files listed.\\n");
    process.exit(0);
  }
  process.stdout.write("UNIT FILE STATE PRESET\\n\\n0 unit files listed.\\n");
  process.exit(1);
}
if (args[0] === "start" && args[1] === "scaletag-backup.service") {
  process.exit(0);
}
process.stderr.write("Unexpected systemctl args: " + args.join(" ") + "\\n");
process.exit(1);
`,
  );

  writeShim(
    "curl",
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const url = args.at(-1) || "";
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: "curl", url, ingressRevision: state.ingressRevision }) + "\\n");
if (!state.ingressRevision) {
  process.exit(7);
}
process.stdout.write(JSON.stringify({ status: "ok", revision: state.ingressRevision }));
`,
  );

  writeShim(
    "docker",
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(stateFile)};
const failApp2Rev = ${JSON.stringify(failApp2Revision)};
const state = JSON.parse(readFileSync(statePath, "utf8"));
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const log = (extra = {}) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd: "docker", args, ...extra }) + "\\n");

const sub = args[0];
if (sub === "ps") {
  log();
  let service = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--filter" && args[i + 1]?.startsWith("label=com.docker.compose.service=")) {
      service = args[i + 1].slice("label=com.docker.compose.service=".length);
    }
  }
  const c = state.containers[service];
  if (c?.running) process.stdout.write(c.id + "\\n");
  process.exit(0);
}
if (sub === "inspect") {
  log();
  const fmt = args[args.indexOf("--format") + 1];
  const id = args.at(-1);
  const c = Object.values(state.containers).find((item) => item.id === id);
  if (!c) process.exit(1);
  if (fmt.includes(".Config.Env")) {
    process.stdout.write("APP_REVISION=" + c.revision + "\\n");
  } else if (fmt === "{{.Image}}") {
    process.stdout.write(c.image + "\\n");
  }
  process.exit(0);
}
if (sub === "pull") {
  log();
  const img = args.at(-1);
  state.pulled.push(img);
  save();
  process.exit(0);
}
if (sub === "image" && args[1] === "inspect") {
  log();
  process.exit(state.pulled.includes(args[2]) ? 0 : 1);
}
if (sub === "tag") {
  log();
  state.tagged.push([args[1], args[2]]);
  save();
  process.exit(0);
}
if (sub === "exec") {
  const id = args[1];
  const expectedRev = args.at(-2);
  const slot = args.at(-1);
  const c = state.containers[slot];
  const ok = Boolean(c && c.running && c.id === id && c.revision === expectedRev && !(slot === "app2" && expectedRev === failApp2Rev));
  log({ slot, expectedRev, ok });
  process.exit(ok ? 0 : 1);
}
if (sub === "compose") {
  const fIdx = args.indexOf("-f");
  const composePath = fIdx >= 0 ? args[fIdx + 1] : "";
  const envIdx = args.indexOf("--env-file");
  const envPath = envIdx >= 0 ? args[envIdx + 1] : "";
  let envFileKey = "";
  try {
    if (envPath) {
      const m = readFileSync(envPath, "utf8").match(/^SCALETAG_ENCRYPTION_KEY=(.*)$/m);
      if (m) envFileKey = m[1].trim();
    }
  } catch {}
  const upIdx = args.indexOf("up");
  const downIdx = args.indexOf("down");
  log({
    composePath,
    envPath,
    envFileKey,
    hasEnvKeyInProcess: Boolean(process.env.SCALETAG_ENCRYPTION_KEY),
    APP1_IMAGE: process.env.APP1_IMAGE || "",
    APP2_IMAGE: process.env.APP2_IMAGE || "",
    APP1_REVISION: process.env.APP1_REVISION || "",
    APP2_REVISION: process.env.APP2_REVISION || "",
  });
  if (downIdx >= 0) {
    state.containers = {};
    state.ingressRevision = "";
    if (args.includes("--volumes") || args.includes("-v")) {
      state.volumesWiped = (state.volumesWiped ?? 0) + 1;
    }
    save();
    process.exit(0);
  }
  if (upIdx >= 0) {
    const target = args.at(-1);
    if (target === "app1") {
      state.containers.app1 = {
        id: "ctr-app1-" + process.env.APP1_REVISION.slice(0, 7),
        image: process.env.APP1_IMAGE,
        revision: process.env.APP1_REVISION,
        running: true,
      };
      state.ingressRevision = process.env.APP1_REVISION;
    } else if (target === "app2") {
      state.containers.app2 = {
        id: "ctr-app2-" + process.env.APP2_REVISION.slice(0, 7),
        image: process.env.APP2_IMAGE,
        revision: process.env.APP2_REVISION,
        running: true,
      };
    } else if (target === "ingress") {
      const recreates = (state.containers.ingress?.recreates ?? 0) + 1;
      state.containers.ingress = {
        id: "ctr-ingress-" + recreates,
        recreates,
        running: true,
      };
    } else {
      state.containers.app1 = {
        id: "ctr-app1-" + process.env.APP1_REVISION.slice(0, 7),
        image: process.env.APP1_IMAGE,
        revision: process.env.APP1_REVISION,
        running: true,
      };
      state.containers.app2 = {
        id: "ctr-app2-" + process.env.APP2_REVISION.slice(0, 7),
        image: process.env.APP2_IMAGE,
        revision: process.env.APP2_REVISION,
        running: true,
      };
      state.ingressRevision = process.env.APP1_REVISION;
    }
    save();
    process.exit(0);
  }
  if (args.includes("ps")) {
    process.exit(0);
  }
}
process.stderr.write("Unexpected docker args: " + args.join(" ") + "\\n");
process.exit(1);
`,
  );

  const runDeploy = (args, extraEnv = {}) => {
    const env = {
      ...process.env,
      SCALETAG_DEPLOY_TEST_MODE: "1",
      SCALETAG_TEST_PATH: binDir,
      SCALETAG_TEST_LOCK_FILE: lockFile,
      SCALETAG_TEST_RELEASE_DIR: releaseDir,
      SCALETAG_TEST_ENV_FILE: envFile,
      SCALETAG_TEST_BACKUP_DIR: backupDir,
      SCALETAG_TEST_REPO: "https://example.invalid/ScaleTag.git",
      SCALETAG_TEST_SLEEP_SECONDS: "0",
      SCALETAG_TEST_POLL_SLEEP: "0",
      ...extraEnv,
    };
    delete env.SCALETAG_ENCRYPTION_KEY;
    delete env.SCALETAG_ENCRYPTION_KEY_FILE;
    delete env.DEPLOY_PUBLIC_ORIGIN;
    if ("SCALETAG_ENCRYPTION_KEY" in extraEnv) {
      env.SCALETAG_ENCRYPTION_KEY = extraEnv.SCALETAG_ENCRYPTION_KEY;
    }
    if ("SCALETAG_ENCRYPTION_KEY_FILE" in extraEnv) {
      env.SCALETAG_ENCRYPTION_KEY_FILE = extraEnv.SCALETAG_ENCRYPTION_KEY_FILE;
    }
    if ("DEPLOY_PUBLIC_ORIGIN" in extraEnv) {
      env.DEPLOY_PUBLIC_ORIGIN = extraEnv.DEPLOY_PUBLIC_ORIGIN;
    }
    return spawnSync("bash", [deployScript, ...args], {
      encoding: "utf8",
      env,
    });
  };

  const writeKeyFile = (key, filename = "encryption.key") => {
    const keyPath = join(root, filename);
    writeFileSync(keyPath, `${key}\n`, { mode: 0o600 });
    return keyPath;
  };

  const readCalls = () =>
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));

  const cleanup = () => rmSync(root, { recursive: true, force: true });

  return { root, releaseDir, dataDir, backupDir, envFile, writeKeyFile, runDeploy, readCalls, readState, cleanup };
}

test("deploy.yml keeps only the primary ocihost job (no deploy-jp), protects SCALETAG_ENCRYPTION_KEY via 0600 temp file, and deploy.sh defaults to https://scaletag.top without JP migration", () => {
  const syntax = spawnSync("bash", ["-n", deployScript], { encoding: "utf8" });
  assert.public.equal(syntax.status, 0, syntax.stderr);

  const script = readFileSync(deployScript, "utf8");
  assert.match(script, /public_origin=\$\{positional_args\[2\]:-\$\{DEPLOY_PUBLIC_ORIGIN:-https:\/\/scaletag\.top\}\}/);
  assert.doesNotMatch(script, /asia\.scaletag\.top/);
  assert.doesNotMatch(script, /jp\.scaletag\.top/);

  const workflow = readFileSync(deployWorkflow, "utf8");
  assert.match(workflow, /^  deploy:\s*$/m);
  assert.match(workflow, /runs-on:\s*\[self-hosted,\s*ocihost\]/);
  assert.doesNotMatch(workflow, /^  deploy-jp:\s*$/m);
  assert.doesNotMatch(workflow, /\bdeploy-jp\b/);
  assert.doesNotMatch(workflow, /\bocijphost\b/);
  assert.doesNotMatch(workflow, /asia\.scaletag\.top/);
  assert.doesNotMatch(workflow, /\bSUDO_PASS_JP\b/);

  const deployStart = workflow.indexOf("  deploy:");
  assert.ok(deployStart >= 0);
  const deploySection = workflow.slice(deployStart);
  assert.doesNotMatch(
    deploySection.slice("  deploy:".length),
    /^  [a-zA-Z0-9_-]+:\s*$/m,
    "deploy.yml must define only the primary deploy job",
  );

  assert.match(deploySection, /DEPLOY_PUBLIC_ORIGIN:\s*https:\/\/scaletag\.top/);
  assert.match(deploySection, /SUDO_PASS:\s*\$\{\{\s*secrets\.SUDO_PASS\s*\}\}/);
  assert.match(
    deploySection,
    /SCALETAG_ENCRYPTION_KEY:\s*\$\{\{\s*secrets\.SCALETAG_ENCRYPTION_KEY\s*\}\}/,
    "deploy must wire secrets.SCALETAG_ENCRYPTION_KEY",
  );
  assert.match(deploySection, /\^\[a-fA-F0-9\]\{64\}\$/, "deploy must validate 64-hex key format");
  assert.match(deploySection, /::error::.*SCALETAG_ENCRYPTION_KEY/, "deploy must fail with ::error:: on invalid/missing key");
  assert.match(deploySection, /umask 077 && mktemp "\$\{RUNNER_TEMP:-\/tmp\}\//, "deploy must create key file under umask 077");
  assert.match(deploySection, /chmod 0600 "\$KEY_FILE"/, "deploy must enforce 0600 on key file");
  assert.match(deploySection, /trap .*rm -f -- "\$KEY_FILE".* EXIT/, "deploy must unconditionally clean up key file on EXIT");
  assert.match(
    deploySection,
    /"\$GITHUB_WORKSPACE\/deploy\/deploy\.sh"\s+"\$DEPLOY_REVISION"\s+"\$DEPLOY_IMAGE"\s+"\$DEPLOY_PUBLIC_ORIGIN"\s+--encryption-key-file\s+"\$KEY_FILE"/,
    'deploy must pass --encryption-key-file "$KEY_FILE"',
  );
  assert.equal(
    /deploy\.sh[^\n]*SCALETAG_ENCRYPTION_KEY/.test(deploySection),
    false,
    "deploy must never pass SCALETAG_ENCRYPTION_KEY on the CLI",
  );
});

test("deploy.sh enforces root unless SCALETAG_DEPLOY_TEST_MODE=1 is set by non-root test runner", () => {
  if (process.getuid?.() === 0) return;
  const result = spawnSync("bash", [deployScript, NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`], {
    encoding: "utf8",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
  });
  assert.public.equal(result.status, 1);
  assert.match(result.stderr, /Root required/);
});

test("deploy.sh bootstraps a fresh host with default https://scaletag.top origin and exact supplied key (never random, never logged)", () => {
  const h = createHarness({ remoteMain: NEW_SHA, backupInstalled: false });
  try {
    const keyFile = h.writeKeyFile(KEY_MIXED);
    const result = h.runDeploy([
      "--encryption-key-file",
      keyFile,
      NEW_SHA,
      `${IMAGE_REPO}:${NEW_SHA}`,
    ]);
    assert.public.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Created initial environment file/);
    assert.match(result.stdout, /Skipping pre-deployment backup/);
    assert.match(result.stdout, new RegExp(`Bootstrapped and deployed ${NEW_SHA}`));

    const composeTarget = join(h.releaseDir, "compose.ha.yaml");
    const nginxTarget = join(h.releaseDir, "deploy/nginx.conf");
    assert.equal(readFileSync(composeTarget, "utf8"), readFileSync(join(repoRoot, "compose.ha.yaml"), "utf8"));
    assert.equal(readFileSync(nginxTarget, "utf8"), readFileSync(join(repoRoot, "deploy/nginx.conf"), "utf8"));
    assert.equal(statSync(composeTarget).mode & 0o777, 0o644);
    assert.equal(statSync(nginxTarget).mode & 0o777, 0o644);

    assert.equal(statSync(join(h.root, "etc/scaletag-fresh")).mode & 0o777, 0o700);
    assert.equal(statSync(h.envFile).mode & 0o777, 0o600);

    const envLines = readFileSync(h.envFile, "utf8").trim().split("\n");
    const envMap = Object.fromEntries(envLines.map((line) => line.split("=")));
    assert.deepEqual(Object.keys(envMap), [
      "PUBLIC_ORIGIN",
      "SCALETAG_PORT",
      "SCALETAG_ENCRYPTION_KEY",
      "SCALETAG_UID",
      "SCALETAG_GID",
    ]);
    assert.public.equal(envMap.PUBLIC_ORIGIN, "https://scaletag.top");
    assert.public.equal(envMap.SCALETAG_PORT, "3000");
    assert.equal(envMap.SCALETAG_ENCRYPTION_KEY, KEY_MIXED_LOWER);
    assert.public.equal(envMap.SCALETAG_UID, "1000");
    assert.public.equal(envMap.SCALETAG_GID, "1000");
    assert.equal((result.stdout + result.stderr).includes(KEY_MIXED), false);
    assert.equal((result.stdout + result.stderr).includes(KEY_MIXED_LOWER), false);

    const calls = h.readCalls();
    assert.public.equal(
      calls.some((c) => c.cmd === "systemctl" && c.args[0] === "start"),
      false,
    );
    assert.equal(
      calls.some((c) => c.cmd === "docker" && JSON.stringify(c.args).toLowerCase().includes(KEY_MIXED_LOWER)),
      false,
    );
    const composeUp = calls.find((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.includes("up"));
    assert.ok(composeUp);
    assert.public.deepEqual(composeUp.args.slice(-2), ["up", "-d"]);
    assert.public.equal(calls.some((c) => c.cmd === "docker" && c.args[0] === "exec" && c.slot === "app1" && c.ok), true);
    assert.public.equal(calls.some((c) => c.cmd === "docker" && c.args[0] === "exec" && c.slot === "app2" && c.ok), true);
    assert.public.equal(calls.some((c) => c.cmd === "curl" && c.ingressRevision === NEW_SHA), true);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh never overwrites existing scaletag.env and reports already deployed when both slots and key match", () => {
  const existingEnv =
    "PUBLIC_ORIGIN=https://ca.example.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=" +
    KEY_A +
    "\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n";
  const h = createHarness({
    remoteMain: NEW_SHA,
    initialState: {
      containers: {
        app1: { id: "ctr-app1", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
        app2: { id: "ctr-app2", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: NEW_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
    const keyFile = h.writeKeyFile(KEY_A.toUpperCase());

    const result = h.runDeploy([
      NEW_SHA,
      `${IMAGE_REPO}:${NEW_SHA}`,
      "https://scaletag.top",
      "--encryption-key-file",
      keyFile,
    ]);
    assert.public.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Already deployed ${NEW_SHA}`));
    assert.equal(readFileSync(h.envFile, "utf8"), existingEnv);
    assert.public.equal(h.readCalls().some((c) => c.cmd === "docker" && c.args[0] === "pull"), false);
    assert.public.equal(h.readCalls().some((c) => c.cmd === "docker" && c.args.includes("down")), false);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh runs backup and app2 -> app1 rolling update with zero wipe when key matches on existing host", () => {
  const h = createHarness({
    remoteMain: NEW_SHA,
    backupInstalled: true,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: OLD_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    mkdirSync(h.dataDir, { recursive: true });
    mkdirSync(h.backupDir, { recursive: true });
    writeFileSync(join(h.dataDir, "scaletag.sqlite"), "keep-data");
    writeFileSync(join(h.backupDir, "scaletag-data-20260101.aes.json"), "keep-backup");

    const existingEnv =
      `PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=${KEY_B}\n` +
      `SCALETAG_DATA_SOURCE=${h.dataDir}\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n`;
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });

    const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`], {
      SCALETAG_ENCRYPTION_KEY: KEY_B.toUpperCase(),
    });
    assert.public.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Running pre-deployment backup/);
    assert.match(result.stdout, new RegExp(`Deployed ${NEW_SHA}`));
    assert.equal(readFileSync(h.envFile, "utf8"), existingEnv);
    assert.public.equal(readFileSync(join(h.dataDir, "scaletag.sqlite"), "utf8"), "keep-data");
    assert.public.equal(readFileSync(join(h.backupDir, "scaletag-data-20260101.aes.json"), "utf8"), "keep-backup");

    const calls = h.readCalls();
    assert.public.equal(calls.some((c) => c.cmd === "docker" && c.args.includes("down")), false);
    const startIdx = calls.findIndex((c) => c.cmd === "systemctl" && c.args[0] === "start");
    const app2Idx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.at(-1) === "app2");
    const app1Idx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.at(-1) === "app1");
    assert.ok(startIdx >= 0 && app2Idx > startIdx && app1Idx > app2Idx);
    assert.equal(h.readState().ingressRevision, NEW_SHA);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh rolls back app2 and app1 to previous revisions when app2 readiness fails", () => {
  const existingEnv =
    "PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=" +
    KEY_C +
    "\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n";
  const h = createHarness({
    remoteMain: NEW_SHA,
    backupInstalled: false,
    failApp2Revision: NEW_SHA,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: OLD_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
    const keyFile = h.writeKeyFile(KEY_C);

    const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "https://scaletag.top", "--encryption-key-file", keyFile]);
    assert.public.equal(result.status, 1);
    assert.match(result.stderr, /Deployment failed; restoring previous images/);
    assert.match(result.stderr, /Previous images restored/);
    assert.equal(h.readState().containers.app1.revision, OLD_SHA);
    assert.equal(h.readState().containers.app2.revision, OLD_SHA);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh rejects missing or invalid encryption key fast without touching existing env or containers", () => {
  const existingEnv =
    "PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=" +
    KEY_A +
    "\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n";
  const h = createHarness({
    remoteMain: NEW_SHA,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: OLD_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });

    // 1. Missing key entirely
    const missing = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`]);
    assert.public.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing required SCALETAG_ENCRYPTION_KEY/);

    // 2. Non-existent key file
    const noFile = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "--encryption-key-file", join(h.root, "missing.key")]);
    assert.public.equal(noFile.status, 1);
    assert.match(noFile.stderr, /Encryption key file not found or unreadable/);

    // 3. Invalid key (wrong length)
    const badShortFile = h.writeKeyFile("deadbeef", "short.key");
    const shortRes = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "--encryption-key-file", badShortFile]);
    assert.public.equal(shortRes.status, 1);
    assert.match(shortRes.stderr, /Invalid SCALETAG_ENCRYPTION_KEY/);
    assert.public.equal((shortRes.stdout + shortRes.stderr).includes("deadbeef"), false);

    // 4. Invalid key (non-hex characters)
    const badChars = "g".repeat(64);
    const badCharsRes = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`], {
      SCALETAG_ENCRYPTION_KEY: badChars,
    });
    assert.public.equal(badCharsRes.status, 1);
    assert.match(badCharsRes.stderr, /Invalid SCALETAG_ENCRYPTION_KEY/);
    assert.public.equal((badCharsRes.stdout + badCharsRes.stderr).includes(badChars), false);

    // Existing env and containers completely untouched, zero docker/systemctl calls
    assert.equal(readFileSync(h.envFile, "utf8"), existingEnv);
    assert.public.equal(h.readCalls().length, 0);
    assert.equal(h.readState().containers.app1.revision, OLD_SHA);
    assert.equal(h.readState().containers.app2.revision, OLD_SHA);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh wipes volumes, host data dir, and stale backups, updates env atomically, and re-bootstraps when key changes even on same revision", () => {
  const h = createHarness({
    remoteMain: NEW_SHA,
    backupInstalled: true,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: NEW_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    mkdirSync(join(h.dataDir, "nested"), { recursive: true });
    mkdirSync(h.backupDir, { recursive: true });

    // Seed old data dir (regular files, hidden files, nested subdir)
    writeFileSync(join(h.dataDir, "scaletag.sqlite"), "old-encrypted-db");
    writeFileSync(join(h.dataDir, "scaletag.sqlite-wal"), "old-wal");
    writeFileSync(join(h.dataDir, ".hidden-marker"), "old-hidden");
    writeFileSync(join(h.dataDir, "nested/secrex.sqlite"), "old-secrex");

    // Seed stale backups + unrelated file that must survive
    writeFileSync(join(h.backupDir, "scaletag-data-20260101.aes.json"), "stale-aes");
    writeFileSync(join(h.backupDir, "scaletag-data-20260101.tar.gz"), "stale-tar");
    writeFileSync(join(h.backupDir, "scaletag-pre-encryption-20260101.aes.json"), "stale-pre");
    writeFileSync(join(h.backupDir, "unrelated.txt"), "preserve-me");

    const existingEnv =
      `PUBLIC_ORIGIN=https://scaletag.top\n` +
      `SCALETAG_PORT=3000\n` +
      `SCALETAG_ENCRYPTION_KEY=${KEY_A}\n` +
      `SCALETAG_DATA_SOURCE=${h.dataDir}\n` +
      `SCALETAG_UID=1000\n` +
      `SCALETAG_GID=1000\n` +
      `CUSTOM_SETTING=keep-value\n`;
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });

    const keyFile = h.writeKeyFile(KEY_MIXED);
    const result = h.runDeploy([
      NEW_SHA,
      `${IMAGE_REPO}:${NEW_SHA}`,
      "https://scaletag.top",
      "--encryption-key-file",
      keyFile,
    ]);
    assert.public.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SCALETAG_ENCRYPTION_KEY changed.*wiping existing data/);
    assert.match(result.stdout, /Skipping pre-deployment backup/);
    assert.match(result.stdout, new RegExp(`Bootstrapped and deployed ${NEW_SHA}`));

    // Never leak old or new key
    const combinedOutput = result.stdout + result.stderr;
    assert.equal(combinedOutput.includes(KEY_A), false);
    assert.equal(combinedOutput.includes(KEY_MIXED), false);
    assert.equal(combinedOutput.includes(KEY_MIXED_LOWER), false);

    // Env file atomically updated with 0600, preserving all other entries
    assert.equal(statSync(h.envFile).mode & 0o777, 0o600);
    const updatedEnv = readFileSync(h.envFile, "utf8");
    assert.equal(
      updatedEnv,
      `PUBLIC_ORIGIN=https://scaletag.top\n` +
        `SCALETAG_PORT=3000\n` +
        `SCALETAG_ENCRYPTION_KEY=${KEY_MIXED_LOWER}\n` +
        `SCALETAG_DATA_SOURCE=${h.dataDir}\n` +
        `SCALETAG_UID=1000\n` +
        `SCALETAG_GID=1000\n` +
        `CUSTOM_SETTING=keep-value\n`,
    );

    // Host data dir preserved, contents wiped
    assert.public.equal(existsSync(h.dataDir), true);
    assert.public.equal(existsSync(join(h.dataDir, "scaletag.sqlite")), false);
    assert.public.equal(existsSync(join(h.dataDir, "scaletag.sqlite-wal")), false);
    assert.public.equal(existsSync(join(h.dataDir, ".hidden-marker")), false);
    assert.public.equal(existsSync(join(h.dataDir, "nested")), false);

    // Stale backups wiped, unrelated file preserved
    assert.public.equal(existsSync(join(h.backupDir, "scaletag-data-20260101.aes.json")), false);
    assert.public.equal(existsSync(join(h.backupDir, "scaletag-data-20260101.tar.gz")), false);
    assert.equal(existsSync(join(h.backupDir, "scaletag-pre-encryption-20260101.aes.json")), false);
    assert.public.equal(readFileSync(join(h.backupDir, "unrelated.txt"), "utf8"), "preserve-me");

    // Verify call ordering and skipped backup
    const calls = h.readCalls();
    assert.public.equal(calls.some((c) => c.cmd === "systemctl" && c.args[0] === "start"), false);
    const pullIdx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "pull");
    const downIdx = calls.findIndex(
      (c) =>
        c.cmd === "docker" &&
        c.args[0] === "compose" &&
        c.args.includes("down") &&
        c.args.includes("--volumes") &&
        c.args.includes("--remove-orphans"),
    );
    const upIdx = calls.findIndex(
      (c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.slice(-2).join(" ") === "up -d",
    );
    assert.ok(pullIdx >= 0 && downIdx > pullIdx && upIdx > downIdx);
    // At compose up -d, envFile already has the new key
    assert.equal(calls[upIdx].envFileKey, KEY_MIXED_LOWER);
    assert.public.equal(h.readState().volumesWiped, 1);
    assert.equal(h.readState().containers.app1.revision, NEW_SHA);
    assert.equal(h.readState().containers.app2.revision, NEW_SHA);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh treats missing SCALETAG_ENCRYPTION_KEY in existing env file as a key change, wipes named volume, and appends key", () => {
  const h = createHarness({
    remoteMain: NEW_SHA,
    backupInstalled: true,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: NEW_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    const existingEnv = "PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n";
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });

    const keyFile = h.writeKeyFile(KEY_B);
    const result = h.runDeploy([
      NEW_SHA,
      `${IMAGE_REPO}:${NEW_SHA}`,
      "https://scaletag.top",
      `--encryption-key-file=${keyFile}`,
    ]);
    assert.public.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SCALETAG_ENCRYPTION_KEY changed.*wiping existing data/);

    const updatedEnv = readFileSync(h.envFile, "utf8");
    assert.equal(
      updatedEnv,
      `PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_UID=1000\nSCALETAG_GID=1000\nSCALETAG_ENCRYPTION_KEY=${KEY_B}\n`,
    );

    const calls = h.readCalls();
    const downCall = calls.find((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.includes("down"));
    assert.ok(downCall);
    assert.equal(downCall.hasEnvKeyInProcess, true);
    assert.public.equal(h.readState().volumesWiped, 1);
  } finally {
    h.cleanup();
  }
});

test("deploy.sh rejects invalid revision, invalid image, stale revision, and non-https origin before creating scaletag.env", () => {
  const h = createHarness({ remoteMain: NEW_SHA });
  try {
    const keyFile = h.writeKeyFile(KEY_A);
    assert.public.equal(h.runDeploy(["not-a-sha", `${IMAGE_REPO}:${NEW_SHA}`, "--encryption-key-file", keyFile]).status, 1);
    assert.public.equal(h.runDeploy([NEW_SHA, "invalid_image", "--encryption-key-file", keyFile]).status, 1);
    assert.public.equal(h.runDeploy([OLD_SHA, `${IMAGE_REPO}:${OLD_SHA}`, "--encryption-key-file", keyFile]).status, 1);
    assert.public.equal(
      h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "http://scaletag.top", "--encryption-key-file", keyFile]).status,
      1,
    );
    assert.public.equal(existsSync(h.envFile), false);
  } finally {
    h.cleanup();
  }
});

function extractBraceBlock(source, headerRegex) {
  const match = headerRegex.exec(source);
  assert.ok(match, `Missing block matching ${headerRegex}`);
  const openBraceIdx = source.indexOf("{", match.index);
  assert.ok(openBraceIdx >= 0, `Missing opening brace for ${headerRegex}`);
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        return { start: match.index, end: i + 1, body: source.slice(openBraceIdx + 1, i) };
      }
    }
  }
  assert.fail(`Unbalanced braces in block ${headerRegex}`);
}

test("deploy/nginx.conf blocks public/proxied /readyz and /healthz requests while allowing local probes", () => {
  const conf = readFileSync(nginxConfig, "utf8");
  const strippedComments = conf.replace(/#[^\n]*/g, "");

  let braceDepth = 0;
  for (const ch of strippedComments) {
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth--;
    assert.ok(braceDepth >= 0, "Unexpected closing brace in nginx.conf");
  }
  assert.public.equal(braceDepth, 0, "Unbalanced braces in nginx.conf");

  assert.public.equal(/\bif\s*\([^)]*\|\|[^)]*\)/.test(strippedComments), false, "nginx if does not support ||");

  const serverBlock = extractBraceBlock(strippedComments, /\bserver\s*\{/);
  const probeLocation = /location\s+(~\*?)\s+(\^\/\(healthz\|readyz\|api\/stats\)\(\/\|\$\))\s*\{/;
  const probeLocMatch = probeLocation.exec(serverBlock.body);
  assert.ok(probeLocMatch, "Missing probe regex location block inside server {}");
  const probeBlock = extractBraceBlock(serverBlock.body, probeLocation);
  const fallbackLocIdx = serverBlock.body.search(/location\s+\/\s*\{/);
  assert.ok(fallbackLocIdx > probeBlock.end, "Probe location block must appear before location /");

  const block = probeBlock.body;
  assert.match(block, /set\s+\$block_probe\s+0\s*;/);
  assert.match(block, /if\s*\(\s*\$http_cf_connecting_ip\s*!=\s*""\s*\)\s*\{\s*set\s+\$block_probe\s+1\s*;\s*\}/);
  assert.match(block, /if\s*\(\s*\$http_cf_ray\s*!=\s*""\s*\)\s*\{\s*set\s+\$block_probe\s+1\s*;\s*\}/);
  assert.match(block, /if\s*\(\s*\$http_x_forwarded_for\s*!=\s*""\s*\)\s*\{\s*set\s+\$block_probe\s+1\s*;\s*\}/);
  assert.match(block, /if\s*\(\s*\$http_forwarded\s*!=\s*""\s*\)\s*\{\s*set\s+\$block_probe\s+1\s*;\s*\}/);
  assert.match(
    block,
    /if\s*\(\s*\$host\s+!~\*\s+\^\(127\\\.0\\\.0\\\.1\|localhost\|ingress\)\(:?\[0-9\]\+\)\?\$\s*\)\s*\{\s*set\s+\$block_probe\s+1\s*;\s*\}/,
  );
  assert.match(block, /if\s*\(\s*\$block_probe\s*=\s*1\s*\)\s*\{\s*return\s+404\s*;\s*\}/);
  assert.match(block, /proxy_pass\s+http:\/\/scaletag\s*;/);
  assert.match(block, /proxy_http_version\s+1\.1\s*;/);
  assert.match(block, /proxy_set_header\s+Connection\s+""\s*;/);
  assert.match(block, /proxy_set_header\s+Host\s+\$http_host\s*;/);
  assert.match(block, /proxy_set_header\s+X-ScaleTag-Local-Stats\s+1\s*;/);
  assert.match(serverBlock.body.slice(fallbackLocIdx), /proxy_set_header\s+X-ScaleTag-Local-Stats\s+""\s*;/);
  assert.match(block, /proxy_cache\s+off\s*;/);

  const locFlags = probeLocMatch[1] === "~*" ? "i" : "";
  const locRegex = new RegExp(probeLocMatch[2], locFlags);
  const hostMatch = /\$host\s+!~\*\s+(\S+)\s*\)/.exec(block);
  assert.ok(hostMatch);
  const hostRegex = new RegExp(hostMatch[1], "i");
  const headerVars = [...block.matchAll(/\$http_([a-z0-9_]+)\s*!=\s*""/g)].map((m) => m[1]);
  assert.public.deepEqual(headerVars.sort(), ["cf_connecting_ip", "cf_ray", "forwarded", "x_forwarded_for"]);

  const evaluateNginx = (path, headers = {}) => {
    if (!locRegex.test(path)) return "location_slash";
    const normHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase().replace(/-/g, "_"), v]),
    );
    let blockProbe = 0;
    for (const hVar of headerVars) {
      if ((normHeaders[hVar] ?? "") !== "") blockProbe = 1;
    }
    const rawHost = normHeaders.host ?? "";
    const nginxHost = rawHost.replace(/:\d+$/, "");
    if (!hostRegex.test(rawHost) || !hostRegex.test(nginxHost)) blockProbe = 1;
    return blockProbe === 1 ? 404 : "proxy";
  };

  for (const path of ["/readyz", "/healthz", "/readyz/", "/healthz/live", "/READYZ", "/Healthz", "/api/stats", "/API/Stats/"]) {
    assert.public.equal(evaluateNginx(path, { Host: "scaletag.top" }), 404, `public Host must block ${path}`);
    assert.public.equal(evaluateNginx(path, { Host: "www.scaletag.top" }), 404, `www Host must block ${path}`);
    assert.public.equal(evaluateNginx(path, { Host: "127.0.0.1.evil.test" }), 404, `prefix spoof Host must block ${path}`);
    assert.public.equal(evaluateNginx(path, { Host: "evil-ingress" }), 404, `suffix spoof Host must block ${path}`);
    assert.public.equal(evaluateNginx(path, {}), 404, `missing Host must block ${path}`);

    for (const localHost of ["127.0.0.1:3000", "127.0.0.1", "localhost:3000", "ingress:8080", "ingress"]) {
      assert.public.equal(evaluateNginx(path, { Host: localHost }), "proxy", `local Host ${localHost} must allow ${path}`);
      assert.equal(
        evaluateNginx(path, { Host: localHost, "CF-Connecting-IP": "203.0.113.10" }),
        404,
        `CF-Connecting-IP must block ${path} even with ${localHost}`,
      );
      assert.public.equal(
        evaluateNginx(path, { Host: localHost, "Cf-Ray": "8f1234abcd-NRT" }),
        404,
        `Cf-Ray must block ${path} even with ${localHost}`,
      );
      assert.public.equal(
        evaluateNginx(path, { Host: localHost, "X-Forwarded-For": "203.0.113.10" }),
        404,
        `X-Forwarded-For must block ${path} even with ${localHost}`,
      );
      assert.public.equal(
        evaluateNginx(path, { Host: localHost, Forwarded: "for=203.0.113.10" }),
        404,
        `Forwarded must block ${path} even with ${localHost}`,
      );
    }
  }

  for (const appPath of ["/", "/api/posts", "/healthz-other", "/readyz2"]) {
    assert.equal(evaluateNginx(appPath, { Host: "scaletag.top", "CF-Connecting-IP": "203.0.113.10" }), "location_slash");
  }
});

test("deploy.sh recreates ingress only when nginx.conf or compose.ha.yaml changes", () => {
  const existingEnv =
    "PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=" +
    KEY_D +
    "\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n";
  const repoCompose = readFileSync(composeFile, "utf8");
  const repoNginx = readFileSync(nginxConfig, "utf8");

  const seedRelease = (releaseDir, { composeContent = repoCompose, nginxContent = repoNginx } = {}) => {
    mkdirSync(join(releaseDir, "deploy"), { recursive: true });
    writeFileSync(join(releaseDir, "compose.ha.yaml"), composeContent, { mode: 0o644 });
    writeFileSync(join(releaseDir, "deploy/nginx.conf"), nginxContent, { mode: 0o644 });
  };

  // 1. Rolling update when nginx.conf changes -> recreates ingress before final ingress readiness check
  {
    const h = createHarness({
      remoteMain: NEW_SHA,
      initialState: {
        containers: {
          app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
          app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        },
        pulled: [],
        tagged: [],
        ingressRevision: OLD_SHA,
      },
    });
    try {
      mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
      writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
      seedRelease(h.releaseDir, { nginxContent: "# stale nginx\n" });

      const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "https://scaletag.top"], {
        SCALETAG_ENCRYPTION_KEY: KEY_D,
      });
      assert.public.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(h.releaseDir, "deploy/nginx.conf"), "utf8"), repoNginx);

      const calls = h.readCalls();
      const app2Idx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.at(-1) === "app2");
      const app1Idx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.at(-1) === "app1");
      const ingressIdx = calls.findIndex(
        (c) =>
          c.cmd === "docker" &&
          c.args[0] === "compose" &&
          c.args.slice(-5).join(" ") === "up -d --no-deps --force-recreate ingress",
      );
      const curlIdx = calls.findIndex((c) => c.cmd === "curl" && c.ingressRevision === NEW_SHA);
      assert.ok(app2Idx >= 0 && app1Idx > app2Idx && ingressIdx > app1Idx && curlIdx > ingressIdx);
    } finally {
      h.cleanup();
    }
  }

  // 2. Rolling update when compose.ha.yaml changes -> recreates ingress before final ingress readiness check
  {
    const h = createHarness({
      remoteMain: NEW_SHA,
      initialState: {
        containers: {
          app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
          app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        },
        pulled: [],
        tagged: [],
        ingressRevision: OLD_SHA,
      },
    });
    try {
      mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
      writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
      seedRelease(h.releaseDir, { composeContent: "# stale compose\n" });

      const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "https://scaletag.top"], {
        SCALETAG_ENCRYPTION_KEY: KEY_D,
      });
      assert.public.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(h.releaseDir, "compose.ha.yaml"), "utf8"), repoCompose);

      const calls = h.readCalls();
      const app1Idx = calls.findIndex((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.at(-1) === "app1");
      const ingressIdx = calls.findIndex(
        (c) =>
          c.cmd === "docker" &&
          c.args[0] === "compose" &&
          c.args.slice(-5).join(" ") === "up -d --no-deps --force-recreate ingress",
      );
      const curlIdx = calls.findIndex((c) => c.cmd === "curl" && c.ingressRevision === NEW_SHA);
      assert.ok(app1Idx >= 0 && ingressIdx > app1Idx && curlIdx > ingressIdx);
    } finally {
      h.cleanup();
    }
  }

  // 3. Rolling update when neither nginx.conf nor compose.ha.yaml changes -> skips ingress recreation
  {
    const h = createHarness({
      remoteMain: NEW_SHA,
      initialState: {
        containers: {
          app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
          app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        },
        pulled: [],
        tagged: [],
        ingressRevision: OLD_SHA,
      },
    });
    try {
      mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
      writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
      seedRelease(h.releaseDir);

      const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "https://scaletag.top"], {
        SCALETAG_ENCRYPTION_KEY: KEY_D,
      });
      assert.public.equal(result.status, 0, result.stderr);

      const calls = h.readCalls();
      assert.public.equal(
        calls.some((c) => c.cmd === "docker" && c.args[0] === "compose" && c.args.includes("ingress")),
        false,
      );
    } finally {
      h.cleanup();
    }
  }

  // 4. Already-deployed revision when nginx.conf changes -> recreates ingress without pulling image
  {
    const h = createHarness({
      remoteMain: NEW_SHA,
      initialState: {
        containers: {
          app1: { id: "ctr-app1", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
          app2: { id: "ctr-app2", image: `scaletag:${NEW_SHA}`, revision: NEW_SHA, running: true },
        },
        pulled: [],
        tagged: [],
        ingressRevision: NEW_SHA,
      },
    });
    try {
      mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
      writeFileSync(h.envFile, existingEnv, { mode: 0o600 });
      seedRelease(h.releaseDir, { nginxContent: "# stale nginx\n" });

      const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "https://scaletag.top"], {
        SCALETAG_ENCRYPTION_KEY: KEY_D,
      });
      assert.public.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`Already deployed ${NEW_SHA}`));
      assert.equal(readFileSync(join(h.releaseDir, "deploy/nginx.conf"), "utf8"), repoNginx);

      const calls = h.readCalls();
      assert.public.equal(calls.some((c) => c.cmd === "docker" && c.args[0] === "pull"), false);
      const ingressIdx = calls.findIndex(
        (c) =>
          c.cmd === "docker" &&
          c.args[0] === "compose" &&
          c.args.slice(-5).join(" ") === "up -d --no-deps --force-recreate ingress",
      );
      const curlIdx = calls.findIndex((c) => c.cmd === "curl" && c.ingressRevision === NEW_SHA);
      assert.ok(ingressIdx >= 0 && curlIdx > ingressIdx);
    } finally {
      h.cleanup();
    }
  }
});

test("deploy.sh refuses to wipe unsafe SCALETAG_DATA_SOURCE path on key change", () => {
  const h = createHarness({
    remoteMain: NEW_SHA,
    initialState: {
      containers: {
        app1: { id: "ctr-app1-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
        app2: { id: "ctr-app2-old", image: `scaletag:${OLD_SHA}`, revision: OLD_SHA, running: true },
      },
      pulled: [],
      tagged: [],
      ingressRevision: OLD_SHA,
    },
  });
  try {
    mkdirSync(join(h.root, "etc/scaletag-fresh"), { mode: 0o700, recursive: true });
    const existingEnv =
      `PUBLIC_ORIGIN=https://scaletag.top\nSCALETAG_PORT=3000\nSCALETAG_ENCRYPTION_KEY=${KEY_A}\n` +
      `SCALETAG_DATA_SOURCE=/tmp\nSCALETAG_UID=1000\nSCALETAG_GID=1000\n`;
    writeFileSync(h.envFile, existingEnv, { mode: 0o600 });

    const keyFile = h.writeKeyFile(KEY_B);
    const result = h.runDeploy([NEW_SHA, `${IMAGE_REPO}:${NEW_SHA}`, "--encryption-key-file", keyFile]);
    assert.public.equal(result.status, 1);
    assert.match(result.stderr, /Refusing to wipe unsafe SCALETAG_DATA_SOURCE path/);
    // env file must NOT have been updated since wipe failed
    assert.equal(readFileSync(h.envFile, "utf8"), existingEnv);
  } finally {
    h.cleanup();
  }
});
