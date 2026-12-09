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

  // 1. Oversized file (> 1 MiB) is rejected immediately without any POST request, and Remove file works.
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
  await sender.getByRole("status").filter({ hasText: "File exceeds the 1 MB limit." }).waitFor();
  assert.equal(await sender.locator("#secrex-file").inputValue(), "");
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-info").textContent(), "Compressed and encrypted in your browser before upload.");
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByRole("status").filter({ hasText: "Enter text or attach a file to share." }).waitFor();
  assert.equal(postCount, 0);

  // Attach then remove file resets state cleanly.
  await sender.locator("#secrex-file").setInputFiles({
    name: "temp.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("temporary-file"),
  });
  await sender.locator("#secrex-file-clear").waitFor({ state: "visible" });
  assert.match(await sender.locator("#secrex-file-info").textContent(), /^temp\.txt · 14 B$/);
  await sender.locator("#secrex-file-clear").click();
  assert.equal(await sender.locator("#secrex-file").inputValue(), "");
  assert.equal(await sender.locator("#secrex-file-clear").isHidden(), true);
  assert.equal(await sender.locator("#secrex-file-info").textContent(), "Compressed and encrypted in your browser before upload.");

  // 2. Compressible ~200 KB JSON file-only secret: prove client-side compression before upload, byte-for-byte download, zero leaks, and End and destroy cleanup.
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
  await receiver.locator("#secrex-file-result").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-result-section").isHidden(), true);
  assert.equal(await receiver.locator("#secrex-result").isHidden(), true);
  assert.equal(await receiver.locator("#secrex-file-name").textContent(), compressibleName);
  assert.match(await receiver.locator("#secrex-file-size").textContent(), /^\d+ KB$/);

  const downloadPromise = receiver.waitForEvent("download");
  await receiver.locator("#secrex-download-file").click();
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
    fileCardHidden: document.querySelector("#secrex-file-result").hidden,
    downloadDisabled: document.querySelector("#secrex-download-file").disabled,
    fileName: document.querySelector("#secrex-file-name").textContent,
    fileSize: document.querySelector("#secrex-file-size").textContent,
    bodyText: document.body.textContent,
  }));
  assert.equal(afterFileDestroy.fileCardHidden, true);
  assert.equal(afterFileDestroy.downloadDisabled, true);
  assert.equal(afterFileDestroy.fileName, "");
  assert.equal(afterFileDestroy.fileSize, "");
  assert.equal(afterFileDestroy.bodyText.includes(secretMarker), false);

  // 3. Exact 1 MiB (1,048,576 B) incompressible binary upload, unlock, download match, and pagehide cleanup.
  const binaryBytes = randomBytes(1024 * 1024);
  await sender.goto(origin + "/secrex");
  await sender.locator("#secrex-file").setInputFiles({
    name: "exact-1mib.bin",
    mimeType: "application/octet-stream",
    buffer: binaryBytes,
  });
  assert.equal(await sender.locator("#secrex-file-info").textContent(), "exact-1mib.bin · 1 MB");
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  const binUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const binPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiver.goto(binUrl);
  await receiver.getByLabel("Share password").fill(binPassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-file-result").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-file-size").textContent(), "1 MB");
  const binDownloadPromise = receiver.waitForEvent("download");
  await receiver.locator("#secrex-download-file").click();
  const binDownload = await binDownloadPromise;
  assert.equal(binDownload.suggestedFilename(), "exact-1mib.bin");
  assert.equal(Buffer.compare(await readFile(await binDownload.path()), binaryBytes), 0);

  await receiver.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  const afterFilePageHide = await receiver.evaluate(() => ({
    fileCardHidden: document.querySelector("#secrex-file-result").hidden,
    downloadDisabled: document.querySelector("#secrex-download-file").disabled,
    fileName: document.querySelector("#secrex-file-name").textContent,
    fileSize: document.querySelector("#secrex-file-size").textContent,
  }));
  assert.equal(afterFilePageHide.fileCardHidden, true);
  assert.equal(afterFilePageHide.downloadDisabled, true);
  assert.equal(afterFilePageHide.fileName, "");
  assert.equal(afterFilePageHide.fileSize, "");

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
  await receiver.locator("#secrex-file-result").waitFor({ state: "visible" });
  assert.equal(await receiver.locator("#secrex-result-section").isHidden(), false);
  assert.equal(await receiver.locator("#secrex-result").textContent(), comboText);
  assert.equal(await receiver.locator("#secrex-file-name img").count(), 0);
  assert.equal(await receiver.locator("#secrex-file-name").textContent(), "<img src=x onerror=alert(1)>_report.svg");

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
  await receiver.locator("#secrex-download-file").click();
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
