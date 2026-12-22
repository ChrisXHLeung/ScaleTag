import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright";
import { SUPPORTED_LANGUAGES, htmlLangFor, translate } from "../public/locale.js";

const RED_COLORS = new Set(["rgb(199, 40, 61)", "rgb(201, 22, 44)"]);
const CLI_GUIDE_LANGUAGES = ["en", "zh", "ja", "ko", "fr", "pt", "es", "de", "it"];
const EXPECTED_CLI_INSTALL_CMD = "curl -fsSL https://scaletag.top/cli/install | bash";
const EXPECTED_CLI_RELEASE_TAG = "secrex-cli-8cffe90911de";
const EXPECTED_CLI_DOWNLOADS = [
  {
    platform: "Windows x64 (.zip)",
    href: `https://github.com/ChrisXHLeung/ScaleTag/releases/download/${EXPECTED_CLI_RELEASE_TAG}/${EXPECTED_CLI_RELEASE_TAG}-windows-amd64.zip`,
    sha256: "a071c85467b8f67c8df0b87a0c8af1525ab8fe792ba76da86aa769f666b6613b",
  },
  {
    platform: "Linux x64 (.tar.gz)",
    href: `https://github.com/ChrisXHLeung/ScaleTag/releases/download/${EXPECTED_CLI_RELEASE_TAG}/${EXPECTED_CLI_RELEASE_TAG}-linux-amd64.tar.gz`,
    sha256: "5bae6764c9f53e615141ceebaa847ab3adfda8a700a5ea60aa1300306f396188",
  },
  {
    platform: "macOS arm64 (.tar.gz)",
    href: `https://github.com/ChrisXHLeung/ScaleTag/releases/download/${EXPECTED_CLI_RELEASE_TAG}/${EXPECTED_CLI_RELEASE_TAG}-darwin-arm64.tar.gz`,
    sha256: "cc05966fd3571287b483b5d7d7238dc01a44b3ea3d25420dd74f527d8826c31f",
  },
];
// Verified against release commit 8cffe90911de (cli/README.md:29-103 and cli/internal/cli/app.go:795-863).
const EXPECTED_CLI_EXAMPLES = [
  {
    subcommand: "send",
    title: ["Send a secret", "发送密信"],
    args: "send --message-file ./example-note.txt --expires 1h --url-out ./example.url --password-out ./example.pass --revoke-out ./example-revoke.json",
  },
  {
    subcommand: "receive",
    title: ["Claim and read a secret", "领取并阅读密信"],
    args: "receive --url-file ./example.url --password-file ./example.pass --out ./example-received.txt --session-out ./example-session.json",
  },
  {
    subcommand: "end",
    title: ["End the session and destroy the secret", "结束会话并销毁密信"],
    args: "end --session-file ./example-session.json",
  },
  {
    subcommand: "revoke",
    title: ["Revoke an unopened secret", "撤回未打开的密信"],
    args: "revoke --revoke-file ./example-revoke.json",
  },
];
const EXPECTED_CLI_PLATFORMS = [
  ["unix", "./secrex"],
  ["installed", "secrex"],
  ["windows", ".\\secrex.exe"],
];
const EXPECTED_CLI_SAFETY_TEXT = [
  ["install", "The installer verifies the download and replaces any existing regular file at <code>$HOME/.local/bin/secrex</code> without <code>sudo</code>. Add <code>$HOME/.local/bin</code> to your <code>PATH</code> if needed. For native Windows x64, use the ZIP download and PowerShell instructions in the guide below.", "安装程序会校验下载文件，然后在不使用 <code>sudo</code> 的情况下安装到 <code>$HOME/.local/bin/secrex</code>，如有同名普通文件则替换。必要时请将 <code>$HOME/.local/bin</code> 加入 <code>PATH</code>。原生 Windows x64 请使用下方指南中的 ZIP 下载和 PowerShell 说明。"],
  ["platform", "On Windows, use <code>.\\secrex.exe --help</code> in PowerShell. On Linux or macOS, use <code>./secrex --help</code>. If the file is not executable on Linux or macOS, run <code>chmod +x ./secrex</code> first.", "在 Windows PowerShell 中运行 <code>.\\secrex.exe --help</code>。在 Linux 或 macOS 中运行 <code>./secrex --help</code>；如果文件没有执行权限，请先运行 <code>chmod +x ./secrex</code>。"],
  ["files", "These are example filenames. Keep inputs and outputs in a folder only you can access, and use new names for output files. To keep sensitive data out of shell history and logs, pass filenames on the command line. You can also read one input from standard input, for example with <code>--message-file -</code>, without typing the value into a shell command. Use the file outputs below to keep passwords, codes, and decrypted text out of terminal output.", "以下文件名仅为示例。请将输入和输出文件放在只有你能访问的目录中，并为输出文件使用尚不存在的文件名。为避免敏感数据进入 Shell 历史和日志，命令行只传文件名。也可以通过 <code>--message-file -</code> 等选项从标准输入读取一项数据，不要把实际内容写进 Shell 命令。请按下方示例使用文件输出，避免在终端显示密码、撤回码或解密后的文本。"],
  ["send", "Start with a UTF-8 text file. Share the generated link and password through separate channels, and keep the revoke record for yourself.", "先准备一个 UTF-8 文本文件。通过不同渠道分别发送生成的链接和密码，撤回记录请自己保管。"],
  ["receive", "Save the received link (without a password fragment) and password in separate files. This command saves the decrypted text and an active session record to files.", "将收到的链接（不含密码片段）与密码分别保存为文件。此命令会把解密后的文本和当前阅读会话的记录写入文件。"],
  ["end", "Use the session record saved by receive to destroy the claimed secret on the server. This does not delete your local files.", "使用 receive 保存的会话记录销毁服务器上已领取的密信。本地文件不会被删除。"],
  ["revoke", "If nobody has opened the secret yet, use the private revoke record saved by send instead.", "如果密信还无人打开，发送者可以使用 send 保存的私人撤回记录来撤回。"],
];
// Allowlist only the public safety text present at this commit for logging.
// This does not change the assertions or independently verify translated meaning.
const PUBLIC_SAFETY_LOG_SHA256 = {
  en: "965ceaea54246a073c14607153f6df578683aa6037c071d9f5c45689415200a0",
  zh: "0eb4df1b01c5d3079a8708998cba324c5bd8c3bca7f4eefeeb00e82d1180a247",
  ja: "67744df44dfc145c42f687b3a5d5c283110c540d1de9b55f8592ce3a97a22712",
  ko: "fba397005d58ce965b5bfa5a99fa4fb33cc418aa16a2a33ed82953fcd8f49382",
  fr: "999569be4d483a5447179d1bdf95c8be51ca18e163ac547e75d1cdd021ae00da",
  pt: "a2d76eb2936bd695441bc8b56e0ae72391631d6d6656a2d0f7d8668dcef1c169",
  es: "d9a088f6798490df553d7e844dd963a8efd9506a352ac317e17862717ab94dd2",
  de: "4b4c9b9dc4be0b6b8294da1615ada7a932600edf4f3e7e88693959ea442e3cd7",
  it: "7f230aec759d71dfb7caeaecc7880eb4716a74c71a8e135f26751c2b8dc00b2c",
};
const PUBLIC_RELEASE_SOURCE = "https://github.com/ChrisXHLeung/ScaleTag/releases/tag/secrex-cli-8cffe90911de";
const PUBLIC_SUMS_SOURCE = "https://github.com/ChrisXHLeung/ScaleTag/releases/download/secrex-cli-8cffe90911de/SHA256SUMS.txt";
const CLI_SYNTAX_SOURCE = "https://github.com/ChrisXHLeung/ScaleTag/blob/8cffe90911de8427bbc04f3605912ba333c70400/cli/";
const SAFETY_TEXT_SOURCE = "https://github.com/ChrisXHLeung/ScaleTag/blob/6228f0c97f20cc34e1bd0bc15bc3bf1fab5217b7/";

async function verifySecrexCliGuide(createPage, origin) {
  const evidencePath = join(tmpdir(), "secrex-cli-guide-evidence.log");
  const evidenceLines = [];
  const record = (line) => {
    evidenceLines.push(line);
    console.log(line);
  };
  const cliTab = await createPage({ locale: "en-US", viewport: { width: 390, height: 844 } });
  try {
    assert.deepEqual(SUPPORTED_LANGUAGES, CLI_GUIDE_LANGUAGES);
    await cliTab.goto(origin + "/secrex");
    const installSection = cliTab.locator("#secrex-cli-install");
    const installField = installSection.locator("textarea");
    const installCopyBtn = installSection.locator("button");
    const installStatus = installSection.locator('[role="status"]');
    const guide = cliTab.locator("#secrex-cli-guide");
    const guideSummary = cliTab.locator("#secrex-cli-guide > summary");
    const checksums = cliTab.locator("#secrex-cli-guide .secrex-cli-checksums");
    const checksumsSummary = cliTab.locator("#secrex-cli-guide .secrex-cli-checksums > summary");
    await installSection.waitFor();
    await guide.waitFor();

    // 1. Default collapsed state for CLI guide and nested checksums disclosure.
    const defaultGuideOpen = await guide.evaluate((el) => el.open);
    const defaultChecksumsOpen = await checksums.evaluate((el) => el.open);
    assert.equal(defaultGuideOpen, false);
    assert.equal(defaultChecksumsOpen, false);
    assert.equal(await guide.locator(".secrex-cli-downloads").isVisible(), false);
    record(
      `secrex_cli_guide check=default_collapsed open=${defaultGuideOpen} checksums_open=${defaultChecksumsOpen}`,
    );

    // 2. Expand and collapse interaction.
    await guideSummary.click();
    const afterExpand = await guide.evaluate((el) => el.open);
    assert.equal(afterExpand, true);
    assert.equal(await guide.locator(".secrex-cli-downloads").isVisible(), true);
    await guideSummary.click();
    const afterCollapse = await guide.evaluate((el) => el.open);
    assert.equal(afterCollapse, false);
    assert.equal(await guide.locator(".secrex-cli-downloads").isVisible(), false);
    await guideSummary.click();
    assert.equal(await guide.evaluate((el) => el.open), true);
    record(
      `secrex_cli_guide check=expand_collapse after_expand=${afterExpand} after_collapse=${afterCollapse}`,
    );

    // 3. Preferred install command verbatim match.
    const visibleInstallCmd = await installField.inputValue();
    assert.equal(visibleInstallCmd, EXPECTED_CLI_INSTALL_CMD);
    record(
      `secrex_cli_guide check=preferred_install_command match=exact command="${visibleInstallCmd}"`,
    );

    // 4. Three direct download links and checksums matching release secrex-cli-8cffe90911de.
    const renderedLinks = await guide.locator(".secrex-cli-downloads a").evaluateAll((links) =>
      links.map((a) => ({ platform: a.textContent.trim(), href: a.getAttribute("href") })),
    );
    for (const [i, expected] of EXPECTED_CLI_DOWNLOADS.entries()) {
      const actual = renderedLinks[i];
      const matches = actual?.platform === expected.platform && actual?.href === expected.href;
      record(JSON.stringify({ check: "release_url", asset: i, expected: expected.href, actual: matches ? expected.href : "[redacted]", source: PUBLIC_RELEASE_SOURCE }));
    }
    assert.deepEqual(
      renderedLinks,
      EXPECTED_CLI_DOWNLOADS.map(({ platform, href }) => ({ platform, href })),
    );
    await checksumsSummary.click();
    assert.equal(await checksums.evaluate((el) => el.open), true);
    const renderedChecksums = await checksums.locator("dd code").allTextContents();
    for (const [i, expected] of EXPECTED_CLI_DOWNLOADS.entries()) {
      record(JSON.stringify({ check: "release_sha256", asset: i, expected: expected.sha256, actual: renderedChecksums[i] === expected.sha256 ? expected.sha256 : "[redacted]", source: PUBLIC_SUMS_SOURCE, release: PUBLIC_RELEASE_SOURCE }));
    }
    assert.deepEqual(
      renderedChecksums,
      EXPECTED_CLI_DOWNLOADS.map(({ sha256 }) => sha256),
    );
    record(
      `secrex_cli_guide check=release_direct_links tag=${EXPECTED_CLI_RELEASE_TAG} count=${renderedLinks.length} targets=windows-amd64.zip,linux-amd64.tar.gz,darwin-arm64.tar.gz checksums=${renderedChecksums.length}`,
    );

    // 5. send/receive/end/revoke example commands across all platform choices (fictional file inputs only).
    const platformSelect = guide.locator("#secrex-cli-platform");
    for (const [platformValue, executable] of EXPECTED_CLI_PLATFORMS) {
      await platformSelect.selectOption(platformValue);
      const renderedExamples = await guide.locator(".secrex-cli-example textarea").evaluateAll((fields) =>
        fields.map((field) => field.value),
      );
      for (const [i, example] of EXPECTED_CLI_EXAMPLES.entries()) {
        const matches = renderedExamples[i] === `${executable} ${example.args}`;
        const expected = `${executable} ${example.args}`;
        record(JSON.stringify({ check: "example_full", platform: platformValue, command: example.subcommand, expected, actual: matches ? expected : "[redacted]", fictional_inputs: true, readme_source: `${CLI_SYNTAX_SOURCE}README.md`, implementation_source: `${CLI_SYNTAX_SOURCE}internal/cli/app.go` }));
      }
      assert.deepEqual(
        renderedExamples,
        EXPECTED_CLI_EXAMPLES.map(({ args }) => `${executable} ${args}`),
      );
      for (const cmd of renderedExamples) {
        assert.match(cmd, /\.\/example-/);
        assert.doesNotMatch(cmd, /--password\s|--message\s|--token\s|#/);
      }
    }
    await platformSelect.selectOption("unix");
    record(
      `secrex_cli_guide check=command_examples release=8cffe90911de subcommands=${EXPECTED_CLI_EXAMPLES.map((e) => e.subcommand).join(",")} platforms=${EXPECTED_CLI_PLATFORMS.map(([p]) => p).join(",")} fictional_inputs=true`,
    );

    // 6. Copy buttons match visible text and degrade cleanly when clipboard access is denied.
    await cliTab.evaluate(() => {
      window.__cliCopied = [];
      navigator.clipboard.writeText = async (value) => {
        window.__cliCopied.push(value);
      };
    });
    await installCopyBtn.click();
    await installStatus.filter({ hasText: "Copied." }).waitFor();
    assert.equal(await cliTab.evaluate(() => window.__cliCopied.at(-1)), visibleInstallCmd);
    for (let i = 0; i < EXPECTED_CLI_EXAMPLES.length; i++) {
      const example = guide.locator(".secrex-cli-example").nth(i);
      const visibleCmd = await example.locator("textarea").inputValue();
      await cliTab.locator(`#secrex-cli-copy-${i}`).click();
      await example.locator('[role="status"]').filter({ hasText: "Copied." }).waitFor();
      assert.equal(await cliTab.evaluate(() => window.__cliCopied.at(-1)), visibleCmd);
    }
    await cliTab.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("Clipboard denied"));
    });
    await installCopyBtn.click();
    await installStatus.filter({ hasText: "Use your browser’s copy command." }).waitFor();
    const installFallback = await cliTab.evaluate(() => {
      const field = document.querySelector("#secrex-cli-install textarea");
      return {
        focused: document.activeElement === field,
        selectionStart: field.selectionStart,
        selectionEnd: field.selectionEnd,
        length: field.value.length,
      };
    });
    assert.equal(installFallback.focused, true);
    assert.equal(installFallback.selectionStart, 0);
    assert.equal(installFallback.selectionEnd, installFallback.length);

    await cliTab.locator("#secrex-cli-copy-0").click();
    await guide
      .locator(".secrex-cli-example")
      .nth(0)
      .locator('[role="status"]')
      .filter({ hasText: "Use your browser’s copy command." })
      .waitFor();
    const exampleFallback = await cliTab.evaluate(() => {
      const field = document.querySelector(".secrex-cli-example textarea");
      return {
        focused: document.activeElement === field,
        selectionStart: field.selectionStart,
        selectionEnd: field.selectionEnd,
        length: field.value.length,
      };
    });
    assert.equal(exampleFallback.focused, true);
    assert.equal(exampleFallback.selectionStart, 0);
    assert.equal(exampleFallback.selectionEnd, exampleFallback.length);
    record(
      `secrex_cli_guide check=copy_and_fallback install_copy=match examples_copy=${EXPECTED_CLI_EXAMPLES.length}/${EXPECTED_CLI_EXAMPLES.length} clipboard_denied_feedback=ok selection_fallback=ok`,
    );

    // 7. Mobile viewport usability (390x844 and 320x844): no horizontal overflow, expand/copy clickable.
    await cliTab.evaluate(() => {
      window.__cliCopiedMobile = [];
      navigator.clipboard.writeText = async (value) => {
        window.__cliCopiedMobile.push(value);
      };
    });
    const mobileViewports = [
      { width: 390, height: 844 },
      { width: 320, height: 844 },
    ];
    for (const vp of mobileViewports) {
      await cliTab.setViewportSize(vp);
      if (await guide.evaluate((el) => el.open)) await guideSummary.click();
      assert.equal(await guide.evaluate((el) => el.open), false);
      assert.equal(
        await cliTab.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `Collapsed CLI guide overflow at ${vp.width}x${vp.height}`,
      );
      await guideSummary.click();
      assert.equal(await guide.evaluate((el) => el.open), true);
      assert.equal(
        await cliTab.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `Expanded CLI guide overflow at ${vp.width}x${vp.height}`,
      );
      const mobileButtons = await cliTab.evaluate(() =>
        [
          document.querySelector("#secrex-cli-install button"),
          document.querySelector("#secrex-cli-copy-0"),
        ].map((btn) => {
          const r = btn.getBoundingClientRect();
          return { width: r.width, height: r.height, left: r.left, right: r.right, innerWidth };
        }),
      );
      for (const box of mobileButtons) {
        assert.ok(box.width > 0 && box.height > 0, `Hidden mobile CLI button at ${vp.width}px`);
        assert.ok(box.left >= 0 && box.right <= box.innerWidth + 1, `Offscreen mobile CLI button at ${vp.width}px`);
      }
      const beforeMobileCopies = await cliTab.evaluate(() => window.__cliCopiedMobile.length);
      await installCopyBtn.click();
      await installStatus.filter({ hasText: "Copied." }).waitFor();
      await cliTab.locator("#secrex-cli-copy-0").click();
      await guide.locator(".secrex-cli-example").nth(0).locator('[role="status"]').filter({ hasText: "Copied." }).waitFor();
      await cliTab.waitForFunction((expectedLen) => window.__cliCopiedMobile.length >= expectedLen, beforeMobileCopies + 2);
      const copiedOnMobile = await cliTab.evaluate((start) => window.__cliCopiedMobile.slice(start), beforeMobileCopies);
      assert.deepEqual(copiedOnMobile, [
        EXPECTED_CLI_INSTALL_CMD,
        `${EXPECTED_CLI_PLATFORMS[0][1]} ${EXPECTED_CLI_EXAMPLES[0].args}`,
      ]);
      await guideSummary.click();
      assert.equal(await guide.evaluate((el) => el.open), false);
    }
    await cliTab.setViewportSize({ width: 390, height: 844 });
    record(
      `secrex_cli_guide check=mobile_usability viewports=${mobileViewports.map((v) => `${v.width}x${v.height}`).join(",")} horizontal_overflow=false expand_clickable=true copy_clickable=true`,
    );

    // 8. All 9 languages switch cleanly without fallback to English or broken copy/labels.
    await cliTab.goto(origin + "/secrex");
    await guide.waitFor();
    const localizedChecks = [
      ["installTitle", "Install the Secrex CLI", "安装 Secrex CLI"],
      ["installCopy", "Copy install command", "复制安装命令"],
      ["guideSummary", "Secrex command-line guide", "Secrex 命令行指南"],
      ["downloadHeading", "Download and run", "下载并运行"],
      ["checksumsSummary", "Download checksums (SHA-256)", "下载校验值（SHA-256）"],
      ["examplesHeading", "Command examples", "命令示例"],
      ["platformLabel", "Platform for examples", "示例适用平台"],
      ["installedOption", "Installed on PATH", "已安装并加入 PATH"],
      ["copyCommand", "Copy command", "复制命令"],
      ...EXPECTED_CLI_EXAMPLES.map((ex, index) => [`exampleTitle${index}`, ex.title[0], ex.title[1]]),
    ];
    let fallbackToEnCount = 0;
    for (const lang of CLI_GUIDE_LANGUAGES) {
      if (lang !== "en") {
        const loaded = cliTab.waitForEvent("load");
        await cliTab.locator("#language-select").selectOption(lang);
        await loaded;
        await guide.waitFor();
      }
      assert.equal(await cliTab.evaluate(() => document.documentElement.lang), htmlLangFor(lang));
      assert.equal(await guide.evaluate((el) => el.open), false, `Expected collapsed CLI guide after switching to ${lang}`);
      assert.equal(await installField.inputValue(), EXPECTED_CLI_INSTALL_CMD);
      await guideSummary.click();
      assert.equal(await guide.evaluate((el) => el.open), true);
      assert.equal(
        await cliTab.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
        `Horizontal overflow in locale ${lang} at 390px`,
      );
      const actual = await cliTab.evaluate(() => {
        const guideEl = document.querySelector("#secrex-cli-guide");
        const headings = [...guideEl.querySelectorAll(":scope > h3")];
        const paragraphs = [...guideEl.querySelectorAll(":scope > p")];
        const descriptions = [...guideEl.querySelectorAll(".secrex-cli-example > p")];
        return {
          installTitle: document.querySelector("#secrex-cli-install-title")?.textContent?.trim(),
          installCopy: document.querySelector("#secrex-cli-install button")?.textContent?.trim(),
          guideSummary: guideEl.querySelector(":scope > summary")?.textContent?.trim(),
          downloadHeading: headings[0]?.textContent?.trim(),
          checksumsSummary: guideEl.querySelector(".secrex-cli-checksums > summary")?.textContent?.trim(),
          examplesHeading: headings[1]?.textContent?.trim(),
          platformLabel: guideEl.querySelector('label[for="secrex-cli-platform"]')?.textContent?.trim(),
          installedOption: guideEl.querySelector('#secrex-cli-platform option[value="installed"]')?.textContent?.trim(),
          copyCommand: guideEl.querySelector("#secrex-cli-copy-0")?.textContent?.trim(),
          exampleTitle0: guideEl.querySelector("#secrex-cli-title-0")?.textContent?.trim(),
          exampleTitle1: guideEl.querySelector("#secrex-cli-title-1")?.textContent?.trim(),
          exampleTitle2: guideEl.querySelector("#secrex-cli-title-2")?.textContent?.trim(),
          exampleTitle3: guideEl.querySelector("#secrex-cli-title-3")?.textContent?.trim(),
          safety: {
            install: document.querySelector("#secrex-cli-install > p:last-child")?.innerHTML.trim(),
            platform: paragraphs[1]?.innerHTML.trim(),
            files: paragraphs[2]?.innerHTML.trim(),
            send: descriptions[0]?.innerHTML.trim(),
            receive: descriptions[1]?.innerHTML.trim(),
            end: descriptions[2]?.innerHTML.trim(),
            revoke: descriptions[3]?.innerHTML.trim(),
          },
        };
      });
      for (const [key, enText, zhText] of localizedChecks) {
        const expectedText = translate(lang, enText, zhText);
        assert.equal(actual[key], expectedText, `Locale ${lang} mismatch on ${key}`);
        assert.ok(actual[key].length > 0, `Empty ${key} in locale ${lang}`);
        if (lang !== "en" && actual[key] === enText) fallbackToEnCount++;
      }
      const publicSafetyValues = EXPECTED_CLI_SAFETY_TEXT.map(([, enText, zhText]) => translate(lang, enText, zhText));
      const publicSafetyAllowed = createHash("sha256").update(JSON.stringify(publicSafetyValues)).digest("hex") === PUBLIC_SAFETY_LOG_SHA256[lang];
      for (const [key, enText, zhText] of EXPECTED_CLI_SAFETY_TEXT) {
        const expected = translate(lang, enText, zhText);
        const matches = actual.safety[key] === expected;
        const localized = lang === "en" || expected !== enText;
        record(JSON.stringify({ check: "safety_text", lang, item: key, expected: publicSafetyAllowed ? expected : "[redacted]", actual: publicSafetyAllowed && matches && localized ? expected : "[redacted]", expected_source: `${SAFETY_TEXT_SOURCE}${lang === "en" || lang === "zh" ? "test/secrex.browser.mjs" : "public/locale-translations.js"}`, translation_limit: lang === "en" || lang === "zh" ? "fixed_test_text" : "shared_product_translation_not_independent" }));
        assert.equal(matches && localized, true, `Safety text mismatch or fallback: ${lang} ${key}`);
      }
      await cliTab.evaluate(() => {
        navigator.clipboard.writeText = async () => {};
      });
      await installCopyBtn.click();
      const expectedCopied = translate(lang, "Copied.", "已复制。");
      await installStatus.filter({ hasText: expectedCopied }).waitFor();
      if (lang !== "en" && expectedCopied === "Copied.") fallbackToEnCount++;
    }
    assert.equal(fallbackToEnCount, 0);
    record(
      `secrex_cli_guide check=locales_switched count=${CLI_GUIDE_LANGUAGES.length} languages=${CLI_GUIDE_LANGUAGES.join(",")} fallback_to_en=${fallbackToEnCount}`,
    );
  } finally {
    await writeFile(evidencePath, `${evidenceLines.join("\n")}\n`, "utf8").catch(() => {});
    await cliTab.close().catch(() => {});
  }
}

function makeTestPng(width = 16, height = 16) {
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = 23;
    row[2 + x * 3] = 70;
    row[3 + x * 3] = 162;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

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
  const wrongPwStyle = await receiver.locator(".secrex-status.is-error").evaluate((el) => ({
    color: getComputedStyle(el).color,
    bg: getComputedStyle(el).backgroundColor,
    invalid: document.querySelector("#secrex-password").classList.contains("is-invalid"),
    ariaInvalid: document.querySelector("#secrex-password").getAttribute("aria-invalid"),
  }));
  assert.ok(RED_COLORS.has(wrongPwStyle.color), `Expected red status on wrong password, got ${wrongPwStyle.color}`);
  assert.equal(wrongPwStyle.bg, "rgb(255, 242, 244)");
  assert.equal(wrongPwStyle.invalid, true);
  assert.equal(wrongPwStyle.ariaInvalid, "true");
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
  const revokeButton = revokeTab.getByRole("button", { name: "Revoke unopened secret" });
  await revokeInput.fill("invalid-revoke-code");
  await revokeButton.click();
  await revokeTab.locator(".secrex-revoke-status.is-error").filter({ hasText: /Enter the complete private revoke code/ }).waitFor();
  const invalidRevokeColor = await revokeTab.locator(".secrex-revoke-status.is-error").evaluate((el) => getComputedStyle(el).color);
  assert.ok(RED_COLORS.has(invalidRevokeColor), `Expected red revoke error, got ${invalidRevokeColor}`);
  await revokeInput.fill(openedCode);
  await revokeButton.click();
  await revokeTab.getByRole("status").filter({ hasText: /cannot be revoked/ }).waitFor();
  const unavailableRevokeColor = await revokeTab.locator(".secrex-revoke-status.is-error").evaluate((el) => getComputedStyle(el).color);
  assert.ok(RED_COLORS.has(unavailableRevokeColor), `Expected red revoke error, got ${unavailableRevokeColor}`);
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
  await verifySecrexCliGuide(page, origin);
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
  assert.equal(await sender.locator("#secrex-file-list img").count(), 0);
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

  // 1. Title-only secret is rejected without any POST request, and .secrex-status.is-error renders red.
  const titleMarker = "secrex-title-marker-" + randomBytes(8).toString("hex");
  const unsafeTitle = `<img src=x onerror=alert(1)> ${titleMarker}`;
  await sender.locator("#secrex-title").fill(unsafeTitle);
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.locator(".secrex-status.is-error").filter({ hasText: "Enter text or attach a file to share." }).waitFor();
  const emptySubmitStyle = await sender.locator(".secrex-status.is-error").evaluate((el) => ({
    color: getComputedStyle(el).color,
    bg: getComputedStyle(el).backgroundColor,
    textInvalid: document.querySelector("#secrex-text").classList.contains("is-invalid"),
    textAriaInvalid: document.querySelector("#secrex-text").getAttribute("aria-invalid"),
  }));
  assert.ok(RED_COLORS.has(emptySubmitStyle.color), `Expected red status on empty submit, got ${emptySubmitStyle.color}`);
  assert.equal(emptySubmitStyle.bg, "rgb(255, 242, 244)");
  assert.equal(emptySubmitStyle.textInvalid, true);
  assert.equal(emptySubmitStyle.textAriaInvalid, "true");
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
  // Adding 2 more exceeds 3 -> rejected without mutating existing 2, #secrex-file-error shows red alert, dropzone gains .is-error.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "gamma.txt", mimeType: "text/plain", buffer: Buffer.from("gamma") },
    { name: "delta.txt", mimeType: "text/plain", buffer: Buffer.from("delta") },
  ]);
  const fileError = sender.locator("#secrex-file-error");
  await fileError.waitFor({ state: "visible" });
  const tooManyState = await sender.evaluate(() => {
    const err = document.querySelector("#secrex-file-error");
    const dropzone = document.querySelector("#secrex-dropzone");
    const count = document.querySelector("#secrex-file-count");
    const input = document.querySelector("#secrex-file");
    return {
      role: err.getAttribute("role"),
      hidden: err.hidden,
      text: err.textContent,
      color: getComputedStyle(err).color,
      bg: getComputedStyle(err).backgroundColor,
      dropzoneError: dropzone.classList.contains("is-error"),
      countError: count.classList.contains("is-error"),
      ariaInvalid: input.getAttribute("aria-invalid"),
    };
  });
  assert.equal(tooManyState.role, "alert");
  assert.equal(tooManyState.hidden, false);
  assert.ok(tooManyState.text.includes("You can attach up to 3 files."));
  assert.ok(tooManyState.text.includes("(4 / 3)"));
  assert.ok(RED_COLORS.has(tooManyState.color), `Expected red color for #secrex-file-error, got ${tooManyState.color}`);
  assert.equal(tooManyState.bg, "rgb(255, 242, 244)");
  assert.equal(tooManyState.dropzoneError, true);
  assert.equal(tooManyState.countError, true);
  assert.equal(tooManyState.ariaInvalid, "true");
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt"],
  );
  // Adding 1 oversized (> 1 MiB) -> rejected without mutating existing 2; #secrex-file-error shows filename + formatted size.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "too-big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(1024 * 1024 + 256 * 1024, 0x55) },
  ]);
  await fileError.filter({ hasText: "too-big.bin" }).waitFor({ state: "visible" });
  const oversizedState = await sender.evaluate(() => {
    const err = document.querySelector("#secrex-file-error");
    const dropzone = document.querySelector("#secrex-dropzone");
    const input = document.querySelector("#secrex-file");
    return {
      role: err.getAttribute("role"),
      hidden: err.hidden,
      text: err.textContent,
      color: getComputedStyle(err).color,
      bg: getComputedStyle(err).backgroundColor,
      dropzoneError: dropzone.classList.contains("is-error"),
      ariaInvalid: input.getAttribute("aria-invalid"),
    };
  });
  assert.equal(oversizedState.role, "alert");
  assert.equal(oversizedState.hidden, false);
  assert.ok(oversizedState.text.includes("Each file must be 1 MiB or smaller."));
  assert.ok(oversizedState.text.includes("too-big.bin — 1.25 MiB (> 1 MiB)"));
  assert.ok(RED_COLORS.has(oversizedState.color), `Expected red color for #secrex-file-error, got ${oversizedState.color}`);
  assert.equal(oversizedState.bg, "rgb(255, 242, 244)");
  assert.equal(oversizedState.dropzoneError, true);
  assert.equal(oversizedState.ariaInvalid, "true");
  assert.deepEqual(
    await sender.locator("#secrex-file-list .secrex-file-item-name").allTextContents(),
    ["alpha.txt", "beta.txt"],
  );
  // Adding 1 valid file brings total to 3 and clears file error state.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "gamma.txt", mimeType: "text/plain", buffer: Buffer.from("gamma") },
  ]);
  assert.equal(await sender.locator("#secrex-file-error").isHidden(), true);
  assert.equal(await sender.locator("#secrex-dropzone").evaluate((el) => el.classList.contains("is-error")), false);
  assert.equal(await sender.locator("#secrex-file").getAttribute("aria-invalid"), null);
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

test("Secrex renders PNG blob thumbnails (not SVG), live countdown, zero CSP violations, and revokes object URLs on cleanup", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "secrex-preview-browser-"));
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

  const consoleErrors = [], pageErrors = [];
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
    await tab.addInitScript(() => {
      window.__cspViolations = [];
      window.__createdBlobUrls = [];
      window.__revokedBlobUrls = [];
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (obj) => {
        const url = origCreate(obj);
        window.__createdBlobUrls.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        window.__revokedBlobUrls.push(url);
        return origRevoke(url);
      };
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations.push(event.violatedDirective);
      });
    });
    return tab;
  }

  const pngBytes = makeTestPng(24, 24);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="red"/></svg>', "utf8");
  const sender = await page({ locale: "en-US" });
  const receiver = await page({ locale: "en-US" });
  const receiverPagehide = await page({ locale: "en-US" });

  await sender.goto(origin + "/secrex");

  // 1. PNG renders blob: <img> thumbnail on Compose, SVG does NOT render <img>; remove & clear revoke object URLs.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "photo.png", mimeType: "image/png", buffer: pngBytes },
    { name: "diagram.svg", mimeType: "image/svg+xml", buffer: svgBytes },
  ]);
  await sender.waitForFunction(() => {
    const img = document.querySelector("#secrex-file-list img.secrex-file-thumb");
    return img && img.complete && img.naturalWidth === 24;
  });
  const composePreview = await sender.evaluate(() => {
    const items = [...document.querySelectorAll("#secrex-file-list .secrex-file-item")];
    return items.map((item) => ({
      name: item.querySelector(".secrex-file-item-name")?.textContent,
      imgSrc: item.querySelector("img.secrex-file-thumb")?.getAttribute("src") ?? null,
      imgCount: item.querySelectorAll("img").length,
      badge: item.querySelector(".secrex-file-badge")?.textContent ?? null,
    }));
  });
  assert.equal(composePreview.length, 2);
  assert.equal(composePreview[0].name, "photo.png");
  assert.match(composePreview[0].imgSrc, /^blob:/);
  assert.equal(composePreview[0].imgCount, 1);
  assert.equal(composePreview[1].name, "diagram.svg");
  assert.equal(composePreview[1].imgCount, 0);
  assert.equal(composePreview[1].badge, "SVG");
  assert.deepEqual(await sender.evaluate(() => window.__cspViolations), []);

  // Removing PNG individually clears its <img> and revokes its blob: URL.
  await sender.locator("#secrex-file-list .secrex-file-remove").first().click();
  assert.equal(await sender.locator("#secrex-file-list img").count(), 0);
  assert.equal(await sender.evaluate(() => window.__createdBlobUrls.every((u) => window.__revokedBlobUrls.includes(u))), true);

  // Re-attach PNG then Clear files clears <img> and revokes all blob: URLs.
  await sender.locator("#secrex-file").setInputFiles([
    { name: "photo.png", mimeType: "image/png", buffer: pngBytes },
  ]);
  await sender.waitForFunction(() => document.querySelectorAll("#secrex-file-list img.secrex-file-thumb").length === 1);
  await sender.locator("#secrex-file-clear").click();
  assert.equal(await sender.locator("#secrex-file-list img").count(), 0);
  assert.equal(await sender.evaluate(() => window.__createdBlobUrls.every((u) => window.__revokedBlobUrls.includes(u))), true);

  // 2. Attach PNG + SVG with title + text, check overflow at 1440/390/320, create secret -> revokes compose URLs.
  await sender.locator("#secrex-title").fill("Preview Secret");
  await sender.getByLabel("Secret text", { exact: true }).fill("Raster PNG thumbnail check");
  await sender.locator("#secrex-file").setInputFiles([
    { name: "photo.png", mimeType: "image/png", buffer: pngBytes },
    { name: "diagram.svg", mimeType: "image/svg+xml", buffer: svgBytes },
  ]);
  await sender.waitForFunction(() => {
    const img = document.querySelector("#secrex-file-list img.secrex-file-thumb");
    return img && img.complete && img.naturalWidth === 24;
  });
  for (const width of [1440, 390, 320]) {
    await sender.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await sender.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Compose preview overflow at ${width}px`);
  }
  await sender.setViewportSize({ width: 1440, height: 900 });

  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  assert.equal(await sender.locator("#secrex-file-list img").count(), 0);
  assert.equal(await sender.evaluate(() => window.__createdBlobUrls.every((u) => window.__revokedBlobUrls.includes(u))), true);
  assert.deepEqual(await sender.evaluate(() => window.__cspViolations), []);

  const shareUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const sharePassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  // 3. Reading view: live #secrex-countdown-bar, PNG blob: thumbnail, no SVG <img>, overflow checks, End and destroy cleanup.
  await receiver.goto(shareUrl);
  await receiver.getByLabel("Share password").fill(sharePassword);
  await receiver.getByRole("button", { name: "View secret" }).click();
  await receiver.locator("#secrex-countdown-bar").waitFor({ state: "visible" });
  const initialCountdown = await receiver.locator("#secrex-countdown-value").textContent();
  assert.match(initialCountdown, /^\d{2}:\d{2}$/);
  await receiver.waitForFunction(
    (prev) => {
      const val = document.querySelector("#secrex-countdown-value")?.textContent ?? "";
      return /^\d{2}:\d{2}$/.test(val) && val !== prev;
    },
    initialCountdown,
  );
  await receiver.waitForFunction(() => {
    const img = document.querySelector("#secrex-file-list-result img.secrex-file-thumb");
    return img && img.complete && img.naturalWidth === 24;
  });
  const readPreview = await receiver.evaluate(() => {
    const cards = [...document.querySelectorAll("#secrex-file-list-result .secrex-file-card")];
    return cards.map((card) => ({
      name: card.querySelector(".secrex-file-name")?.textContent,
      imgSrc: card.querySelector("img.secrex-file-thumb")?.getAttribute("src") ?? null,
      imgCount: card.querySelectorAll("img").length,
      badge: card.querySelector(".secrex-file-badge")?.textContent ?? null,
    }));
  });
  assert.equal(readPreview.length, 2);
  assert.equal(readPreview[0].name, "photo.png");
  assert.match(readPreview[0].imgSrc, /^blob:/);
  assert.equal(readPreview[0].imgCount, 1);
  assert.equal(readPreview[1].name, "diagram.svg");
  assert.equal(readPreview[1].imgCount, 0);
  assert.equal(readPreview[1].badge, "SVG");
  assert.deepEqual(await receiver.evaluate(() => window.__cspViolations), []);

  for (const width of [1440, 390, 320]) {
    await receiver.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    assert.equal(await receiver.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Reading preview overflow at ${width}px`);
  }
  await receiver.setViewportSize({ width: 1440, height: 900 });

  await receiver.locator("#secrex-end").click();
  await receiver.getByRole("status").filter({ hasText: "Secret destroyed." }).waitFor();
  assert.equal(await receiver.locator("#secrex-file-list-result img").count(), 0);
  assert.equal(await receiver.locator("#secrex-countdown-value").textContent(), "");
  assert.equal(await receiver.evaluate(() => window.__createdBlobUrls.length > 0 && window.__createdBlobUrls.every((u) => window.__revokedBlobUrls.includes(u))), true);

  // 4. Separate round-trip for pagehide cleanup of PNG thumbnail and countdown timer.
  await sender.goto(origin + "/secrex");
  await sender.locator("#secrex-file").setInputFiles([
    { name: "pagehide.png", mimeType: "image/png", buffer: pngBytes },
  ]);
  await sender.getByRole("button", { name: "Create secret" }).click();
  await sender.getByLabel("Share link", { exact: true }).waitFor();
  const phUrl = await sender.getByLabel("Share link", { exact: true }).inputValue();
  const phPassword = await sender.getByLabel("Share password", { exact: true }).inputValue();

  await receiverPagehide.goto(phUrl);
  await receiverPagehide.getByLabel("Share password").fill(phPassword);
  await receiverPagehide.getByRole("button", { name: "View secret" }).click();
  await receiverPagehide.locator("#secrex-countdown-bar").waitFor({ state: "visible" });
  await receiverPagehide.waitForFunction(() => {
    const img = document.querySelector("#secrex-file-list-result img.secrex-file-thumb");
    return img && img.complete && img.naturalWidth === 24;
  });
  await receiverPagehide.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.equal(await receiverPagehide.locator("#secrex-file-list-result img").count(), 0);
  assert.equal(await receiverPagehide.locator("#secrex-countdown-value").textContent(), "");
  assert.equal(await receiverPagehide.evaluate(() => window.__createdBlobUrls.length > 0 && window.__createdBlobUrls.every((u) => window.__revokedBlobUrls.includes(u))), true);
  assert.deepEqual(await receiverPagehide.evaluate(() => window.__cspViolations), []);

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
