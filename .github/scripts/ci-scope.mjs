#!/usr/bin/env node
// Decides which test suites a commit needs and whether it needs a release. Same rules on branches and main.
// Anything this file cannot prove to be local runs the full set.
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY = "ChrisXHLeung/ScaleTag";
export const LEGACY = ["locale", "reports", "tasks", "secrex", "sales", "pwa", "map", "poster", "task-contact-privacy"];
export const ALL = ["unit", "standard", "container", "ha", ...LEGACY];

// The only classification table. First match wins; a path that matches nothing runs ALL.
// `suites` lists every suite whose tests load the file, found from its imports and the pages tests open.
export const RULES = [
  // Documents that tests read as fixtures.
  { name: "tested document", paths: ["docs/standard.md"], suites: ["unit"] },
  { name: "readme", paths: ["README.md"], suites: [], unlessSame: { section: "### Secrex CLI", suites: ["secrex"] } },
  { name: "documentation", paths: ["docs/**/*.md", "LICENSE"], suites: [] },
  // Pages and assets used by one feature.
  { name: "secrex page", paths: ["public/secrex.html", "public/secrex.css", "public/secrex.js"],
    suites: ["unit", "secrex", "locale", "pwa"] },
  { name: "map view", paths: ["public/map.js"], suites: ["unit", "map", "pwa", "tasks"] },
  { name: "poster", paths: ["public/poster.js"], suites: ["unit", "poster", "pwa", "sales"] },
  { name: "offline page", paths: ["public/offline.html", "public/offline.js"], suites: ["unit", "pwa", "locale", "map"] },
  { name: "icons", paths: ["public/icons/*", "public/favicon.svg", "public/manifest.webmanifest"], suites: ["unit", "pwa"] },
  // A test file runs its own suite; unit also reads the browser sources to check the case manifest.
  ...LEGACY.map(group => ({ name: `${group} browser test`, paths: [`test/${group}.browser.mjs`], suites: ["unit", group] })),
  { name: "standard browser test", suites: ["unit", "standard"],
    paths: ["test/standard.browser.mjs", "test/standard-actions.mjs", "test/fixtures/standard-cases.json"] },
  { name: "container test", paths: ["test/container-smoke.mjs"], suites: ["container"] },
  { name: "ha test", paths: ["test/ha-container.mjs"], suites: ["ha"] },
  { name: "unit test", paths: ["test/*.test.js", "test/*_test.py", "test/evidence.py"], suites: ["unit"] },
];

// Read by deploy.sh from the deployed checkout rather than from the image; changing them needs a rollout.
export const DEPLOY_PAYLOAD = ["compose.ha.yaml", "deploy/nginx.conf", "deploy/deploy.sh", "deploy/kuma_traffic.py"];

function globToRegExp(glob) {
  const body = glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, token =>
    ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[token] ?? `\\${token}`);
  return new RegExp(`^${body}$`);
}
const matches = (glob, path) => globToRegExp(glob).test(path);

/** `sameSection(path, heading)` tells whether a tested part of a document is unchanged, line numbers included. */
export function classify(path, sameSection = () => false) {
  const rule = RULES.find(({ paths }) => paths.some(glob => matches(glob, path)));
  if (!rule) return { path, rule: "unclassified", suites: ALL };
  if (rule.unlessSame && !sameSection(path, rule.unlessSame.section))
    return { path, rule: `${rule.name} (tested section)`, suites: rule.unlessSame.suites };
  return { path, rule: rule.name, suites: rule.suites };
}

/** Repository paths that the Dockerfile copies and .dockerignore lets through. */
export function imageFilter(dockerfile, dockerignore) {
  const sources = [];
  for (const line of dockerfile.replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const [instruction, ...rest] = line.trim().split(/\s+/);
    if (!/^(?:COPY|ADD)$/i.test(instruction) || rest.some(word => word.startsWith("--from="))) continue;
    if (rest.some(word => /^[["<]/.test(word))) return () => true; // JSON or heredoc form: assume everything.
    sources.push(...rest.filter(word => !word.startsWith("--")).slice(0, -1));
  }
  const ignores = dockerignore.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"))
    .map(line => ({ keep: line.startsWith("!"), glob: line.replace(/^!/, "").replace(/^\/|\/$/g, "") }));
  const parents = path => path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  return path => {
    if (path === "Dockerfile" || path === ".dockerignore") return true;
    const copied = sources.some(source => {
      const clean = source.replace(/^\.?\//, "").replace(/\/$/, "");
      return clean === "" || clean === "." || parents(path).some(part => matches(clean, part));
    });
    if (!copied) return false;
    let included = true;
    for (const { keep, glob } of ignores) if (parents(path).some(part => matches(glob, part))) included = keep;
    return included;
  };
}

/** Pure decision. `testDiff` / `releaseDiff` are path arrays, or null when no trustworthy baseline exists. */
export function decide({ testDiff, releaseDiff, full = false, isMain = false, forcePublish = false, inImage, sameSection }) {
  let mode = "scoped", reason = "classified by changed files", files = [], selected;
  if (full) [mode, reason] = ["full", "requested by workflow_dispatch"];
  else if (!testDiff) [mode, reason] = ["full", "no trustworthy baseline"];
  else if (!testDiff.length) [mode, reason] = ["full", "no difference from the baseline"];
  if (testDiff) files = testDiff.map(path => classify(path, sameSection));
  if (mode === "full") selected = new Set(ALL);
  else selected = new Set(files.flatMap(file => file.suites));
  const releaseFiles = (releaseDiff ?? []).filter(path => inImage(path) || DEPLOY_PAYLOAD.includes(path));
  const releaseNeeded = forcePublish || !releaseDiff || releaseFiles.length > 0;
  return {
    mode, reason, files, suites: ALL.filter(suite => selected.has(suite)), releaseFiles, releaseNeeded,
    releaseReason: forcePublish ? "requested by workflow_dispatch" : !releaseDiff ? "last deployed revision unknown" :
      releaseFiles.length ? "image or deployment files changed since the last deployment" : "no image or deployment file changed",
    publish: isMain && releaseNeeded,
  };
}

export function outputsFor(decision) {
  const has = suite => decision.suites.includes(suite);
  const legacy = LEGACY.filter(has);
  const browser = has("standard") || legacy.length > 0;
  return {
    suites: JSON.stringify(decision.suites), legacy: JSON.stringify(legacy), mode: decision.mode,
    unit: has("unit"), standard: has("standard"), container: has("container"), ha: has("ha"),
    legacy_any: legacy.length > 0, browser, dependencies: has("unit") || browser, publish: decision.publish,
  };
}

/** Newest commit on this history that `candidates` proves good, or null. */
export function newestAncestor(candidates, isAncestor) {
  return candidates.find(sha => /^[0-9a-f]{40}$/.test(sha) && isAncestor(sha)) ?? null;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 });
export const attempt = action => { try { return action(); } catch { return null; } };

/** Renames appear as a deletion plus an addition, so both the old and the new path are classified. */
export function changedPaths(base, head = "HEAD", run = git) {
  return run("diff", "--no-renames", "--name-only", "-z", base, head).split("\0").filter(Boolean);
}

export async function githubApi(path) {
  const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/${path}`, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path.split("?")[0]}`);
  return response.json();
}

const trustedRun = run => run.head_branch === "main" && run.conclusion === "success" &&
  run.head_repository?.full_name === REPOSITORY && ["push", "workflow_dispatch", "workflow_run"].includes(run.event);

/** Commits whose main CI run ended green. The gate makes green mean "everything since the previous green was checked". */
export async function verifiedCommits(api = githubApi) {
  const { workflow_runs: runs } = await api("actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100");
  return runs.filter(run => trustedRun(run) && run.event !== "workflow_run").map(run => run.head_sha);
}

/** Commits that reached production: the job named "deploy" itself succeeded, not merely the workflow. That job
 *  rejects any revision other than the current main, so the run's head_sha is the deployed revision. */
export async function* deployedCommits(api = githubApi) {
  const { workflow_runs: runs } = await api("actions/workflows/deploy.yml/runs?branch=main&status=success&per_page=100");
  for (const run of runs.filter(trustedRun)) {
    const { jobs } = await api(`actions/runs/${run.id}/jobs`);
    if (jobs.some(job => job.name === "deploy" && job.conclusion === "success")) yield run.head_sha;
  }
}

function sectionOf(text, heading) {
  const lines = text.split(/\r?\n/), start = lines.indexOf(heading);
  if (start < 0) return null;
  const level = heading.match(/^#+/)[0].length;
  const end = lines.findIndex((line, i) => i > start && new RegExp(`^#{1,${level}} `).test(line));
  return `${start}\n${lines.slice(start, end < 0 ? undefined : end).join("\n")}`;
}
export function sameSectionIn(readBase, readHead) {
  return (path, heading) => attempt(() => {
    const before = sectionOf(readBase(path), heading);
    return before !== null && before === sectionOf(readHead(path), heading);
  }) === true;
}

async function main() {
  const isMain = process.env.GITHUB_REF === "refs/heads/main" && process.env.GITHUB_REPOSITORY === REPOSITORY;
  const complete = attempt(() => git("rev-parse", "--is-shallow-repository").trim()) === "false";
  const isAncestor = sha => attempt(() => (git("merge-base", "--is-ancestor", sha, "HEAD"), true)) === true;
  let testBase = null, releaseBase = null;
  if (complete && isMain) {
    try { testBase = newestAncestor(await verifiedCommits(), isAncestor); }
    catch (error) { console.log(`::warning::Test baseline unavailable: ${error.message}`); }
    try {
      for await (const sha of deployedCommits()) if ((releaseBase = newestAncestor([sha], isAncestor))) break;
    } catch (error) { releaseBase = null; console.log(`::warning::Release baseline unavailable: ${error.message}`); }
  } else if (complete) {
    testBase = releaseBase = attempt(() => git("merge-base", "origin/main", "HEAD").trim()) || null;
  }
  const diff = base => base && attempt(() => changedPaths(base));
  const decision = decide({
    testDiff: diff(testBase), releaseDiff: diff(releaseBase), isMain,
    full: process.env.INPUT_SCOPE === "full", forcePublish: isMain && process.env.INPUT_FORCE_PUBLISH === "true",
    inImage: attempt(() => imageFilter(readFileSync("Dockerfile", "utf8"), readFileSync(".dockerignore", "utf8"))) ?? (() => true),
    sameSection: sameSectionIn(path => git("show", `${testBase}:${path}`), path => readFileSync(path, "utf8")),
  });
  const outputs = outputsFor(decision);
  const lines = [
    `scope sha=${process.env.GITHUB_SHA} ref=${process.env.GITHUB_REF} event=${process.env.GITHUB_EVENT_NAME}`,
    `scope test_base=${testBase ?? "none"} (${isMain ? "last green main CI run" : "merge base with main"})`,
    `scope release_base=${releaseBase ?? "none"} (${isMain ? "last deployed revision" : "merge base with main, informational"})`,
    ...decision.files.map(file => `scope file=${JSON.stringify(file.path)} rule="${file.rule}" suites=${file.suites.length === ALL.length ? "ALL" : file.suites.join(",") || "none"}`),
    `scope mode=${decision.mode} reason="${decision.reason}"`,
    `scope selected=${decision.suites.join(",") || "none"}`,
    `scope not_needed=${ALL.filter(suite => !decision.suites.includes(suite)).join(",") || "none"}`,
    `scope release_needed=${decision.releaseNeeded} reason="${decision.releaseReason}" files=${JSON.stringify(decision.releaseFiles)}`,
    `scope publish=${decision.publish}${isMain ? "" : " (only main publishes)"}`,
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## CI scope\n\n\`\`\`text\n${lines.join("\n")}\n\`\`\`\n`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
