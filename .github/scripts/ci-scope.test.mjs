// Runs in the scope job before any decision is used.
import assert from "../../test/evidence.mjs";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkImageReference, checkRuntime } from "./check-playwright-image.mjs";
import { evaluateDeploy, evaluateRelease, evaluateTests } from "./ci-gate.mjs";
import {
  ALL, DEPLOY_PAYLOAD, LEGACY, changedPaths, decide, deployedCommits, imageFilter, newestAncestor, outputsFor,
  sameSectionIn, verifiedCommits,
} from "./ci-scope.mjs";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const inImage = imageFilter(read("Dockerfile"), read(".dockerignore"));
const plan = (testDiff, options = {}) => decide({ testDiff, releaseDiff: testDiff, inImage, isMain: true, ...options });
const [A, B, C, D] = ["a", "b", "c", "d"].map(letter => letter.repeat(40));

function needsFor(decision, results = {}) {
  const outputs = Object.fromEntries(Object.entries(outputsFor(decision)).map(([key, value]) => [key, String(value)]));
  const job = (name, flag) => [name, { result: results[name] ?? (outputs[flag] === "true" ? "success" : "skipped") }];
  return {
    scope: { result: results.scope ?? "success", outputs },
    ...Object.fromEntries([job("dependencies", "dependencies"), job("unit-tests", "unit"), job("standard-browser", "standard"),
      job("legacy-browser", "legacy_any"), job("playwright-gate", "browser"), job("container", "container"), job("ha", "ha")]),
  };
}

test("documents only: no tests, no release", () => {
  const decision = plan(["docs/encryption.md", "README.md"], { sameSection: () => true });
  assert.public.deepEqual(decision.suites, []);
  assert.public.equal(decision.publish, false);
  assert.public.equal(evaluateTests(needsFor(decision)).passed, true);
});

test("documents that tests read still run those tests", () => {
  assert.public.deepEqual(plan(["docs/standard.md"]).suites, ["unit"]);
  assert.public.deepEqual(plan(["README.md"]).suites, ["secrex"]);
  const guide = "# App\n\n### Secrex CLI\ninstall\n#### Usage\nrun\n## Next\n";
  const same = head => sameSectionIn(() => guide, () => head)("README.md", "### Secrex CLI");
  assert.public.equal(same(`${guide}more\n`), true);
  assert.public.equal(same(guide.replace("run", "ran")), false);
  assert.public.equal(same(`\n${guide}`), false);
  assert.public.equal(same("# App\n"), false);
});

test("one local page runs its own suites and is released", () => {
  const decision = plan(["public/secrex.css"]);
  assert.public.deepEqual(decision.suites, ["unit", "locale", "secrex", "pwa"]);
  assert.public.equal(decision.mode, "scoped");
  assert.public.equal(decision.publish, true);
  assert.public.equal(evaluateTests(needsFor(decision)).passed, true);
});

test("shared code, dependencies, server, CI and unknown paths run everything", () => {
  for (const path of ["public/common.js", "public/styles.css", "src/app.js", "package-lock.json", "Dockerfile",
    ".github/workflows/ci.yml", ".github/playwright-image.txt", "test/evidence.mjs", "deploy/nginx.conf", "new-folder/file.xyz"])
    assert.public.deepEqual(plan(["docs/encryption.md", path]).suites, ALL, `full set for ${path}`);
});

test("a rename or deletion counts the old path as well as the new one", () => {
  let command;
  const paths = changedPaths(A, B, (...args) => { command = args; return "src/app.js\0docs/app.md\0"; });
  assert.public.ok(command.includes("--no-renames"));
  assert.public.deepEqual(paths, ["src/app.js", "docs/app.md"]);
  assert.public.deepEqual(plan(paths).suites, ALL);
  assert.public.equal(plan(paths).publish, true);
});

test("no baseline, an empty difference and a manual request run everything", () => {
  assert.public.deepEqual(plan(null).suites, ALL);
  assert.public.equal(plan(null).publish, true);
  assert.public.deepEqual(plan([]).suites, ALL);
  assert.public.equal(plan([]).publish, false);
  assert.public.deepEqual(plan(["docs/encryption.md"], { full: true }).suites, ALL);
});

test("a branch never publishes, even when an image file changed", () => {
  const decision = plan(["src/app.js"], { isMain: false });
  assert.public.equal(decision.releaseNeeded, true);
  assert.public.equal(decision.publish, false);
});

test("a failed main run keeps its changes in scope for a later documents-only push", async () => {
  const run = (head_sha, conclusion, event = "push") => ({ id: head_sha[0], head_sha, conclusion, event, head_branch: "main",
    head_repository: { full_name: "ChrisXHLeung/ScaleTag" } });
  // History A -> B -> C. A is green and deployed; B changed src/app.js and failed; C changes only a document.
  const api = async path => path.includes("ci.yml") ? { workflow_runs: [run(B, "failure"), run(A, "success")] } :
    path.includes("deploy.yml") ? { workflow_runs: [run(B, "success", "workflow_run"), run(A, "success", "workflow_run")] } :
    { jobs: [{ name: "deploy", conclusion: path.includes("/a/") ? "success" : "skipped" }] };
  const isAncestor = sha => [A, B, C].includes(sha);
  const testBase = newestAncestor(await verifiedCommits(api), isAncestor);
  assert.public.equal(testBase, A);
  const deployed = [];
  for await (const sha of deployedCommits(api)) deployed.push(sha);
  assert.public.deepEqual(deployed, [A]);
  const decision = plan(["src/app.js", "docs/encryption.md"]);
  assert.public.deepEqual(decision.suites, ALL);
  assert.public.equal(decision.publish, true);
  assert.public.equal(newestAncestor([D], isAncestor), null);
  // B passed but was never deployed: tests need only C, the release still needs B.
  const undeployed = decide({ testDiff: ["docs/encryption.md"], releaseDiff: ["src/app.js", "docs/encryption.md"], inImage, isMain: true });
  assert.public.deepEqual(undeployed.suites, []);
  assert.public.equal(undeployed.publish, true);
});

test("the gate separates not needed from needed but missing", () => {
  const decision = plan(["public/secrex.css"]);
  for (const job of ["dependencies", "unit-tests", "legacy-browser", "playwright-gate"])
    for (const result of ["skipped", "cancelled", "failure"])
      assert.public.equal(evaluateTests(needsFor(decision, { [job]: result })).passed, false, `${job} ${result}`);
  assert.public.equal(evaluateTests(needsFor(decision, { ha: "failure" })).passed, false);
  for (const result of ["failure", "cancelled", "skipped"])
    assert.public.equal(evaluateTests(needsFor(decision, { scope: result })).passed, false, `scope ${result}`);
  const missing = needsFor(decision);
  delete missing.container;
  assert.public.equal(evaluateTests(missing).passed, false);
  const unreadable = needsFor(decision);
  unreadable.scope.outputs.suites = "[\"unknown\"]";
  assert.public.equal(evaluateTests(unreadable).passed, false);
});

test("release files follow the Dockerfile, .dockerignore and what deploy.sh reads", () => {
  for (const path of ["src/server.js", "public/icons/icon-192.png", "package.json", "data/ldnoobw/en", "deploy/healthcheck.js", "Dockerfile"])
    assert.public.equal(inImage(path), true, `${path} is in the image`);
  for (const path of ["test/app.test.js", ".github/workflows/ci.yml", "README.md", "deploy/backup.py", "compose.yaml", "data/other"])
    assert.public.equal(inImage(path), false, `${path} is not in the image`);
  assert.public.equal(imageFilter("COPY . .", "**\n!src/**")("test/app.test.js"), false);
  assert.public.equal(imageFilter("COPY . .", "**\n!src/**")("src/app.js"), true);
  const rollout = read(".github/workflows/deploy.yml") + read("deploy/deploy.sh");
  for (const path of DEPLOY_PAYLOAD) assert.public.ok(rollout.includes(path.split("/").at(-1)), `the rollout uses ${path}`);
  assert.public.equal(plan([".github/workflows/deploy.yml", "test/app.test.js", "docs/encryption.md"]).publish, false);
  assert.public.equal(plan(["deploy/nginx.conf"]).publish, true);
});

test("deployment requires a matching record of a published image", () => {
  const ids = { sha: A, runId: "7", runAttempt: "1" };
  const needs = (publish, result, gate = "success") => ({ scope: { outputs: { publish } }, "ci-gate": { result: gate }, publish: { result } });
  const published = evaluateRelease(needs("true", "success"), ids);
  const unneeded = evaluateRelease(needs("false", "skipped"), ids);
  assert.public.deepEqual([published.problems, unneeded.problems], [[], []]);
  assert.public.equal(evaluateDeploy(published.decision, ids), true);
  assert.public.equal(evaluateDeploy(unneeded.decision, ids), false);
  for (const bad of [needs("true", "skipped"), needs("true", "failure"), needs("false", "success"), needs(undefined, "skipped"),
    needs("false", "skipped", "failure")]) assert.public.equal(evaluateRelease(bad, ids).problems.length > 0, true);
  assert.throws(() => evaluateDeploy(evaluateRelease(needs("true", "skipped"), ids).decision, ids), /not published/);
  assert.throws(() => evaluateDeploy(published.decision, { ...ids, sha: B }), /another commit/);
  assert.throws(() => evaluateDeploy(published.decision, { ...ids, runAttempt: "2" }), /another commit/);
  assert.throws(() => evaluateDeploy({}, ids), /malformed/);
  assert.throws(() => evaluateDeploy(unneeded.decision, { ...ids, manual: true }), /force_publish/);
});

test("the test image must match the locked Playwright version and the project's Node runtime", () => {
  const lock = version => ({ packages: { "node_modules/playwright": { version }, "node_modules/playwright-core": { version } } });
  const image = `mcr.microsoft.com/playwright:v1.2.3-noble@sha256:${"0".repeat(64)}`;
  assert.public.equal(checkImageReference(image, lock("1.2.3")), "1.2.3");
  assert.throws(() => checkImageReference(image, lock("1.2.4")), /version mismatch/);
  assert.throws(() => checkImageReference(image.split("@")[0], lock("1.2.3")), /pinned by sha256/);
  const runtime = { nodeMajor: 24, abi: "137", arch: "x64", glibc: "2.43" };
  assert.throws(() => checkRuntime(runtime, { ...runtime, nodeMajor: 26 }), /Node major/);
  assert.throws(() => checkRuntime(runtime, { ...runtime, glibc: "2.39" }), /glibc/);
});

test("the workflow wires every suite that the table can select", () => {
  const workflow = read(".github/workflows/ci.yml");
  for (const flag of ["unit", "standard", "legacy_any", "browser", "dependencies", "container", "ha", "publish"])
    assert.public.ok(workflow.includes(`needs.scope.outputs.${flag} == 'true'`), `ci.yml uses ${flag}`);
  assert.public.deepEqual(Object.keys(JSON.parse(read("test/legacy-manifest.json")).groups).sort(), [...LEGACY].sort());
  assert.public.equal(/^\s*pull_request/m.test(workflow), false);
});
