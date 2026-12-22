import assert, { describeError, writeLine } from "./evidence.mjs";
import { mkdir, mkdtemp, rm, writeFile, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { matrix } from "./standard-matrix.mjs";
import { browsers, failure, report, sanitizeEvidence } from "./standard-evidence.mjs";

const engine = process.env.STANDARD_BROWSER || "chromium";
const fault = process.env.STANDARD_FAULT || "";
const path = process.env.STANDARD_EVIDENCE_PATH;
if (!browsers.includes(engine) || !["", "startup"].includes(fault))
  throw Error("Invalid browser or fault selector");

async function run(browser, spec, row) {
  let phase = "fixture", directory, server, store;
  const mark = value => { phase = value; };
  const contexts = [];
  try {
    const [{ createApp }, { PollStore }, { actions }] = await Promise.all([
      import("../src/app.js"), import("../src/store.js"), import("./standard-actions.mjs"),
    ]);
    directory = await mkdtemp(join(tmpdir(), "scaletag-standard-"));
    const now = Math.floor(Date.now() / 60000) * 60000;
    const clock = () => now;
    store = new PollStore(directory, { clock });
    await store.init();
    let app;
    server = createServer((req, res) => app(req, res)).listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    app = createApp(store, { origin });
    async function newPage() {
      const context = await browser.newContext({ locale: "en-US", baseURL: origin, serviceWorkers: "block" });
      contexts.push(context);
      context.setDefaultTimeout(12000);
      await context.route("**/*", route =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto("/healthz");
      return page;
    }
    async function snapshot() {
      return Promise.all((await readdir(directory)).filter(name => name.endsWith(".json")).sort()
        .map(name => readFile(join(directory, name), "utf8")));
    }
    const page = await newPage();
    async function request(url, data, status = 200, client = page, headers = {}) {
      const before = status >= 400 && data ? await snapshot() : null;
      mark("response");
      const response = await client.evaluate(async ({ url, data, headers }) => {
        const r = await fetch(url, data ? { method: "POST", headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(data), signal: AbortSignal.timeout(12000) } : { signal: AbortSignal.timeout(12000) });
        const type = r.headers.get("content-type") || "";
        return { status: r.status, body: type.includes("application/json") ? await r.json() :
          type.includes("image/png") ? Array.from(new Uint8Array(await r.arrayBuffer()).slice(0, 8)) : await r.text() };
      }, { url, data, headers });
      assert.public.equal(response.status, status);
      if (status >= 400) {
        mark("refusal");
        assert.match(response.body.error, /\S/);
        if (before) assert.deepEqual(await snapshot(), before);
      }
      mark("persistence");
      return response.body;
    }
    await actions[spec.id]({ page, origin, newPage, request, mark, clock });
  } catch (error) {
    writeLine(describeError(error));
    failure(row, phase, error);
  } finally {
    const cleanup = error => {
      if (row.state === "pass") failure(row, "cleanup", error);
      else console.error(`Additional cleanup failure: ${row.id}`);
    };
    try {
      await Promise.all(contexts.map(context => context.close()));
    } catch (error) { cleanup(error); }
    try {
      if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      store?.close?.();
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) { cleanup(error); }
  }
}

async function main() {
  let browser, empty;
  try {
    const playwright = await import("playwright");
    if (fault === "startup") empty = await mkdtemp(join(tmpdir(), "scaletag-empty-"));
    browser = await playwright[engine].launch(fault === "startup" ?
      { executablePath: join(empty, "missing") } : {});
  } catch (error) {
    writeLine(describeError(error));
    return report(engine, /doesn't exist|does not exist/i.test(error.message) ? "executable-missing" : "launch-error");
  } finally {
    if (empty) await rm(empty, { recursive: true, force: true });
  }
  const result = report(engine);
  try {
    for (const [i, spec] of matrix.entries()) await run(browser, spec, result.cases[i]);
  } finally {
    try { await browser.close(); } catch { process.exitCode = 1; }
  }
  return result;
}
const result = await main();
const { failures } = sanitizeEvidence(result);
if (path) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(result, null, 2), { mode: 0o600 });
}
console.log(`${engine}: ${matrix.length} cases, ${failures.length} failed or not run`);
for (const row of failures.slice(0, result.startup === "failed" ? 1 : undefined)) console.log(JSON.stringify(row));
if (failures.length) process.exitCode = 1;
