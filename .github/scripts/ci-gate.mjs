#!/usr/bin/env node
// Compares what the scope decision asked for with what ran, records the release decision, and lets deploy.yml read it.
//   tests    after the test jobs     release  after publish     deploy   inside deploy.yml
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL, LEGACY, githubApi } from "./ci-scope.mjs";

const JOBS = {
  dependencies: suites => suites.some(suite => !["container", "ha"].includes(suite)),
  "unit-tests": suites => suites.includes("unit"),
  "standard-browser": suites => suites.includes("standard"),
  "legacy-browser": suites => suites.some(suite => LEGACY.includes(suite)),
  "playwright-gate": suites => suites.some(suite => suite === "standard" || LEGACY.includes(suite)),
  container: suites => suites.includes("container"),
  ha: suites => suites.includes("ha"),
};

/** A job that was not selected must be skipped; a selected job must succeed. Everything else is a failure. */
export function evaluateTests(needs) {
  const problems = [], rows = [];
  let suites = null;
  if (needs.scope?.result !== "success") problems.push(`scope decision did not complete: ${needs.scope?.result ?? "missing"}`);
  else {
    try { suites = JSON.parse(needs.scope.outputs.suites); } catch { /* reported below */ }
    if (!Array.isArray(suites) || suites.some(suite => !ALL.includes(suite))) {
      suites = null;
      problems.push("scope decision is unreadable");
    } else if (!["true", "false"].includes(needs.scope.outputs.publish)) problems.push("publish decision is unreadable");
  }
  for (const [job, isNeeded] of Object.entries(JOBS)) {
    const result = needs[job]?.result ?? "missing";
    const needed = suites ? isNeeded(suites) : null;
    let verdict = "ok";
    if (needed === true && result !== "success") verdict = `selected but ${result}`;
    if (needed === false && result !== "skipped") verdict = `not selected but ${result}`;
    if (needed === null) verdict = "unknown, no scope decision";
    if (verdict !== "ok") problems.push(`${job}: ${verdict}`);
    rows.push(`gate job=${job} selected=${needed ?? "unknown"} result=${result} verdict="${verdict}"`);
  }
  return { passed: problems.length === 0, problems, rows };
}

export function evaluateRelease(needs, { sha, runId, runAttempt }) {
  const problems = [];
  if (needs["ci-gate"]?.result !== "success") problems.push(`ci-gate: ${needs["ci-gate"]?.result ?? "missing"}`);
  const publishRequired = needs.scope?.outputs?.publish === "true";
  if (!publishRequired && needs.scope?.outputs?.publish !== "false") problems.push("publish decision is unreadable");
  const result = needs.publish?.result ?? "missing";
  if (result !== (publishRequired ? "success" : "skipped"))
    problems.push(`publish: ${publishRequired ? "required" : "not required"} but ${result}`);
  return { problems, decision: { schemaVersion: 1, sha, runId, runAttempt, publishRequired, published: result === "success" } };
}

/** Returns whether to deploy. Throws whenever the record does not prove one of the two legitimate outcomes. */
export function evaluateDeploy(decision, { sha, runId, runAttempt, manual }) {
  const booleans = ["publishRequired", "published"].every(key => typeof decision?.[key] === "boolean");
  if (decision?.schemaVersion !== 1 || !booleans) throw new Error("Release decision is malformed");
  if (decision.sha !== sha || decision.runId !== runId || decision.runAttempt !== runAttempt)
    throw new Error("Release decision belongs to another commit or run");
  if (decision.published !== decision.publishRequired) throw new Error("An image was required but not published");
  if (!decision.published && manual)
    throw new Error("No image exists for this commit. Run Build and Publish Image on main with force_publish.");
  return decision.published;
}

function report(lines, problems) {
  console.log([...lines, ...problems.map(problem => `::error::${problem}`)].join("\n"));
  if (problems.length) process.exitCode = 1;
}

async function main(command) {
  const env = process.env;
  if (command === "tests") {
    const { passed, problems, rows } = evaluateTests(JSON.parse(env.NEEDS_JSON));
    report([...rows, `gate passed=${passed}`], problems);
  } else if (command === "release") {
    const { problems, decision } = evaluateRelease(JSON.parse(env.NEEDS_JSON),
      { sha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, runAttempt: env.GITHUB_RUN_ATTEMPT });
    if (!problems.length) {
      mkdirSync(dirname(env.DECISION_PATH), { recursive: true });
      writeFileSync(env.DECISION_PATH, JSON.stringify(decision));
    }
    report([`release ${JSON.stringify(decision)}`], problems);
  } else if (command === "find-run") {
    // Manual deployment: use the CI run that already decided about this exact commit.
    const { workflow_runs: runs } = await githubApi(`actions/workflows/ci.yml/runs?branch=main&status=success&head_sha=${env.DEPLOY_REVISION}`);
    const run = runs.find(item => item.head_sha === env.DEPLOY_REVISION && ["push", "workflow_dispatch"].includes(item.event));
    if (!run) throw new Error("No successful main CI run exists for this commit");
    appendFileSync(env.GITHUB_OUTPUT, `run_id=${run.id}\nrun_attempt=${run.run_attempt}\n`);
  } else if (command === "deploy") {
    const decision = JSON.parse(readFileSync(env.DECISION_PATH, "utf8"));
    const deploy = evaluateDeploy(decision, { sha: env.DEPLOY_REVISION, runId: env.CI_RUN_ID,
      runAttempt: env.CI_RUN_ATTEMPT, manual: env.GITHUB_EVENT_NAME === "workflow_dispatch" });
    appendFileSync(env.GITHUB_OUTPUT, `should_deploy=${deploy}\n`);
    console.log(deploy ? "Image published for this commit; deploying." :
      "::notice::Deployment skipped: nothing that reaches production changed, so no image was published.");
  } else throw new Error("Unknown gate command");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2]).catch(error => report([], [error.message]));
}
