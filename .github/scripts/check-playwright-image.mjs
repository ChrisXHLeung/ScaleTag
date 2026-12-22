#!/usr/bin/env node
// Keeps the test image, package-lock.json and the installed dependencies in step.
//   (no flag)   image reference is digest-pinned and names the locked Playwright version; prints it
//   --stamp     records the runtime that node_modules was installed for
//   --verify    fails unless this runtime matches the stamp (Node ABI, glibc) and the native addon loads
//   --browser   additionally checks the browsers baked into the running image
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NODE_MAJOR = 24; // Same major as the Dockerfile runtime.
const STAMP = "node_modules/.scaletag-runtime.json";
const REFERENCE = /^mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-[a-z]+@sha256:[0-9a-f]{64}$/;

export function checkImageReference(reference, lock) {
  const match = REFERENCE.exec(reference);
  if (!match) throw new Error("Playwright image must be an official tag pinned by sha256 digest");
  for (const name of ["playwright", "playwright-core"]) {
    const locked = lock.packages?.[`node_modules/${name}`]?.version;
    if (locked !== match[1]) {
      throw new Error(`Playwright version mismatch: image=${match[1]} package-lock.json ${name}=${locked ?? "missing"}. ` +
        "Update .github/playwright-image.txt (tag and digest) together with package-lock.json.");
    }
  }
  return match[1];
}

export function currentRuntime() {
  return { nodeMajor: Number(process.versions.node.split(".")[0]), abi: process.versions.modules, arch: process.arch,
    glibc: process.report.getReport().header.glibcVersionRuntime ?? "none" };
}

export function checkRuntime(stamp, runtime) {
  if (runtime.nodeMajor !== NODE_MAJOR) throw new Error(`Node major is ${runtime.nodeMajor}; the project runs ${NODE_MAJOR}`);
  for (const key of ["abi", "arch", "glibc"]) {
    if (stamp[key] !== runtime[key]) throw new Error(`Native dependency mismatch: ${key} installed=${stamp[key]} running=${runtime[key]}`);
  }
}

async function main(flags) {
  const read = path => readFileSync(path, "utf8");
  const reference = read(".github/playwright-image.txt").trim();
  const version = checkImageReference(reference, JSON.parse(read("package-lock.json")));
  console.log(`playwright_image version=${version} lock=${version} reference=${reference}`);
  if (process.env.GITHUB_OUTPUT && !flags.length) appendFileSync(process.env.GITHUB_OUTPUT, `image=${reference}\n`);
  const runtime = currentRuntime();
  if (flags.includes("--stamp")) writeFileSync(STAMP, JSON.stringify(runtime));
  if (flags.includes("--stamp") || flags.includes("--verify")) {
    checkRuntime(JSON.parse(read(STAMP)), runtime);
    const Database = createRequire(join(process.cwd(), "package.json"))("better-sqlite3-multiple-ciphers");
    new Database(":memory:").close();
    console.log(`runtime node=${process.version} abi=${runtime.abi} glibc=${runtime.glibc} native_addon=loaded`);
  }
  if (flags.includes("--browser")) {
    const baked = JSON.parse(read("/ms-playwright/.docker-info")).driverVersion;
    if (baked !== version) throw new Error(`Running image contains Playwright ${baked}, expected ${version}`);
    const { chromium } = createRequire(join(process.cwd(), "package.json"))("playwright");
    if (!existsSync(chromium.executablePath())) throw new Error("Image does not contain the Chromium build this Playwright needs");
    console.log(`image_browser driver=${baked} chromium=present downloads=none`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
