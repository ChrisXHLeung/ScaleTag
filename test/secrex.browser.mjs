import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

test("Secrex shares a URL and password independently and keeps secrets out of local logs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-browser-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port),
      HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, STORAGE_BACKEND: "sqlite", DATA_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const serverLogs = [], browserLogs = [], traffic = [], requestTokens = [], pending = [];
  server.stdout.on("data", data => serverLogs.push(data.toString()));
  server.stderr.on("data", data => serverLogs.push(data.toString()));
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/healthz").then(response => response.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Local server failed to start");
    await setTimeout(40);
  }
  browser = await chromium.launch();
  async function page(options = {}) {
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, ...options });
    tab.setDefaultTimeout(15000);
    tab.on("console", message => browserLogs.push(message.text()));
    tab.on("pageerror", error => browserLogs.push(error.message));
    tab.on("request", request => {
      traffic.push(request.url(), request.postData() ?? "");
      pending.push(request.allHeaders().then(headers => traffic.push(JSON.stringify(headers))));
      if (request.url().startsWith(origin + "/api/secrex") && request.method() === "POST") {
        const { claim, session, revoke } = request.postDataJSON();
        if (claim) requestTokens.push(claim);
        if (session) requestTokens.push(session);
        if (revoke) requestTokens.push(revoke);
      }
    });
    tab.on("response", response => {
      // The page does not read unsuccessful or bodyless API responses.
      if (response.ok() && response.status() !== 204 && response.url().startsWith(origin + "/api/") && !response.url().endsWith("/qr.png"))
        pending.push(response.text().then(body => traffic.push(body), () => {}));
    });
    return tab;
  }
  const sender = await page({ locale: "zh-CN" });
  const receiver = await page();
  const other = await page();
  const plaintext = "secrex-test-marker-" + randomBytes(16).toString("hex");
  await sender.setViewportSize({ width: 1440, height: 900 });
  await sender.goto(origin + "/");
  await sender.locator(".home-actions").waitFor();
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const gridBoxes = await sender.locator(".home-actions .button").evaluateAll((buttons) =>
    buttons.map((b) => {
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), overflows: b.scrollWidth > b.clientWidth };
    }),
  );
  assert.equal(gridBoxes.length, 6);
  for (const index of [0, 2, 4]) {
    assert.equal(gridBoxes[index].y, gridBoxes[index + 1].y);
    assert.equal(gridBoxes[index].x, gridBoxes[0].x);
    assert.equal(gridBoxes[index + 1].x, gridBoxes[1].x);
    if (index) assert.ok(gridBoxes[index].y > gridBoxes[index - 2].y);
  }
  assert.ok(gridBoxes.every((b) => !b.overflows));
  await sender.setViewportSize({ width: 320, height: 844 });
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(await sender.locator(".home-actions").getByRole("link", { name: /Secrex/ }).getAttribute("href"), "/secrex");
  assert.equal(await sender.locator(".home-story-links").getByRole("link", { name: /Secrex/ }).getAttribute("href"), "/secrex");
  await sender.goto(origin + "/create");
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await sender.locator(".post-kind-switch").getByRole("link", { name: /Secrex/ }).click();
  await sender.waitForURL("**/secrex");
  await sender.locator(".create-section").waitFor();
  assert.equal(await sender.locator(".post-kind-switch a").count(), 6);
  assert.equal(await sender.locator(".post-kind-switch").getByRole("link", { name: /Secrex/ }).getAttribute("aria-current"), "page");
  await sender.locator(".secrex-guide").getByText("什么是 Secrex").waitFor();
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await sender.getByLabel(/Secret text|私密内容/, { exact: true }).fill(plaintext);
  const lifetime = sender.getByLabel("未读链接有效期", { exact: true });
  assert.equal(await lifetime.inputValue(), "10080");
  await lifetime.selectOption({ label: "15 分钟" });
  const beforeCreation = Date.now();
  const created = sender.waitForResponse(response =>
    response.url() === origin + "/api/secrex/" && response.request().method() === "POST");
  await sender.getByRole("button", { name: /Create secret|生成加密信息/ }).click();
  const link = sender.getByLabel(/Share link|分享链接/, { exact: true });
  await link.waitFor();
  const { expiresAt } = await (await created).json();
  assert.ok(expiresAt >= beforeCreation + 900000 && expiresAt <= Date.now() + 900000);
  assert.equal(await sender.locator("#secrex-expiry").getAttribute("datetime"), new Date(expiresAt).toISOString());
  const url = await link.inputValue();
  const password = await sender.getByLabel(/Share password|分享密码/, { exact: true }).inputValue();
  const openedCode = await sender.locator("#secrex-generated-revoke-code").inputValue();
  assert.match(openedCode, /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  assert.match(password, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new URL(url).hash, "");
  assert.match(new URL(url).pathname, /^\/secrex\/[A-Za-z0-9_-]{22}$/);
  const qr = sender.getByRole("img", { name: /QR code for the share link|分享链接二维码/ });
  assert.equal(await qr.getAttribute("src"), "/api" + new URL(url).pathname + "/qr.png");
  await sender.waitForFunction(() => document.querySelector("#secrex-qr")?.naturalWidth > 0);
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

  await receiver.goto(url);
  await receiver.getByLabel("Share password").fill(randomBytes(32).toString("base64url"));
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.getByRole("status").filter({ hasText: /incorrect/ }).waitFor();
  await receiver.getByLabel("Share password").fill(password);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.getByText(plaintext, { exact: true }).waitFor();
  await other.goto(url);
  await other.getByLabel("Share password").fill(password);
  await other.getByRole("button", { name: "View secret" }).click();
  await other.getByRole("status").filter({ hasText: /unavailable/ }).waitFor();
  assert.equal(await other.getByText(plaintext, { exact: true }).count(), 0);
  const dbBytes = await readFile(join(directory, "secrex.sqlite"));
  assert.ok(!dbBytes.includes(plaintext) && !dbBytes.includes(password));
  await receiver.getByRole("button", { name: "End and destroy" }).click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
  assert.equal(await receiver.getByText(plaintext, { exact: true }).count(), 0);

  const revokingSender = await page();
  await revokingSender.goto(origin + "/secrex");
  await revokingSender.getByLabel("Secret text", { exact: true }).fill(plaintext);
  await revokingSender.getByRole("button", { name: "Create secret" }).click();
  const privateCode = revokingSender.getByLabel("Private revoke code", { exact: true });
  await privateCode.waitFor();
  const unopenedCode = await privateCode.inputValue();
  const unopenedUrl = await revokingSender.getByLabel("Share link", { exact: true }).inputValue();
  const unopenedPassword = await revokingSender.getByLabel("Share password", { exact: true }).inputValue();
  const [unopenedId, unopenedKey] = unopenedCode.split(".");
  assert.equal(new URL(unopenedUrl).pathname, `/secrex/${unopenedId}`);
  assert.notEqual(unopenedKey, unopenedPassword);
  assert.ok(!unopenedUrl.includes(unopenedKey));
  assert.ok(!(await revokingSender.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(unopenedKey));
  assert.ok(!(await readFile(join(directory, "secrex.sqlite"))).includes(unopenedKey));

  // The sender can return later in a separate tab with only their saved code.
  const revokeTab = await page();
  await revokeTab.goto(origin + "/secrex");
  await revokeTab.getByText("Revoke a previously created secret", { exact: true }).click();
  const revokeInput = revokeTab.getByLabel("Enter your private revoke code");
  await revokeInput.fill(openedCode);
  const revokeButton = revokeTab.getByRole("button", { name: "Revoke unopened secret" });
  await revokeButton.click();
  await revokeTab.getByRole("status").filter({ hasText: /cannot be revoked/ }).waitFor();
  await revokeInput.fill(unopenedCode);
  await revokeButton.click();
  await revokeTab.getByRole("status").filter({ hasText: "Secret revoked." }).waitFor();
  assert.equal(await revokeInput.inputValue(), "");
  await other.goto(unopenedUrl);
  await other.getByLabel("Share password").fill(unopenedPassword);
  await other.getByRole("button", { name: "View secret" }).click();
  await other.getByRole("status").filter({ hasText: /unavailable/ }).waitFor();
  assert.equal(await other.getByText(plaintext, { exact: true }).count(), 0);

  await Promise.all(pending);
  assert.ok([plaintext, password, unopenedPassword, openedCode, unopenedCode].every(value => !traffic.join("\n").includes(value)), "Secret in HTTP traffic");
  const allLogs = [...browserLogs, ...serverLogs].join("\n");
  assert.ok([plaintext, password, ...requestTokens].every(value => !allLogs.includes(value)), "Secret in local logs");
});

test("Secrex supports revoke-code copy fallback and password visibility toggles with auto-masking", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-toggle-browser-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port),
      HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, STORAGE_BACKEND: "sqlite", DATA_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const pageErrors = [];
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/healthz").then(response => response.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Local server failed to start");
    await setTimeout(40);
  }
  browser = await chromium.launch();
  async function page(options = {}) {
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 }, ...options });
    tab.setDefaultTimeout(15000);
    tab.on("pageerror", error => pageErrors.push(error.message));
    return tab;
  }

  const sender = await page();
  const plaintext = "secrex-toggle-marker-" + randomBytes(16).toString("hex");
  await sender.goto(origin + "/secrex");
  await sender.getByLabel("Secret text", { exact: true }).fill(plaintext);
  await sender.getByRole("button", { name: "Create secret" }).click();
  const copyRevokeButton = sender.locator("#secrex-copy-revoke-code");
  await copyRevokeButton.waitFor();
  const url = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const password = await sender.getByLabel("Share password", { exact: true }).inputValue();
  const generatedCode = await sender.locator("#secrex-generated-revoke-code").inputValue();
  await sender.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard denied"));
  });
  await copyRevokeButton.click();
  await sender.getByRole("status").filter({ hasText: "Use your browser’s copy command." }).waitFor();
  const copyFallback = await sender.evaluate(() => {
    const field = document.querySelector("#secrex-generated-revoke-code");
    return {
      focused: document.activeElement === field,
      selectionStart: field.selectionStart,
      selectionEnd: field.selectionEnd,
      length: field.value.length,
    };
  });
  assert.equal(copyFallback.focused, true);
  assert.equal(copyFallback.selectionStart, 0);
  assert.equal(copyFallback.selectionEnd, copyFallback.length);

  await sender.getByText("Revoke a previously created secret", { exact: true }).click();
  const revokeInput = sender.locator("#secrex-revoke-code");
  const revokeToggle = sender.locator("#secrex-revoke-code-toggle");
  await revokeInput.fill(` ${generatedCode} `);
  assert.equal(await revokeInput.getAttribute("type"), "password");
  assert.equal(await revokeToggle.textContent(), "Show password");
  assert.equal(await revokeToggle.getAttribute("aria-pressed"), null);
  assert.equal(await revokeToggle.getAttribute("aria-controls"), "secrex-revoke-code");
  await revokeToggle.click();
  assert.equal(await revokeInput.getAttribute("type"), "text");
  assert.equal(await revokeToggle.textContent(), "Hide password");
  assert.equal(await revokeToggle.getAttribute("aria-pressed"), null);
  assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await sender.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.equal(await revokeInput.getAttribute("type"), "password");
  assert.equal(await revokeToggle.textContent(), "Show password");

  const receiver = await page();
  await receiver.goto(url);
  const passwordInput = receiver.locator("#secrex-password");
  const passwordToggle = receiver.locator("#secrex-password-toggle");
  await passwordInput.fill(password);
  assert.equal(await passwordInput.getAttribute("type"), "password");
  assert.equal(await passwordToggle.textContent(), "Show password");
  assert.equal(await passwordToggle.getAttribute("aria-pressed"), null);
  assert.equal(await passwordToggle.getAttribute("aria-controls"), "secrex-password");
  await passwordToggle.click();
  assert.equal(await passwordInput.getAttribute("type"), "text");
  assert.equal(await passwordToggle.textContent(), "Hide password");
  assert.equal(await passwordToggle.getAttribute("aria-pressed"), null);
  assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await receiver.locator("#secrex-view").click();
  assert.equal(await passwordInput.getAttribute("type"), "password");
  assert.equal(await passwordToggle.textContent(), "Show password");
  await receiver.getByText(plaintext, { exact: true }).waitFor();
  assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

  await sender.goto(origin + "/secrex");
  await sender.getByLabel("Secret text", { exact: true }).fill(plaintext);
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.locator("#secrex-generated-revoke-code").waitFor();
  const paddedRevokeCode = await sender.locator("#secrex-generated-revoke-code").inputValue();
  await sender.getByText("Revoke a previously created secret", { exact: true }).click();
  await revokeInput.fill(` ${paddedRevokeCode} `);
  assert.equal((await revokeInput.inputValue()).length, 68);
  await sender.getByRole("button", { name: "Revoke unopened secret" }).click();
  await sender.getByRole("status").filter({ hasText: "Secret revoked." }).waitFor();
  assert.equal(await revokeInput.inputValue(), "");
  assert.deepEqual(pageErrors, []);
});

test("Secrex supports compressed encrypted file attachments, 1 MiB binary, combined secrets, and strict cleanup", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-file-browser-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port),
      HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, STORAGE_BACKEND: "sqlite", DATA_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const serverLogs = [], consoleErrors = [], pageErrors = [], traffic = [], pending = [];
  server.stdout.on("data", data => serverLogs.push(data.toString()));
  server.stderr.on("data", data => serverLogs.push(data.toString()));
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/healthz").then(response => response.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Local server failed to start");
    await setTimeout(40);
  }
  browser = await chromium.launch();
  async function page(options = {}) {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...options });
    tab.setDefaultTimeout(20000);
    tab.on("console", message => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    tab.on("pageerror", error => pageErrors.push(error.message));
    tab.on("request", request => {
      traffic.push(request.url(), request.postData() ?? "");
      pending.push(request.allHeaders().then(headers => traffic.push(JSON.stringify(headers))));
    });
    tab.on("response", response => {
      if (response.ok() && response.status() !== 204 && response.url().startsWith(origin + "/api/") && !response.url().endsWith("/qr.png"))
        pending.push(response.text().then(body => traffic.push(body), () => {}));
    });
    return tab;
  }

  const sender = await page({ locale: "en-US" });
  const receiver = await page({ locale: "en-US" });
  for (const tab of [sender, receiver]) {
    await tab.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations.push(event.violatedDirective);
      });
    });
  }

  // 1. Oversized file (> 1 MiB) is rejected immediately without any POST request, and Remove / Clear files work.
  await sender.goto(origin + "/secrex");
  let postCount = 0;
  sender.on("request", (req) => {
    if (req.url().startsWith(origin + "/api/secrex") && req.method() === "POST") postCount++;
  });
  await sender.locator("#secrex-file").setInputFiles({
    name: "too-big.bin",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(1024 * 1024 + 1, 0x41),
  });
  await sender.getByRole("status").filter({ hasText: "Each file must be 1 MiB or smaller." }).waitFor();
  assert.equal(await sender.locator("#secrex-file").inputValue(), "");
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-list").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-info").textContent(), "Compressed and encrypted in your browser before upload.");
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByRole("status").filter({ hasText: "Enter text or attach a file to share." }).waitFor();
  assert.equal(postCount, 0);

  // Attach then clear files resets state cleanly.
  await sender.locator("#secrex-file").setInputFiles({
    name: "temp.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("temporary-file"),
  });
  await sender.locator("#secrex-file-clear").waitFor({ state: "visible" });
  assert.equal(await sender.locator("#secrex-file-list").isHidden(), false);
  assert.equal(await sender.locator("#secrex-file-list .secrex-file-item-name").textContent(), "temp.txt");
  assert.equal(await sender.locator("#secrex-file-list .secrex-file-item-size").textContent(), "14 B");
  await sender.locator("#secrex-file-clear").click();
  assert.equal(await sender.locator("#secrex-file").inputValue(), "");
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-list").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-list .secrex-file-item").count(), 0);
  assert.equal(await sender.locator("#secrex-file-info").textContent(), "Compressed and encrypted in your browser before upload.");

  // 2. Compressible ~200 KiB JSON file-only secret: prove client-side compression before upload, byte-for-byte download, zero leaks, and End and destroy cleanup.
  const secretMarker = "secrex-json-leak-check-" + randomBytes(12).toString("hex");
  const jsonPayload = JSON.stringify({
    marker: secretMarker,
    entries: Array.from({ length: 1800 }, (_, i) => ({
      index: i,
      label: "repeated-structured-secrex-record-for-gzip-ratio",
      tag: secretMarker,
    })),
  });
  const jsonBytes = Buffer.from(jsonPayload, "utf8");
  assert.ok(jsonBytes.byteLength > 190000);
  const compressibleName = "confidential-" + secretMarker + ".json";
  await sender.locator("#secrex-file").setInputFiles({
    name: compressibleName,
    mimeType: "application/json",
    buffer: jsonBytes,
  });
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), false);
  for (const width of [1440, 390, 320]) {
    await sender.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Compose overflow at ${width}px`);
  }
  await sender.setViewportSize({ width: 1440, height: 900 });

  const createReqPromise = sender.waitForRequest(req => req.url() === origin + "/api/secrex/" && req.method() === "POST");
  await sender.getByRole("button", { name: "Create secret" }).click();
  const createReq = await createReqPromise;
  const posted = createReq.postDataJSON();
  assert.ok(posted.body.length < jsonBytes.byteLength / 5, `Expected compressed encrypted body (${posted.body.length}) << raw size (${jsonBytes.byteLength})`);
  const jsonLink = sender.getByLabel("Share link", { exact: true });
  await jsonLink.waitFor();
  assert.equal(await sender.locator("#secrex-file").inputValue(), "");
  const jsonUrl = await jsonLink.inputValue();
  const jsonPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiver.goto(jsonUrl);
  await receiver.getByLabel("Share password").fill(jsonPassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-files-section").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-title-section").isHidden(), true);
  assert.equal(await receiver.locator("#secrex-result-section").isHidden(), true);
  assert.equal(await receiver.locator("#secrex-result").isHidden(), true);
  assert.equal(await receiver.locator("#secrex-file-list-result .secrex-file-card").count(), 1);
  assert.equal(await receiver.locator("#secrex-file-list-result .secrex-file-name").textContent(), compressibleName);
  assert.match(await receiver.locator("#secrex-file-list-result .secrex-file-size").textContent(), /^\d+ KiB$/);

  const downloadPromise = receiver.waitForEvent("download");
  await receiver.locator("#secrex-file-list-result .secrex-download-file").click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), compressibleName);
  const downloadedJson = await readFile(await download.path());
  assert.equal(Buffer.compare(downloadedJson, jsonBytes), 0);

  const dbBytes = await readFile(join(directory, "secrex.sqlite"));
  assert.ok(!dbBytes.includes(secretMarker));
  assert.ok(!dbBytes.includes(compressibleName));
  assert.ok(!dbBytes.includes(jsonPassword));

  await receiver.locator("#secrex-end").click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
  const afterFileDestroy = await receiver.evaluate(() => ({
    titleHidden: document.querySelector("#secrex-title-section").hidden,
    titleText: document.querySelector("#secrex-result-title").textContent,
    filesHidden: document.querySelector("#secrex-files-section").hidden,
    fileCardCount: document.querySelector("#secrex-file-list-result").childElementCount,
    bodyText: document.body.textContent,
  }));
  assert.equal(afterFileDestroy.titleHidden, true);
  assert.equal(afterFileDestroy.titleText, "");
  assert.equal(afterFileDestroy.filesHidden, true);
  assert.equal(afterFileDestroy.fileCardCount, 0);
  assert.equal(afterFileDestroy.bodyText.includes(secretMarker), false);

  // 3. Exact 1 MiB (1,048,576 B) incompressible binary upload, unlock, download match, and pagehide cleanup.
  const binaryBytes = randomBytes(1024 * 1024);
  await sender.goto(origin + "/secrex");
  await sender.locator("#secrex-file").setInputFiles({
    name: "exact-1mib.bin",
    mimeType: "application/octet-stream",
    buffer: binaryBytes,
  });
  assert.equal(await sender.locator("#secrex-file-list .secrex-file-item-name").textContent(), "exact-1mib.bin");
  assert.equal(await sender.locator("#secrex-file-list .secrex-file-item-size").textContent(), "1 MiB");
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  const binUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const binPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiver.goto(binUrl);
  await receiver.getByLabel("Share password").fill(binPassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-files-section").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-file-list-result .secrex-file-size").textContent(), "1 MiB");
  const binDownloadPromise = receiver.waitForEvent("download");
  await receiver.locator("#secrex-file-list-result .secrex-download-file").click();
  const binDownload = await binDownloadPromise;
  assert.equal(binDownload.suggestedFilename(), "exact-1mib.bin");
  assert.equal(Buffer.compare(await readFile(await binDownload.path()), binaryBytes), 0);

  await receiver.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  const afterFilePageHide = await receiver.evaluate(() => ({
    titleHidden: document.querySelector("#secrex-title-section").hidden,
    titleText: document.querySelector("#secrex-result-title").textContent,
    filesHidden: document.querySelector("#secrex-files-section").hidden,
    fileCardCount: document.querySelector("#secrex-file-list-result").childElementCount,
  }));
  assert.equal(afterFilePageHide.titleHidden, true);
  assert.equal(afterFilePageHide.titleText, "");
  assert.equal(afterFilePageHide.filesHidden, true);
  assert.equal(afterFilePageHide.fileCardCount, 0);

  // 4. Combined text + file secret with unsafe HTML filename, copy/select-all + download, and 1440/390/320 overflow checks.
  const comboText = "combined-secret-note-" + randomBytes(10).toString("hex");
  const svgFileBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
  const unsafeFilename = '<img src=x onerror=alert(1)>_\u202ereport.svg';
  await sender.goto(origin + "/secrex");
  await sender.getByLabel("Secret text", { exact: true }).fill(comboText);
  await sender.locator("#secrex-file").setInputFiles({
    name: unsafeFilename,
    mimeType: "image/svg+xml",
    buffer: svgFileBytes,
  });
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  const comboUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const comboPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiver.goto(comboUrl);
  await receiver.getByLabel("Share password").fill(comboPassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-files-section").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-result-section").isHidden(), false);
  assert.equal(await receiver.locator("#secrex-result").textContent(), comboText);
  assert.equal(await receiver.locator("#secrex-file-list-result .secrex-file-name img").count(), 0);
  assert.equal(await receiver.locator("#secrex-file-list-result .secrex-file-name").textContent(), "<img src=x onerror=alert(1)>_report.svg");

  for (const width of [1440, 390, 320]) {
    await receiver.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Reading overflow at ${width}px`);
  }
  await receiver.setViewportSize({ width: 1440, height: 900 });

  await receiver.evaluate(() => {
    window.__comboCopied = null;
    navigator.clipboard.writeText = async (val) => { window.__comboCopied = val; };
  });
  await receiver.locator("#secrex-copy-result").click();
  await receiver.getByRole("status").filter({ hasText: "Copied." }).waitFor();
  assert.equal(await receiver.evaluate(() => window.__comboCopied), comboText);
  await receiver.locator("#secrex-select-result").click();
  await receiver.getByRole("status").filter({ hasText: "Secret text selected." }).waitFor();
  assert.equal(await receiver.evaluate(() => window.getSelection().toString()), comboText);

  const svgDownloadPromise = receiver.waitForEvent("download");
  await receiver.locator("#secrex-file-list-result .secrex-download-file").click();
  const svgDownload = await svgDownloadPromise;
  assert.equal(Buffer.compare(await readFile(await svgDownload.path()), svgFileBytes), 0);
  await receiver.locator("#secrex-end").click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();

  // Verify zero storage, HTTP traffic, log, CSP, and console error leaks.
  assert.equal((await sender.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(secretMarker), false);
  assert.equal((await receiver.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(secretMarker), false);
  assert.deepEqual(await sender.evaluate(() => window.__cspViolations), []);
  assert.deepEqual(await receiver.evaluate(() => window.__cspViolations), []);
  await Promise.all(pending);
  assert.ok([secretMarker, compressibleName, jsonPassword, binPassword, comboText, comboPassword].every(v => !traffic.join("\n").includes(v)), "Secret in HTTP traffic");
  assert.ok([secretMarker, compressibleName, jsonPassword, binPassword, comboText, comboPassword].every(v => !serverLogs.join("\n").includes(v)), "Secret in server logs");
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});

test("Secrex supports long-content copy, select-all, bounded scroll, and strict cleanup", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-long-browser-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port),
      HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, STORAGE_BACKEND: "sqlite", DATA_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const serverLogs = [], browserLogs = [], traffic = [], pending = [];
  server.stdout.on("data", data => serverLogs.push(data.toString()));
  server.stderr.on("data", data => serverLogs.push(data.toString()));
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/healthz").then(response => response.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Local server failed to start");
    await setTimeout(40);
  }
  browser = await chromium.launch();
  async function page(options = {}) {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
    tab.setDefaultTimeout(15000);
    tab.on("console", message => browserLogs.push(message.text()));
    tab.on("pageerror", error => browserLogs.push(error.message));
    tab.on("request", request => {
      traffic.push(request.url(), request.postData() ?? "");
      pending.push(request.allHeaders().then(headers => traffic.push(JSON.stringify(headers))));
    });
    tab.on("response", response => {
      if (response.ok() && response.status() !== 204 && response.url().startsWith(origin + "/api/") && !response.url().endsWith("/qr.png"))
        pending.push(response.text().then(body => traffic.push(body), () => {}));
    });
    return tab;
  }

  const marker = randomBytes(12).toString("hex");
  const longLines = Array.from({ length: 85 }, (_, index) =>
    `line-${String(index + 1).padStart(2, "0")}-${marker}-${"x".repeat(40)}`,
  );
  longLines.push(`unbroken-${"y".repeat(240)}-${marker}`);
  const longPlaintext = longLines.join("\n");
  assert.ok(longPlaintext.length > 4000);

  async function createSecret(tab) {
    await tab.goto(origin + "/secrex");
    await tab.getByLabel(/Secret text|私密内容/, { exact: true }).fill(longPlaintext);
    await tab.getByRole("button", { name: /Create secret|生成加密信息/ }).click();
    const link = tab.getByLabel(/Share link|分享链接/, { exact: true });
    await link.waitFor();
    return {
      url: await link.inputValue(),
      password: await tab.getByLabel(/Share password|分享密码/, { exact: true }).inputValue(),
    };
  }

  const sender = await page({ locale: "en-US" });
  const { url, password } = await createSecret(sender);

  const receiver = await page({ locale: "en-US" });
  await receiver.goto(url);
  await receiver.getByLabel("Share password").fill(password);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.getByText(longPlaintext, { exact: true }).waitFor();

  const structure = await receiver.evaluate(() => {
    const resultSection = document.querySelector("#secrex-result-section");
    const bar = resultSection.querySelector(".secrex-result-bar");
    const result = document.querySelector("#secrex-result");
    const children = [...resultSection.children];
    return {
      sectionHidden: resultSection.hidden,
      tagName: result.tagName,
      tabIndex: result.getAttribute("tabindex"),
      barIndex: children.indexOf(bar),
      resultIndex: children.indexOf(result),
      scrollHeight: result.scrollHeight,
      clientHeight: result.clientHeight,
    };
  });
  assert.equal(structure.sectionHidden, false);
  assert.equal(structure.tagName, "PRE");
  assert.equal(structure.tabIndex, "0");
  assert.equal(structure.barIndex + 1, structure.resultIndex);
  assert.ok(structure.scrollHeight > structure.clientHeight);
  assert.ok(structure.clientHeight <= 520);

  for (const width of [1440, 390, 320]) {
    await receiver.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    const layout = await receiver.evaluate(() => {
      const result = document.querySelector("#secrex-result");
      const barButtons = [...document.querySelectorAll(".secrex-result-bar button")];
      return {
        overflow: document.documentElement.scrollWidth > innerWidth,
        scrollHeight: result.scrollHeight,
        clientHeight: result.clientHeight,
        buttonsFit: barButtons.every((button) => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.right <= innerWidth && button.scrollWidth <= button.clientWidth;
        }),
      };
    });
    assert.equal(layout.overflow, false, `Horizontal overflow at ${width}px`);
    assert.equal(layout.buttonsFit, true, `Toolbar buttons overflow at ${width}px`);
    assert.ok(layout.scrollHeight > layout.clientHeight, `Expected scroll at ${width}px`);
    assert.ok(layout.clientHeight <= 520, `Expected bounded height at ${width}px`);
  }
  await receiver.setViewportSize({ width: 1440, height: 900 });

  await receiver.evaluate(() => {
    window.__copiedResult = null;
    navigator.clipboard.writeText = async (value) => {
      window.__copiedResult = value;
    };
  });
  await receiver.locator("#secrex-copy-result").click();
  await receiver.getByRole("status").filter({ hasText: "Copied." }).waitFor();
  const copied = await receiver.evaluate(() => {
    const value = window.__copiedResult;
    delete window.__copiedResult;
    return value;
  });
  assert.equal(copied, longPlaintext);

  await receiver.evaluate(() => {
    window.getSelection().removeAllRanges();
    navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard denied"));
  });
  await receiver.locator("#secrex-copy-result").click();
  await receiver.getByRole("status").filter({ hasText: "Use your browser’s copy command." }).waitFor();
  const assertSelectionOnlyInResult = async () => {
    const state = await receiver.evaluate(() => {
      const result = document.querySelector("#secrex-result");
      const selection = window.getSelection();
      return {
        focused: document.activeElement === result,
        text: selection.toString(),
        anchorInResult: result.contains(selection.anchorNode),
        focusInResult: result.contains(selection.focusNode),
      };
    });
    assert.equal(state.focused, true);
    assert.equal(state.text, longPlaintext);
    assert.equal(state.anchorInResult, true);
    assert.equal(state.focusInResult, true);
  };
  await assertSelectionOnlyInResult();

  await receiver.evaluate(() => window.getSelection().removeAllRanges());
  await receiver.locator("#secrex-select-result").click();
  await receiver.getByRole("status").filter({ hasText: "Secret text selected." }).waitFor();
  await assertSelectionOnlyInResult();

  for (const shortcut of ["Control+a", "Meta+a"]) {
    await receiver.evaluate(() => window.getSelection().removeAllRanges());
    await receiver.locator("#secrex-result").focus();
    await receiver.keyboard.press(shortcut);
    await assertSelectionOnlyInResult();
  }

  await receiver.locator("#secrex-end").click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
  const afterDestroy = await receiver.evaluate(() => ({
    resultText: document.querySelector("#secrex-result").textContent,
    selectionText: window.getSelection().toString(),
    selectionRanges: window.getSelection().rangeCount,
    barHidden: document.querySelector(".secrex-result-bar").hidden,
    copyDisabled: document.querySelector("#secrex-copy-result").disabled,
    selectDisabled: document.querySelector("#secrex-select-result").disabled,
    bodyText: document.body.textContent,
  }));
  assert.equal(afterDestroy.resultText, "");
  assert.equal(afterDestroy.selectionText, "");
  assert.equal(afterDestroy.selectionRanges, 0);
  assert.equal(afterDestroy.barHidden, true);
  assert.equal(afterDestroy.copyDisabled, true);
  assert.equal(afterDestroy.selectDisabled, true);
  assert.equal(afterDestroy.bodyText.includes(marker), false);

  const zhSecret = await createSecret(sender);
  const zhReceiver = await page({ locale: "zh-CN" });
  await zhReceiver.goto(zhSecret.url);
  await zhReceiver.getByLabel("分享密码").fill(zhSecret.password);
  await zhReceiver.getByRole("button", { name: "解锁查看内容" }).click();
  await zhReceiver.getByText(longPlaintext, { exact: true }).waitFor();
  await zhReceiver.evaluate(() => {
    window.__copiedZh = null;
    navigator.clipboard.writeText = async (value) => {
      window.__copiedZh = value;
    };
  });
  await zhReceiver.locator("#secrex-copy-result").click();
  await zhReceiver.getByRole("status").filter({ hasText: "已复制。" }).waitFor();
  const copiedZh = await zhReceiver.evaluate(() => {
    const value = window.__copiedZh;
    delete window.__copiedZh;
    return value;
  });
  assert.equal(copiedZh, longPlaintext);

  await zhReceiver.locator("#secrex-select-result").click();
  await zhReceiver.getByRole("status").filter({ hasText: "已全选私密内容。" }).waitFor();
  assert.equal(await zhReceiver.evaluate(() => window.getSelection().toString()), longPlaintext);
  await zhReceiver.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  const afterPageHide = await zhReceiver.evaluate(() => ({
    resultText: document.querySelector("#secrex-result").textContent,
    selectionText: window.getSelection().toString(),
    selectionRanges: window.getSelection().rangeCount,
    barHidden: document.querySelector(".secrex-result-bar").hidden,
    copyDisabled: document.querySelector("#secrex-copy-result").disabled,
    selectDisabled: document.querySelector("#secrex-select-result").disabled,
  }));
  assert.equal(afterPageHide.resultText, "");
  assert.equal(afterPageHide.selectionText, "");
  assert.equal(afterPageHide.selectionRanges, 0);
  assert.equal(afterPageHide.barHidden, true);
  assert.equal(afterPageHide.copyDisabled, true);
  assert.equal(afterPageHide.selectDisabled, true);

  await Promise.all(pending);
  assert.ok([longPlaintext, marker, password, zhSecret.password].every(value => !traffic.join("\n").includes(value)), "Secret in HTTP traffic");
  const allLogs = [...browserLogs, ...serverLogs].join("\n");
  assert.ok([longPlaintext, marker, password, zhSecret.password].every(value => !allLogs.includes(value)), "Secret in local logs");
});

test("Secrex supports encrypted title, 3 x 1 MiB files, incremental attach/remove, responsive layout, and strict cleanup", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-v2-browser-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH: process.env.PATH, NODE_ENV: "test", PORT: String(port),
      HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, STORAGE_BACKEND: "sqlite", DATA_DIR: directory },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const serverLogs = [], consoleErrors = [], pageErrors = [], traffic = [], pending = [];
  server.stdout.on("data", data => serverLogs.push(data.toString()));
  server.stderr.on("data", data => serverLogs.push(data.toString()));
  for (let attempt = 0; ; attempt++) {
    if (await fetch(origin + "/healthz").then(response => response.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, "Local server failed to start");
    await setTimeout(40);
  }
  browser = await chromium.launch();
  async function page(options = {}) {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...options });
    tab.setDefaultTimeout(20000);
    tab.on("console", message => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    tab.on("pageerror", error => pageErrors.push(error.message));
    tab.on("request", request => {
      traffic.push(request.url(), request.postData() ?? "");
      pending.push(request.allHeaders().then(headers => traffic.push(JSON.stringify(headers))));
    });
    tab.on("response", response => {
      if (response.ok() && response.status() !== 204 && response.url().startsWith(origin + "/api/") && !response.url().endsWith("/qr.png"))
        pending.push(response.text().then(body => traffic.push(body), () => {}));
    });
    return tab;
  }

  const sender = await page({ locale: "en-US" });
  const receiver = await page({ locale: "en-US" });
  for (const tab of [sender, receiver]) {
    await tab.addInitScript(() => {
      window.__cspViolations = [];
      window.__xssTriggered = false;
      window.alert = () => { window.__xssTriggered = true; };
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations.push(event.violatedDirective);
      });
    });
  }

  await sender.goto(origin + "/secrex");
  let postCount = 0;
  sender.on("request", (req) => {
    if (req.url().startsWith(origin + "/api/secrex") && req.method() === "POST") postCount++;
  });

  // 1. Title-only secret is rejected without any POST request.
  const titleMarker = "secrex-title-marker-" + randomBytes(8).toString("hex");
  const unsafeTitle = `<img src=x onerror=alert(1)> ${titleMarker}`;
  await sender.locator("#secrex-title").fill(unsafeTitle);
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByRole("status").filter({ hasText: "Enter text or attach a file to share." }).waitFor();
  assert.equal(postCount, 0);

  // 2. Incremental attach (2 then 1), reject >3 and >1 MiB without losing existing files, individual removal, and Clear files.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "alpha.txt", mimeType: "text/plain", buffer: Buffer.from("alpha") },
    { name: "beta.txt", mimeType: "text/plain", buffer: Buffer.from("beta") },
  ]);
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt"],
  );
  // Adding 2 more exceeds 3 -> rejected without mutating existing 2.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "gamma.txt", mimeType: "text/plain", buffer: Buffer.from("gamma") },
    { name: "delta.txt", mimeType: "text/plain", buffer: Buffer.from("delta") },
  ]);
  await sender.getByRole("status").filter({ hasText: "You can attach up to 3 files." }).waitFor();
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt"],
  );
  // Adding 1 oversized (> 1 MiB) -> rejected without mutating existing 2.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "too-big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(1024 * 1024 + 1, 0x55) },
  ]);
  await sender.getByRole("status").filter({ hasText: "Each file must be 1 MiB or smaller." }).waitFor();
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt"],
  );
  // Adding 1 valid file brings total to 3.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "gamma.txt", mimeType: "text/plain", buffer: Buffer.from("gamma") },
  ]);
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt", "gamma.txt"],
  );
  // Remove middle file individually.
  await sender.locator("#secrex-file-list .secrex-file-remove").nth(1).click();
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "gamma.txt"],
  );
  // Clear all remaining files.
  await sender.locator("#secrex-file-clear").click();
  assert.equal(await sender.locator("#secrex-file-list").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), true);
  assert.equal(postCount, 0);

  // 3. Title (with XSS payload) + text + 3 x 1 MiB incompressible binary files: overflow check on compose (1440/390/320), upload, unlock, download all 3 byte-for-byte, overflow check on reading, and End and destroy cleanup.
  const binFiles = [
    { name: "chunk-one-unbroken_filename_for_320px_check.bin", bytes: randomBytes(1024 * 1024) },
    { name: "chunk-two.bin", bytes: randomBytes(1024 * 1024) },
    { name: "chunk-three.bin", bytes: randomBytes(1024 * 1024) },
  ];
  const bodyMarker = "secrex-v2-body-" + randomBytes(10).toString("hex");
  await sender.locator("#secrex-title").fill(unsafeTitle);
  await sender.getByLabel("Secret text", { exact: true }).fill(bodyMarker);
  await sender.locator("#secrex-file").setInputFiles(
    binFiles.map((file) => ({
      name: file.name,
      mimeType: "application/octet-stream",
      buffer: file.bytes,
    })),
  );
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-size").allTextContents(),
    ["1 MiB", "1 MiB", "1 MiB"],
  );
  for (const width of [1440, 390, 320]) {
    await sender.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Compose overflow with title + 3 files at ${width}px`);
  }
  await sender.setViewportSize({ width: 1440, height: 900 });

  await sender.getByRole("button", { name: "Create secret" }).click();
  const shareLink = sender.getByLabel("Share link", { exact: true });
  await shareLink.waitFor();
  assert.equal(await sender.locator("#secrex-title").inputValue(), "");
  assert.equal(await sender.locator("#secrex-text").inputValue(), "");
  assert.equal(await sender.locator("#secrex-file-list").isHidden(), true);

  const url = await shareLink.inputValue();
  const password = await sender.getByLabel("Share password", { exact: true }).inputValue();
  assert.ok(!url.includes(titleMarker));
  assert.ok(!url.includes(bodyMarker));

  await receiver.goto(url);
  await receiver.getByLabel("Share password").fill(password);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-title-section").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-result-title").textContent(), unsafeTitle);
  assert.equal(await receiver.locator("#secrex-result-title img").count(), 0);
  assert.equal((await receiver.title()).includes(titleMarker), false);
  assert.equal(await receiver.locator("#secrex-result").textContent(), bodyMarker);
  assert.equal(await receiver.locator("#secrex-files-section").isHidden(), false);
  assert.deepEqual(
    await receiver.locator("#secrex-file-list-result .secrex-file-name").allTextContents(),
    binFiles.map((f) => f.name),
  );
  assert.deepEqual(
    await receiver.locator("#secrex-file-list-result .secrex-file-size").allTextContents(),
    ["1 MiB", "1 MiB", "1 MiB"],
  );

  for (const width of [1440, 390, 320]) {
    await receiver.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Reading overflow with title + text + 3 files at ${width}px`);
  }
  await receiver.setViewportSize({ width: 1440, height: 900 });

  for (let i = 0; i < binFiles.length; i++) {
    const dlPromise = receiver.waitForEvent("download");
    await receiver.locator("#secrex-file-list-result .secrex-download-file").nth(i).click();
    const dl = await dlPromise;
    assert.equal(dl.suggestedFilename(), binFiles[i].name);
    assert.equal(Buffer.compare(await readFile(await dl.path()), binFiles[i].bytes), 0);
  }

  const dbBytes = await readFile(join(directory, "secrex.sqlite"));
  assert.ok(!dbBytes.includes(titleMarker));
  assert.ok(!dbBytes.includes(bodyMarker));
  assert.ok(!dbBytes.includes(password));
  for (const file of binFiles) assert.ok(!dbBytes.includes(file.name));

  await receiver.locator("#secrex-end").click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
  const afterDestroy = await receiver.evaluate(() => ({
    titleHidden: document.querySelector("#secrex-title-section").hidden,
    titleText: document.querySelector("#secrex-result-title").textContent,
    resultHidden: document.querySelector("#secrex-result-section").hidden,
    resultText: document.querySelector("#secrex-result").textContent,
    filesHidden: document.querySelector("#secrex-files-section").hidden,
    fileCardCount: document.querySelector("#secrex-file-list-result").childElementCount,
    bodyText: document.body.textContent,
  }));
  assert.equal(afterDestroy.titleHidden, true);
  assert.equal(afterDestroy.titleText, "");
  assert.equal(afterDestroy.resultHidden, true);
  assert.equal(afterDestroy.resultText, "");
  assert.equal(afterDestroy.filesHidden, true);
  assert.equal(afterDestroy.fileCardCount, 0);
  assert.equal(afterDestroy.bodyText.includes(titleMarker), false);
  assert.equal(afterDestroy.bodyText.includes(bodyMarker), false);

  // 4. Separate round-trip for pagehide cleanup of title + text + file card.
  await sender.goto(origin + "/secrex");
  await sender.locator("#secrex-title").fill(unsafeTitle);
  await sender.getByLabel("Secret text", { exact: true }).fill(bodyMarker);
  await sender.locator("#secrex-file").setInputFiles([
    { name: "pagehide-check.bin", mimeType: "application/octet-stream", buffer: randomBytes(2048) },
  ]);
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  const phUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const phPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiver.goto(phUrl);
  await receiver.getByLabel("Share password").fill(phPassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-title-section").waitFor({ state: "visible" });
  await receiver.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  const afterPageHide = await receiver.evaluate(() => ({
    titleHidden: document.querySelector("#secrex-title-section").hidden,
    titleText: document.querySelector("#secrex-result-title").textContent,
    resultHidden: document.querySelector("#secrex-result-section").hidden,
    resultText: document.querySelector("#secrex-result").textContent,
    filesHidden: document.querySelector("#secrex-files-section").hidden,
    fileCardCount: document.querySelector("#secrex-file-list-result").childElementCount,
  }));
  assert.equal(afterPageHide.titleHidden, true);
  assert.equal(afterPageHide.titleText, "");
  assert.equal(afterPageHide.resultHidden, true);
  assert.equal(afterPageHide.resultText, "");
  assert.equal(afterPageHide.filesHidden, true);
  assert.equal(afterPageHide.fileCardCount, 0);

  // Verify zero storage, HTTP traffic, log, XSS, CSP, and console error leaks.
  assert.equal((await sender.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(titleMarker), false);
  assert.equal((await receiver.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(titleMarker), false);
  assert.equal((await sender.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(bodyMarker), false);
  assert.equal((await receiver.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes(bodyMarker), false);
  assert.equal(await sender.evaluate(() => window.__xssTriggered), false);
  assert.equal(await receiver.evaluate(() => window.__xssTriggered), false);
  assert.deepEqual(await sender.evaluate(() => window.__cspViolations), []);
  assert.deepEqual(await receiver.evaluate(() => window.__cspViolations), []);
  await Promise.all(pending);
  assert.ok([titleMarker, bodyMarker, password, phPassword, ...binFiles.map((f) => f.name)].every(v => !traffic.join("\n").includes(v)), "Secret in HTTP traffic");
  assert.ok([titleMarker, bodyMarker, password, phPassword, ...binFiles.map((f) => f.name)].every(v => !serverLogs.join("\n").includes(v)), "Secret in server logs");
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
