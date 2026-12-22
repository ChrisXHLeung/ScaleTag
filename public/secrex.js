import { renderIntroDescription, renderIntroFlow } from "/help.js";
import { t, icons, date, postKindSwitch, setActiveNav } from "/common.js";
import {
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  MAX_TITLE_BYTES,
  MAX_TITLE_CHARS,
  decryptSecretBundle,
  deriveClaim,
  encryptSecretBundle,
  generateRevokeCredentials,
  generateSessionToken,
  isValidId,
  isValidPassword,
  sanitizeFileName,
  sanitizeTitle,
} from "./secrex-crypto.js";

const main = document.querySelector("main");
const guideLink = document.querySelector("[data-feature-guide]");
if (guideLink) guideLink.textContent = t("Feature guide", "功能指南");
const utf8Encoder = new TextEncoder();
const PREVIEWABLE_RASTER_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

function isPreviewableRasterImage(file) {
  const mime = String(file?.type ?? "").trim().toLowerCase();
  return PREVIEWABLE_RASTER_TYPES.has(mime);
}

function getFileExtensionBadge(filename) {
  const safe = sanitizeFileName(filename);
  const dot = safe.lastIndexOf(".");
  if (dot > 0 && dot < safe.length - 1) {
    const ext = safe
      .slice(dot + 1)
      .replace(/[^A-Za-z0-9]/g, "")
      .toUpperCase();
    if (ext.length > 0 && ext.length <= 5) return ext;
  }
  return "FILE";
}

function createFilePreview(file, trackedUrls) {
  if (isPreviewableRasterImage(file)) {
    const source =
      file instanceof Blob
        ? file
        : new Blob([file.bytes], {
            type: String(file.type ?? "").trim().toLowerCase(),
          });
    const url = URL.createObjectURL(source);
    trackedUrls.add(url);
    const thumb = document.createElement("img");
    thumb.className = "secrex-file-thumb";
    thumb.src = url;
    thumb.alt = "";
    return thumb;
  }
  const badge = document.createElement("span");
  badge.className = "secrex-file-badge";
  badge.setAttribute("aria-hidden", "true");
  badge.textContent = getFileExtensionBadge(file?.name);
  return badge;
}

function setStatus(el, text, tone = "") {
  if (!el) return;
  const value = text ?? "";
  el.textContent = value;
  el.classList.toggle("is-error", tone === "error" && value.length > 0);
  el.classList.toggle("is-success", tone === "success" && value.length > 0);
  el.classList.toggle("is-busy", tone === "busy" && value.length > 0);
}

function setFieldInvalid(field, invalid) {
  if (!field) return;
  field.classList.toggle("is-invalid", Boolean(invalid));
  if (invalid) field.setAttribute("aria-invalid", "true");
  else field.removeAttribute("aria-invalid");
}

function formatCountdown(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

async function post(path, payload, headers = {}) {
  const result = await fetch("/api/secrex" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!result.ok) {
    if (result.status === 404) throw new Error("UNAVAILABLE");
    if (result.status === 429) throw new Error("BUSY");
    throw new Error("REQUEST_FAILED");
  }
  return result.status === 204 ? undefined : result.json();
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kib = bytes / 1024;
    return `${kib >= 10 || Number.isInteger(kib) ? Math.round(kib) : kib.toFixed(1).replace(/\.0$/, "")} KiB`;
  }
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(2).replace(/\.?0+$/, "")} MiB`;
}

function copy(button, field, status, onSuccess) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      onSuccess?.(button);
      setStatus(status, t("Copied.", "已复制。"), "success");
    } catch {
      field.focus();
      field.select();
      setStatus(
        status,
        t(
          "Use your browser’s copy command.",
          "请使用浏览器的复制功能。",
        ),
      );
    }
  });
}

const cliDownloadBase =
  "https://github.com/ChrisXHLeung/ScaleTag/releases/download/secrex-cli-8cffe90911de/secrex-cli-8cffe90911de";
const cliExecutables = { unix: "./secrex", installed: "secrex", windows: ".\\secrex.exe" };
const cliInstallCommand = "curl -fsSL https://scaletag.top/cli/install | bash";
const cliDownloads = [
  {
    platform: "Windows x64 (.zip)",
    file: "windows-amd64.zip",
    sha256: "a071c85467b8f67c8df0b87a0c8af1525ab8fe792ba76da86aa769f666b6613b",
  },
  {
    platform: "Linux x64 (.tar.gz)",
    file: "linux-amd64.tar.gz",
    sha256: "5bae6764c9f53e615141ceebaa847ab3adfda8a700a5ea60aa1300306f396188",
  },
  {
    platform: "macOS arm64 (.tar.gz)",
    file: "darwin-arm64.tar.gz",
    sha256: "cc05966fd3571287b483b5d7d7238dc01a44b3ea3d25420dd74f527d8826c31f",
  },
];

const cliExamples = [
  {
    args: "send --message-file ./example-note.txt --expires 1h --url-out ./example.url --password-out ./example.pass --revoke-out ./example-revoke.json",
    title: t("Send a secret", "发送密信"),
    description: t(
      "Start with a UTF-8 text file. Share the generated link and password through separate channels, and keep the revoke record for yourself.",
      "先准备一个 UTF-8 文本文件。通过不同渠道分别发送生成的链接和密码，撤回记录请自己保管。",
    ),
  },
  {
    args: "receive --url-file ./example.url --password-file ./example.pass --out ./example-received.txt --session-out ./example-session.json",
    title: t("Claim and read a secret", "领取并阅读密信"),
    description: t(
      "Save the received link (without a password fragment) and password in separate files. This command saves the decrypted text and an active session record to files.",
      "将收到的链接（不含密码片段）与密码分别保存为文件。此命令会把解密后的文本和当前阅读会话的记录写入文件。",
    ),
  },
  {
    args: "end --session-file ./example-session.json",
    title: t("End the session and destroy the secret", "结束会话并销毁密信"),
    description: t(
      "Use the session record saved by receive to destroy the claimed secret on the server. This does not delete your local files.",
      "使用 receive 保存的会话记录销毁服务器上已领取的密信。本地文件不会被删除。",
    ),
  },
  {
    args: "revoke --revoke-file ./example-revoke.json",
    title: t("Revoke an unopened secret", "撤回未打开的密信"),
    description: t(
      "If nobody has opened the secret yet, use the private revoke record saved by send instead.",
      "如果密信还无人打开，发送者可以使用 send 保存的私人撤回记录来撤回。",
    ),
  },
];

function renderCliInstall() {
  return `<section id="secrex-cli-install" class="secrex-guide secrex-cli-install" aria-labelledby="secrex-cli-install-title">
    <h3 id="secrex-cli-install-title">${t("Install the Secrex CLI", "安装 Secrex CLI")}</h3>
    <p>${t(
      "On Linux x64 or macOS arm64, run this command in a terminal with <code>curl</code> and <code>bash</code> on your <code>PATH</code>.",
      "在 Linux x64 或 macOS arm64 上，请确认 <code>curl</code> 和 <code>bash</code> 都在 <code>PATH</code> 中，再在终端运行以下命令。",
    )}</p>
    <textarea rows="2" readonly spellcheck="false" aria-labelledby="secrex-cli-install-title">${cliInstallCommand}</textarea>
    <div class="secrex-cli-actions">
      <button type="button" class="button secondary small">${t("Copy install command", "复制安装命令")}</button>
      <span role="status"></span>
    </div>
    <p>${t(
      "The installer verifies the download and replaces any existing regular file at <code>$HOME/.local/bin/secrex</code> without <code>sudo</code>. Add <code>$HOME/.local/bin</code> to your <code>PATH</code> if needed. For native Windows x64, use the ZIP download and PowerShell instructions in the guide below.",
      "安装程序会校验下载文件，然后在不使用 <code>sudo</code> 的情况下安装到 <code>$HOME/.local/bin/secrex</code>，如有同名普通文件则替换。必要时请将 <code>$HOME/.local/bin</code> 加入 <code>PATH</code>。原生 Windows x64 请使用下方指南中的 ZIP 下载和 PowerShell 说明。",
    )}</p>
  </section>`;
}

function renderCliGuide() {
  const copyLabel = t("Copy command", "复制命令");
  return `<details id="secrex-cli-guide" class="secrex-guide secrex-cli-guide">
    <summary>${t("Secrex command-line guide", "Secrex 命令行指南")}</summary>
    <h3>${t("Download and run", "下载并运行")}</h3>
    <ul class="secrex-cli-downloads">
      ${cliDownloads.map(({ platform, file }) =>
        `<li><a href="${cliDownloadBase}-${file}">${platform}</a></li>`
      ).join("")}
    </ul>
    <details class="secrex-cli-checksums">
      <summary>${t("Download checksums (SHA-256)", "下载校验值（SHA-256）")}</summary>
      <dl>${cliDownloads.map(({ platform, sha256 }) =>
        `<dt>${platform}</dt><dd><code>${sha256}</code></dd>`
      ).join("")}</dl>
    </details>
    <p>${t(
      "Extract the ZIP or TAR.GZ archive and open a terminal in the extracted folder. Make sure <code>curl</code> is installed and on your <code>PATH</code>.",
      "解压 ZIP 或 TAR.GZ 文件，在解压后的目录中打开终端。请确保已安装 <code>curl</code>，且终端能通过 <code>PATH</code> 找到它。",
    )}</p>
    <p>${t(
      "On Windows, use <code>.\\secrex.exe --help</code> in PowerShell. On Linux or macOS, use <code>./secrex --help</code>. If the file is not executable on Linux or macOS, run <code>chmod +x ./secrex</code> first.",
      "在 Windows PowerShell 中运行 <code>.\\secrex.exe --help</code>。在 Linux 或 macOS 中运行 <code>./secrex --help</code>；如果文件没有执行权限，请先运行 <code>chmod +x ./secrex</code>。",
    )}</p>
    <h3>${t("Command examples", "命令示例")}</h3>
    <p>${t(
      "These are example filenames. Keep inputs and outputs in a folder only you can access, and use new names for output files. To keep sensitive data out of shell history and logs, pass filenames on the command line. You can also read one input from standard input, for example with <code>--message-file -</code>, without typing the value into a shell command. Use the file outputs below to keep passwords, codes, and decrypted text out of terminal output.",
      "以下文件名仅为示例。请将输入和输出文件放在只有你能访问的目录中，并为输出文件使用尚不存在的文件名。为避免敏感数据进入 Shell 历史和日志，命令行只传文件名。也可以通过 <code>--message-file -</code> 等选项从标准输入读取一项数据，不要把实际内容写进 Shell 命令。请按下方示例使用文件输出，避免在终端显示密码、撤回码或解密后的文本。",
    )}</p>
    <div class="secrex-cli-platform">
      <label for="secrex-cli-platform">${t("Platform for examples", "示例适用平台")}</label>
      <select id="secrex-cli-platform">
        <option value="unix">Linux / macOS</option>
        <option value="installed">${t("Installed on PATH", "已安装并加入 PATH")}</option>
        <option value="windows">Windows (PowerShell)</option>
      </select>
    </div>
    ${cliExamples.map(({ args, title, description }, index) => `
      <div class="secrex-cli-example">
        <h4 id="secrex-cli-title-${index}">${title}</h4>
        <p>${description}</p>
        <textarea rows="4" readonly spellcheck="false" aria-labelledby="secrex-cli-title-${index}">${cliExecutables.unix} ${args}</textarea>
        <div class="secrex-cli-actions">
          <button id="secrex-cli-copy-${index}" type="button" class="button secondary small"
            aria-labelledby="secrex-cli-copy-${index} secrex-cli-title-${index}">${copyLabel}</button>
          <span role="status"></span>
        </div>
      </div>
    `).join("")}
  </details>`;
}

function bindCliGuide(guide) {
  const platform = guide.querySelector("#secrex-cli-platform");
  const examples = Array.from(guide.querySelectorAll(".secrex-cli-example"), (example) => {
    const field = example.querySelector("textarea");
    const status = example.querySelector('[role="status"]');
    copy(example.querySelector("button"), field, status);
    return { field, status };
  });
  const updateCommands = () => {
    examples.forEach(({ field, status }, index) => {
      field.value = `${cliExecutables[platform.value]} ${cliExamples[index].args}`;
      setStatus(status, "");
    });
  };
  platform.addEventListener("change", updateCommands);
  updateCommands();
}

function createView() {
  document.title = t(
    "Secrex — One-time encrypted secret — ScaleTag",
    "Secrex 阅后即焚 — ScaleTag",
  );
  setActiveNav("create");
  main.innerHTML = `<section class="create-section">
    <aside class="section-intro">
      <a class="back-link" href="/">${t("← Back to home", "← 返回首页")}</a>
      <span class="eyebrow">${t("ONE-TIME ENCRYPTED SECRET", "阅后即焚 · 浏览器端加密")}</span>
      <h1>${t("Share once.<br>Leave <em>no trace.</em>", "看一次，<br><em>即刻销毁。</em>")}</h1>
      ${renderIntroDescription("secrex")}
      ${renderIntroFlow("secrex")}
      <div class="intro-note">
        <span class="tiny-label">${t("HOW SECREX WORKS", "工作原理与安全保障")}</span>
        <p>${t(
          "Your browser generates a random key and encrypts the text with AES-GCM before anything leaves your device. The server stores only ciphertext and cannot decrypt it.",
          "你的浏览器会随机生成密钥并在本地完成 AES-GCM 加密。服务器仅保存密文和哈希验证值，无法查看或解密任何内容。",
        )}</p>
      </div>
      <div class="rules">
        <p>${icons.shield} ${t(
          "End-to-end browser encryption; server never sees plaintext.",
          "浏览器端加密，服务器永远接触不到明文和分享密码。",
        )}</p>
        <p>${icons.clock} ${t(
          "One reading session of up to 5 minutes. You choose when the unread link expires.",
          "仅限一次阅读，最长 5 分钟。你可选择未读链接的有效期。",
        )}</p>
        <p>${icons.qr} ${t(
          "Share the link/QR code and password through separate channels.",
          "请尽量通过不同渠道分别发送链接/二维码与分享密码。",
        )}</p>
      </div>
    </aside>
    <div class="form-card secrex-card">
      ${postKindSwitch("/secrex")}
      <div class="form-heading">
        <h2>${t("Create a one-time secret", "创建阅后即焚私密信息")}</h2>
        <span class="pill">${t("BURN AFTER READING", "阅后即焚")}</span>
      </div>
      <section class="secrex-guide" aria-label="${t("About Secrex", "关于 Secrex")}">
        <h3>${t("What is Secrex?", "什么是 Secrex？")}</h3>
        <p>${t(
          "Secrex lets you share passwords, keys, addresses, or private notes safely without an account. Unlike public polls or tasks, your secret is never listed publicly and self-destructs after one reading.",
          "Secrex 用于安全传递账号密码、密钥、地址或私人备注，无需注册。与公开的投票、任务或闲置赠予不同，Secrex 不会出现在帖子列表中，且在单次阅读后永久销毁。",
        )}</p>
      </section>
      <div id="secrex-compose" class="secrex-fields">
        <div class="secrex-field-head">
          <label for="secrex-title">${t("Title (optional)", "标题（可选）")}</label>
          <span id="secrex-title-count" class="secrex-char-count">0 / 120</span>
        </div>
        <input id="secrex-title" type="text" maxlength="120" autocomplete="off" spellcheck="false"
          placeholder="${t(
            "Short label for this secret (encrypted in your browser)…",
            "为这条加密信息加一个简短标题（将在浏览器本地加密）…",
          )}">
        <div class="secrex-field-head">
          <label for="secrex-text">${t("Secret text", "私密内容")}</label>
          <span id="secrex-text-count" class="secrex-char-count">0 / 12,000 B</span>
        </div>
        <textarea id="secrex-text" rows="7" maxlength="12000" autocomplete="off"
          autocapitalize="off" spellcheck="false"
          placeholder="${t(
            "Enter passwords, private notes, or sensitive text (max 12,000 bytes)…",
            "输入密码、私钥、私人备注等敏感内容（不超过 12,000 字节）…",
          )}"></textarea>
        <p class="field-hint">${t(
          "Encrypted in your browser with AES-256-GCM before upload. Never appears in PostList.",
          "提交前将在浏览器使用 AES-256-GCM 加密，绝不会出现在帖子列表中。",
        )}</p>
        <div class="secrex-field-head secrex-file-head">
          <label for="secrex-file">${t("Attach files (optional, up to 3 files, max 1 MiB each)", "附加文件（可选，最多 3 个，每个不超过 1 MiB）")}</label>
          <div class="secrex-file-actions">
            <span id="secrex-file-count" class="secrex-file-count">0 / 3</span>
            <button id="secrex-file-clear" class="button secondary small" type="button" hidden>${t("Clear files", "清空文件")}</button>
          </div>
        </div>
        <label id="secrex-dropzone" class="secrex-dropzone" for="secrex-file">
          <input id="secrex-file" class="sr-only" type="file" multiple aria-describedby="secrex-file-info secrex-file-error">
          <span class="secrex-dropzone-icon" aria-hidden="true">${icons.plus}</span>
          <span id="secrex-dropzone-title" class="secrex-dropzone-title">${t("Choose files or drag and drop here", "点击选择文件，或拖拽到此处")}</span>
          <span class="secrex-dropzone-sub">${t("Up to 3 files · max 1 MiB each", "最多 3 个文件 · 单个不超过 1 MiB")}</span>
        </label>
        <p id="secrex-file-error" class="form-error secrex-file-error" role="alert" hidden></p>
        <ul id="secrex-file-list" class="secrex-file-list" hidden></ul>
        <p id="secrex-file-info" class="field-hint">${t(
          "Compressed and encrypted in your browser before upload.",
          "上传前将在浏览器本地完成压缩与 AES-256-GCM 加密。",
        )}</p>
        <label for="secrex-lifetime">${t("Unread link lifetime", "未读链接有效期")}</label>
        <select id="secrex-lifetime">
          <option value="15">${t("15 minutes", "15 分钟")}</option>
          <option value="60">${t("1 hour", "1 小时")}</option>
          <option value="1440">${t("1 day", "1 天")}</option>
          <option value="10080" selected>${t("7 days", "7 天")}</option>
        </select>
        <button id="secrex-create" class="button publish-button" type="button">${t("Create secret", "生成加密信息")} ${icons.arrow}</button>
      </div>
      <div id="secrex-share" class="secrex-fields" hidden>
        <p class="secrex-share-note">${t(
          "Send the link or QR code. Share the password separately when possible — both are required to read.",
          "发送下方链接或二维码，并尽量通过另一渠道发送分享密码。必须同时持有链接和密码才能查看。",
        )}</p>
        <label for="secrex-link">${t("Share link", "分享链接")}</label>
        <div class="secrex-copy">
          <input id="secrex-link" type="text" readonly>
          <button id="secrex-copy-link" class="button secondary small" type="button">${t("Copy link", "复制链接")}</button>
        </div>
        <label for="secrex-generated-password">${t("Share password", "分享密码")}</label>
        <div class="secrex-copy">
          <input id="secrex-generated-password" type="text" readonly autocomplete="off"
            spellcheck="false" autocapitalize="off">
          <button id="secrex-copy-password" class="button secondary small" type="button">${t("Copy password", "复制密码")}</button>
        </div>
        <div class="secrex-qr-card">
          <img id="secrex-qr" width="192" height="192" alt="${t("QR code for the share link", "分享链接二维码")}">
          <p class="secrex-note">${t("Unread link expires", "未读链接截止时间")} · <time id="secrex-expiry"></time></p>
        </div>
        <div id="secrex-revoke-details" class="secrex-fields secrex-revoke-box" hidden>
          <div class="secrex-field-head">
            <label for="secrex-generated-revoke-code">${t("Private revoke code", "私人撤回码")}</label>
            <span class="secrex-revoke-badge">${t("Keep private — do not send to the recipient", "请自行私密保存，切勿发给接收者")}</span>
          </div>
          <div class="secrex-copy">
            <input id="secrex-generated-revoke-code" type="text" readonly autocomplete="off"
              spellcheck="false" autocapitalize="off" aria-describedby="secrex-revoke-hint">
            <button id="secrex-copy-revoke-code" class="button secondary small" type="button">${t("Copy revoke code", "复制撤回码")}</button>
          </div>
          <p id="secrex-revoke-hint" class="secrex-note">${t(
            "Save this code privately. It can revoke the secret before anyone opens it.",
            "请私下保存此码。它可以在任何人打开密信前撤回密信。",
          )}</p>
        </div>
        <a class="secrex-new text-link" href="/secrex">${t("Create another secret", "再创建一条密信")}</a>
      </div>
      <p class="secrex-status" role="status" aria-live="polite"></p>
      <details class="secrex-new">
        <summary>${t("Revoke a previously created secret", "撤回已创建的密信")}</summary>
        <form id="secrex-revoke-form" class="secrex-fields" method="post" autocomplete="off">
          <label for="secrex-revoke-code">${t("Enter your private revoke code", "输入你的私人撤回码")}</label>
          <div class="manage-password-input">
            <input id="secrex-revoke-code" type="password" maxlength="128" required
              spellcheck="false" autocapitalize="off" autocomplete="off">
            <button id="secrex-revoke-code-toggle" type="button" class="button secondary small" aria-controls="secrex-revoke-code">${t("Show password", "显示密码")}</button>
          </div>
          <button class="button secondary" type="submit">${t("Revoke unopened secret", "撤回未打开的密信")}</button>
          <p class="secrex-status secrex-revoke-status" role="status" aria-live="polite"></p>
        </form>
      </details>
      ${renderCliInstall()}
      ${renderCliGuide()}
    </div>
  </section>`;

  const cliInstall = main.querySelector("#secrex-cli-install");
  copy(
    cliInstall.querySelector("button"),
    cliInstall.querySelector("textarea"),
    cliInstall.querySelector('[role="status"]'),
  );
  bindCliGuide(main.querySelector("#secrex-cli-guide"));
  const status = main.querySelector(".secrex-status");
  const compose = document.querySelector("#secrex-compose");
  const titleInput = document.querySelector("#secrex-title");
  const titleCount = document.querySelector("#secrex-title-count");
  const text = document.querySelector("#secrex-text");
  const textCount = document.querySelector("#secrex-text-count");
  const dropzone = document.querySelector("#secrex-dropzone");
  const dropzoneTitle = document.querySelector("#secrex-dropzone-title");
  const fileInput = document.querySelector("#secrex-file");
  const fileCount = document.querySelector("#secrex-file-count");
  const fileClear = document.querySelector("#secrex-file-clear");
  const fileError = document.querySelector("#secrex-file-error");
  const fileList = document.querySelector("#secrex-file-list");
  const lifetime = document.querySelector("#secrex-lifetime");
  const button = document.querySelector("#secrex-create");
  const share = document.querySelector("#secrex-share");
  const link = document.querySelector("#secrex-link");
  const password = document.querySelector("#secrex-generated-password");
  const revokeDetails = document.querySelector("#secrex-revoke-details");
  const revokeCode = document.querySelector("#secrex-generated-revoke-code");
  const revokeForm = document.querySelector("#secrex-revoke-form");
  const revokeCodeInput = document.querySelector("#secrex-revoke-code");
  const revokeCodeToggle = document.querySelector("#secrex-revoke-code-toggle");
  const qr = document.querySelector("#secrex-qr");
  const expiry = document.querySelector("#secrex-expiry");
  let activeShareId;
  let leaving = false;
  let dragDepth = 0;
  let selectedFiles = [];
  const composePreviewUrls = new Set();
  const copyFeedbackTimers = new Map();

  function revokeComposePreviewUrls() {
    for (const url of composePreviewUrls) {
      URL.revokeObjectURL(url);
    }
    composePreviewUrls.clear();
  }
  function updateTitleCounter() {
    const raw = titleInput.value;
    const normalized = raw
      .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
      .trim();
    const bytes = utf8Encoder.encode(normalized).byteLength;
    titleCount.textContent = `${raw.length} / ${MAX_TITLE_CHARS}`;
    titleCount.classList.toggle(
      "is-over",
      normalized.length > MAX_TITLE_CHARS || bytes > MAX_TITLE_BYTES,
    );
  }
  function updateTextCounter() {
    const bytes = utf8Encoder.encode(text.value).byteLength;
    textCount.textContent = `${bytes.toLocaleString("en-US")} / 12,000 B`;
    textCount.classList.toggle("is-over", bytes > MAX_TEXT_BYTES);
  }
  titleInput.addEventListener("input", () => {
    setFieldInvalid(titleInput, false);
    updateTitleCounter();
  });
  text.addEventListener("input", () => {
    setFieldInvalid(text, false);
    updateTextCounter();
  });

  function clearFileError() {
    fileError.hidden = true;
    fileError.replaceChildren();
    dropzone.classList.remove("is-error");
    fileCount.classList.remove("is-error");
    fileInput.removeAttribute("aria-invalid");
  }
  function showOversizedFileError(oversizedFiles) {
    const headline = t(
      "Each file must be 1 MiB or smaller.",
      "单个文件不能超过 1 MiB。",
    );
    const titleEl = document.createElement("span");
    titleEl.className = "secrex-file-error-title";
    titleEl.textContent = headline;
    const chipsEl = document.createElement("span");
    chipsEl.className = "secrex-file-error-chips";
    for (const file of oversizedFiles) {
      const chip = document.createElement("span");
      chip.className = "secrex-file-error-chip";
      chip.textContent = `${sanitizeFileName(file.name)} — ${formatFileSize(file.size)} (> 1 MiB)`;
      chipsEl.append(chip);
    }
    fileError.replaceChildren(titleEl, chipsEl);
    fileError.hidden = false;
    dropzone.classList.add("is-error");
    fileCount.classList.remove("is-error");
    fileInput.setAttribute("aria-invalid", "true");
    setStatus(status, headline, "error");
  }
  function showFileCountError(totalCount) {
    const headline = t(
      "You can attach up to 3 files.",
      "最多只能附加 3 个文件。",
    );
    const titleEl = document.createElement("span");
    titleEl.className = "secrex-file-error-title";
    titleEl.textContent = headline;
    const chipsEl = document.createElement("span");
    chipsEl.className = "secrex-file-error-chips";
    const detail = document.createElement("span");
    detail.className = "secrex-file-error-chip";
    detail.textContent = `(${totalCount} / ${MAX_FILES})`;
    chipsEl.append(detail);
    fileError.replaceChildren(titleEl, chipsEl);
    fileError.hidden = false;
    dropzone.classList.add("is-error");
    fileCount.classList.add("is-error");
    fileInput.setAttribute("aria-invalid", "true");
    setStatus(status, headline, "error");
  }
  function updateFilePickerUi() {
    fileCount.textContent = `${selectedFiles.length} / ${MAX_FILES}`;
    dropzone.classList.toggle("is-full", selectedFiles.length >= MAX_FILES);
    if (selectedFiles.length === 0) {
      dropzoneTitle.textContent = t(
        "Choose files or drag and drop here",
        "点击选择文件，或拖拽到此处",
      );
    } else if (selectedFiles.length < MAX_FILES) {
      dropzoneTitle.textContent = t("Add more files", "继续添加文件");
    } else {
      dropzoneTitle.textContent = t(
        "Maximum 3 files attached",
        "已达 3 个文件上限",
      );
    }
  }
  function renderSelectedFiles() {
    revokeComposePreviewUrls();
    fileList.replaceChildren();
    updateFilePickerUi();
    if (selectedFiles.length === 0) {
      fileList.hidden = true;
      fileClear.hidden = true;
      return;
    }
    selectedFiles.forEach((file, index) => {
      const item = document.createElement("li");
      item.className = "secrex-file-item";
      const preview = createFilePreview(file, composePreviewUrls);
      const meta = document.createElement("div");
      meta.className = "secrex-file-item-meta";
      const nameEl = document.createElement("span");
      nameEl.className = "secrex-file-item-name";
      nameEl.textContent = sanitizeFileName(file.name);
      const sizeEl = document.createElement("span");
      sizeEl.className = "secrex-file-item-size";
      sizeEl.textContent = formatFileSize(file.size);
      meta.append(nameEl, sizeEl);
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "button secondary small secrex-file-remove";
      removeBtn.textContent = t("Remove", "移除");
      removeBtn.disabled = fileInput.disabled;
      removeBtn.addEventListener("click", () => {
        if (removeBtn.disabled) return;
        selectedFiles.splice(index, 1);
        clearFileError();
        renderSelectedFiles();
        setStatus(status, "");
        if (selectedFiles.length === 0) fileInput.focus();
      });
      item.append(preview, meta, removeBtn);
      fileList.append(item);
    });
    fileList.hidden = false;
    fileClear.hidden = false;
  }
  function resetFileSelection() {
    revokeComposePreviewUrls();
    selectedFiles = [];
    fileInput.value = "";
    clearFileError();
    renderSelectedFiles();
  }
  function setComposeDisabled(disabled) {
    button.disabled = disabled;
    titleInput.disabled = disabled;
    text.disabled = disabled;
    fileInput.disabled = disabled;
    fileClear.disabled = disabled;
    lifetime.disabled = disabled;
    dropzone.classList.toggle("is-disabled", disabled);
    if (disabled) {
      dragDepth = 0;
      dropzone.classList.remove("is-dragover");
    }
    for (const removeBtn of fileList.querySelectorAll(".secrex-file-remove")) {
      removeBtn.disabled = disabled;
    }
  }
  function handleIncomingFiles(incoming) {
    if (fileInput.disabled || incoming.length === 0) return;
    const oversized = incoming.filter((file) => file.size > MAX_FILE_BYTES);
    if (oversized.length > 0) {
      showOversizedFileError(oversized);
      return;
    }
    if (selectedFiles.length + incoming.length > MAX_FILES) {
      showFileCountError(selectedFiles.length + incoming.length);
      return;
    }
    clearFileError();
    selectedFiles.push(...incoming);
    renderSelectedFiles();
    setStatus(status, "");
  }
  fileInput.addEventListener("change", () => {
    const incoming = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    handleIncomingFiles(incoming);
  });
  dropzone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    if (fileInput.disabled) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    dragDepth++;
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (fileInput.disabled) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-dragover");
  });
  dropzone.addEventListener("dragleave", (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || !dropzone.contains(event.relatedTarget)) {
      dragDepth = 0;
      dropzone.classList.remove("is-dragover");
    }
  });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove("is-dragover");
    if (fileInput.disabled) return;
    const incoming = Array.from(event.dataTransfer?.files ?? []);
    handleIncomingFiles(incoming);
  });
  fileClear.addEventListener("click", () => {
    resetFileSelection();
    setStatus(status, "");
    fileInput.focus();
  });
  function flashCopiedButton(btn) {
    if (!btn) return;
    const existing = copyFeedbackTimers.get(btn);
    const originalText = existing ? existing.originalText : btn.textContent;
    if (existing) clearTimeout(existing.timerId);
    btn.textContent = t("Copied", "已复制");
    btn.classList.add("is-copied");
    const timerId = setTimeout(() => {
      copyFeedbackTimers.delete(btn);
      btn.textContent = originalText;
      btn.classList.remove("is-copied");
    }, 1800);
    copyFeedbackTimers.set(btn, { timerId, originalText });
  }
  function clearCopyFeedback() {
    for (const [btn, entry] of copyFeedbackTimers) {
      clearTimeout(entry.timerId);
      btn.textContent = entry.originalText;
      btn.classList.remove("is-copied");
    }
    copyFeedbackTimers.clear();
  }
  copy(document.querySelector("#secrex-copy-link"), link, status, flashCopiedButton);
  copy(document.querySelector("#secrex-copy-password"), password, status, flashCopiedButton);
  copy(document.querySelector("#secrex-copy-revoke-code"), revokeCode, status, flashCopiedButton);
  function setRevokeCodeVisible(visible) {
    revokeCodeInput.type = visible ? "text" : "password";
    revokeCodeToggle.textContent = visible
      ? t("Hide password", "隐藏密码")
      : t("Show password", "显示密码");
  }
  const maskRevokeCode = () => setRevokeCodeVisible(false);
  revokeCodeToggle.onclick = () => setRevokeCodeVisible(revokeCodeInput.type === "password");
  function clearShare() {
    clearCopyFeedback();
    maskRevokeCode();
    activeShareId = undefined;
    password.value = "";
    link.value = "";
    revokeCode.value = "";
    revokeDetails.hidden = true;
    qr.removeAttribute("src");
    expiry.textContent = "";
    expiry.removeAttribute("datetime");
  }

  const clearRevokeForm = bindRevokeForm(revokeForm, (id) => {
    if (id !== activeShareId) return;
    clearShare();
    titleInput.value = "";
    text.value = "";
    setFieldInvalid(titleInput, false);
    setFieldInvalid(text, false);
    updateTitleCounter();
    updateTextCounter();
    resetFileSelection();
    setStatus(status, "");
    share.hidden = true;
    compose.hidden = false;
  }, maskRevokeCode);

  button.addEventListener("click", async () => {
    setFieldInvalid(titleInput, false);
    setFieldInvalid(text, false);
    const oversizedSelected = selectedFiles.filter((file) => file.size > MAX_FILE_BYTES);
    if (oversizedSelected.length > 0) {
      showOversizedFileError(oversizedSelected);
      return;
    }
    if (selectedFiles.length > MAX_FILES) {
      showFileCountError(selectedFiles.length);
      return;
    }
    const normalizedTitle = titleInput.value
      .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "")
      .trim();
    if (
      normalizedTitle.length > MAX_TITLE_CHARS ||
      utf8Encoder.encode(normalizedTitle).byteLength > MAX_TITLE_BYTES
    ) {
      setFieldInvalid(titleInput, true);
      setStatus(
        status,
        t(
          "Title is too long. Shorten it and try again.",
          "标题过长，请精简后再试。",
        ),
        "error",
      );
      titleInput.focus();
      return;
    }
    if (!text.value.trim() && selectedFiles.length === 0) {
      setFieldInvalid(text, true);
      setStatus(
        status,
        t(
          "Enter text or attach a file to share.",
          "请输入私密内容或选择一个文件。",
        ),
        "error",
      );
      text.focus();
      return;
    }
    if (utf8Encoder.encode(text.value).byteLength > MAX_TEXT_BYTES) {
      setFieldInvalid(text, true);
      setStatus(
        status,
        t(
          "This secret is too long. Shorten it and try again.",
          "内容过长，请精简后再试。",
        ),
        "error",
      );
      text.focus();
      return;
    }
    clearFileError();
    setComposeDisabled(true);
    setStatus(
      status,
      selectedFiles.length > 0
        ? t("Compressing and encrypting…", "正在本地压缩并加密…")
        : t("Encrypting…", "正在本地加密…"),
      "busy",
    );
    try {
      const tempBuffers = [];
      let sealed;
      try {
        const filesPayload = [];
        for (const file of selectedFiles) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          tempBuffers.push(bytes);
          if (bytes.byteLength > MAX_FILE_BYTES) {
            showOversizedFileError([file]);
            return;
          }
          filesPayload.push({
            name: file.name,
            type: file.type,
            bytes,
          });
        }
        sealed = await encryptSecretBundle({
          title: titleInput.value,
          text: text.value,
          files: filesPayload,
        });
      } finally {
        for (const buf of tempBuffers) buf.fill(0);
        tempBuffers.length = 0;
      }
      if (leaving) return;
      const revocation = await generateRevokeCredentials(sealed.id);
      const created = await post("/", { ...sealed.payload, expiresInMinutes: Number(lifetime.value) }, {
        "X-Secrex-Revoke-Verifier": revocation.verifier,
      });
      if (leaving) return;
      expiry.dateTime = new Date(created.expiresAt).toISOString();
      expiry.textContent = date(created.expiresAt);
      activeShareId = sealed.id;
      titleInput.value = "";
      text.value = "";
      setFieldInvalid(titleInput, false);
      setFieldInvalid(text, false);
      updateTitleCounter();
      updateTextCounter();
      resetFileSelection();
      link.value = new URL(`/secrex/${sealed.id}`, location.origin).href;
      password.value = sealed.password;
      if (created.revocable === true) {
        revokeCode.value = revocation.code;
        revokeDetails.hidden = false;
      }
      qr.src = `/api/secrex/${sealed.id}/qr.png`;
      compose.hidden = true;
      share.hidden = false;
      setStatus(
        status,
        created.revocable === true
          ? t("Your secret is ready to share.", "加密信息已生成，可以分享。")
          : t("Your secret is ready to share. Sender revocation is unavailable.", "加密信息已生成，可以分享。当前无法由发送者撤回。"),
        "success",
      );
      link.focus();
    } catch (error) {
      if (!leaving)
        setStatus(
          status,
          error.message === "BUSY"
            ? t(
                "Secrex is busy. Try again shortly.",
                "服务正忙，请稍后重试。",
              )
            : t(
                "Could not create the secret. Try again.",
                "无法生成加密信息，请重试。",
              ),
          "error",
        );
    } finally {
      setComposeDisabled(false);
    }
  });
  window.addEventListener(
    "pagehide",
    () => {
      leaving = true;
      titleInput.value = "";
      text.value = "";
      setFieldInvalid(titleInput, false);
      setFieldInvalid(text, false);
      updateTitleCounter();
      updateTextCounter();
      resetFileSelection();
      clearShare();
      clearRevokeForm();
    },
    { once: true },
  );
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
}

function bindRevokeForm(form, onRevoke, mask) {
  const input = form.querySelector("input");
  const toggle = form.querySelector("#secrex-revoke-code-toggle");
  const button = form.querySelector('[type="submit"]');
  const status = form.querySelector("[role=status]");
  let leaving = false;
  input.addEventListener("input", () => setFieldInvalid(input, false));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    mask?.();
    const parts = input.value.trim().split(".");
    const [id, revoke] = parts;
    if (parts.length !== 2 || !isValidId(id) || !isValidPassword(revoke)) {
      setFieldInvalid(input, true);
      setStatus(
        status,
        t("Enter the complete private revoke code.", "请输入完整的私人撤回码。"),
        "error",
      );
      return;
    }
    setFieldInvalid(input, false);
    input.readOnly = true;
    button.disabled = toggle.disabled = true;
    setStatus(status, "");
    try {
      await post(`/${id}/revoke`, { revoke });
      if (!leaving) {
        input.value = "";
        setFieldInvalid(input, false);
        setStatus(status, t("Secret revoked.", "密信已撤回。"), "success");
        onRevoke(id);
      }
    } catch (error) {
      if (!leaving) {
        if (error.message === "UNAVAILABLE") setFieldInvalid(input, true);
        setStatus(
          status,
          error.message === "UNAVAILABLE"
            ? t("This secret cannot be revoked or the code is incorrect.", "这条密信已无法撤回，或撤回码不正确。")
            : t("Could not confirm revocation. Try again.", "未能确认撤回，请重试。"),
          "error",
        );
      }
    } finally {
      input.readOnly = false;
      button.disabled = toggle.disabled = false;
    }
  });
  return () => {
    leaving = true;
    mask?.();
    input.value = "";
    setFieldInvalid(input, false);
  };
}

function readView(id) {
  document.title = t(
    "Open encrypted secret — Secrex — ScaleTag",
    "查看阅后即焚信息 — Secrex — ScaleTag",
  );
  main.innerHTML = `<section class="create-section">
    <aside class="section-intro">
      <a class="back-link" href="/">${t("← Back to home", "← 返回首页")}</a>
      <span class="eyebrow">${t("ONE-TIME ENCRYPTED SECRET", "阅后即焚 · 一次性阅读")}</span>
      <h1>${t("Open once.<br>Destroyed <em>after.</em>", "仅限一次，<br><em>阅后即焚。</em>")}</h1>
      <p>${t(
        "Someone shared a browser-encrypted secret with you via Secrex. Enter the separate share password to decrypt it locally.",
        "有人通过 Secrex 向你分享了一条浏览器端加密信息。输入独立分享密码即可在本地解密查看。",
      )}</p>
      <div class="intro-note">
        <span class="tiny-label">${t("SINGLE READING SESSION", "单次阅读会话")}</span>
        <p>${t(
          "Unlocking binds this secret to your current tab for a short reading window and locks out anyone else. Click End and destroy when finished.",
          "解锁后仅当前标签页可在短时间内查看，其他人将无法再打开。看完后可立即点击“结束并销毁”。",
        )}</p>
      </div>
      <div class="rules">
        <p>${icons.shield} ${t(
          "Decrypted strictly inside your browser using your share password.",
          "仅使用你的分享密码在浏览器本地完成解密。",
        )}</p>
        <p>${icons.clock} ${t(
          "Reading window closes automatically after a few minutes.",
          "阅读窗口会在几分钟后自动过期关闭并销毁。",
        )}</p>
      </div>
    </aside>
    <div class="form-card secrex-card">
      <div class="form-heading">
        <h2>${t("Open encrypted secret", "解锁阅后即焚信息")}</h2>
        <span class="pill">${t("ONE-TIME READ", "一次性阅读")}</span>
      </div>
      <section class="secrex-guide" aria-label="${t("Before you unlock", "阅读前说明")}">
        <h3>${t("Before you unlock", "阅读前说明")}</h3>
        <p>${t(
          "Your share password is used locally in your browser to unwrap and decrypt this message. Once unlocked, this link cannot be opened again on another device or tab. Save anything you need before ending or closing the page.",
          "分享密码仅在你的浏览器本地用于校验并解密内容。一旦成功打开，其他设备或标签页将立即无法再次访问。结束会话或关闭页面前请自行保存所需信息。",
        )}</p>
      </section>
      <div id="secrex-unlock" class="secrex-fields">
        <label for="secrex-password">${t("Share password", "分享密码")}</label>
        <div class="manage-password-input">
          <input id="secrex-password" type="password" autocomplete="off"
            spellcheck="false" autocapitalize="off" maxlength="80"
            placeholder="${t("Paste the separate share password…", "粘贴对方发来的分享密码…")}">
          <button id="secrex-password-toggle" type="button" class="button secondary small" aria-controls="secrex-password">${t("Show password", "显示密码")}</button>
        </div>
        <button id="secrex-view" class="button" type="button">${t("View secret", "解锁查看内容")}</button>
      </div>
      <div id="secrex-reading" class="secrex-fields" hidden>
        <div id="secrex-countdown-bar" class="secrex-countdown-bar">
          <span class="secrex-countdown-label">${t("Reading time left", "剩余阅读时间")}</span>
          <span id="secrex-countdown-value" class="secrex-countdown-value">05:00</span>
        </div>
        <div id="secrex-title-section" class="secrex-title-section" hidden>
          <span class="tiny-label">${t("SECRET TITLE", "密信标题")}</span>
          <h3 id="secrex-result-title"></h3>
        </div>
        <div id="secrex-result-section" class="secrex-fields" hidden>
          <div class="secrex-result-bar">
            <button id="secrex-copy-result" class="button secondary small" type="button" disabled>${t("Copy secret", "复制内容")}</button>
            <button id="secrex-select-result" class="button secondary small" type="button" disabled>${t("Select all", "全选内容")}</button>
          </div>
          <pre id="secrex-result" tabindex="0" aria-label="${t("Secret text", "私密内容")}"></pre>
        </div>
        <div id="secrex-files-section" class="secrex-fields" hidden>
          <span class="tiny-label">${t("ENCRYPTED FILE ATTACHMENTS", "加密文件附件")}</span>
          <ul id="secrex-file-list-result" class="secrex-file-list"></ul>
        </div>
        <p class="secrex-note">${t(
          "This session ends automatically in a few minutes. Copy what you need, then destroy the secret now.",
          "此阅读会话将在几分钟后自动结束并销毁。请及时保存所需内容，或立即销毁。",
        )}</p>
        <button id="secrex-end" class="button secrex-danger-btn" type="button">${t("End and destroy", "结束并销毁")}</button>
      </div>
      <p class="secrex-status" role="status" aria-live="polite"></p>
      <a class="secrex-new text-link" href="/secrex">${t("Create your own secret", "我也要创建阅后即焚信息")}</a>
    </div>
  </section>`;

  const status = main.querySelector(".secrex-status");
  const unlock = document.querySelector("#secrex-unlock");
  const password = document.querySelector("#secrex-password");
  const passwordToggle = document.querySelector("#secrex-password-toggle");
  const view = document.querySelector("#secrex-view");
  const reading = document.querySelector("#secrex-reading");
  const countdownBar = document.querySelector("#secrex-countdown-bar");
  const countdownValue = document.querySelector("#secrex-countdown-value");
  const titleSection = document.querySelector("#secrex-title-section");
  const resultTitle = document.querySelector("#secrex-result-title");
  const resultSection = document.querySelector("#secrex-result-section");
  const resultBar = reading.querySelector(".secrex-result-bar");
  const copyResult = document.querySelector("#secrex-copy-result");
  const selectResult = document.querySelector("#secrex-select-result");
  const result = document.querySelector("#secrex-result");
  const filesSection = document.querySelector("#secrex-files-section");
  const fileListResult = document.querySelector("#secrex-file-list-result");
  const end = document.querySelector("#secrex-end");
  let session = generateSessionToken(),
    timer,
    countdownInterval,
    deadline = 0,
    monotonicDeadline = 0,
    closed = false;
  const decryptedFileBuffers = [];
  const activeDownloadUrls = new Set();
  const revokeUrlTimers = new Set();

  password.addEventListener("input", () => setFieldInvalid(password, false));

  function setPasswordVisible(visible) {
    password.type = visible ? "text" : "password";
    passwordToggle.textContent = visible
      ? t("Hide password", "隐藏密码")
      : t("Show password", "显示密码");
  }
  const maskPassword = () => setPasswordVisible(false);
  passwordToggle.onclick = () => setPasswordVisible(password.type === "password");

  function selectResultText() {
    result.focus();
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(result);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function clearResultSelection() {
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0) return;
    const touchesResult = (node) =>
      Boolean(node && (node === result || result.contains(node)));
    let intersects =
      touchesResult(selection.anchorNode) ||
      touchesResult(selection.focusNode) ||
      Boolean(selection.containsNode?.(result, true));
    if (!intersects) {
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        if (
          touchesResult(range.startContainer) ||
          touchesResult(range.endContainer) ||
          touchesResult(range.commonAncestorContainer) ||
          Boolean(range.intersectsNode?.(result))
        ) {
          intersects = true;
          break;
        }
      }
    }
    if (intersects) selection.removeAllRanges();
  }

  function wipeDecryptedFiles(decrypted) {
    if (!decrypted) return;
    if (Array.isArray(decrypted.files)) {
      for (const file of decrypted.files) file?.bytes?.fill(0);
    }
    decrypted.file?.bytes?.fill(0);
  }

  function clearFileState() {
    for (const timerId of revokeUrlTimers) {
      clearTimeout(timerId);
    }
    revokeUrlTimers.clear();
    for (const url of activeDownloadUrls) {
      URL.revokeObjectURL(url);
    }
    activeDownloadUrls.clear();
    for (const buf of decryptedFileBuffers) {
      buf.fill(0);
    }
    decryptedFileBuffers.length = 0;
    resultTitle.textContent = "";
    titleSection.hidden = true;
    fileListResult.replaceChildren();
    filesSection.hidden = true;
  }

  function renderResultFiles(files) {
    fileListResult.replaceChildren();
    for (const file of files) {
      if (!(file?.bytes instanceof Uint8Array)) continue;
      decryptedFileBuffers.push(file.bytes);
      const safeName = sanitizeFileName(file.name);
      const card = document.createElement("li");
      card.className = "secrex-file-card";
      const preview = createFilePreview(file, activeDownloadUrls);
      const meta = document.createElement("div");
      meta.className = "secrex-file-meta";
      const nameEl = document.createElement("strong");
      nameEl.className = "secrex-file-name";
      nameEl.textContent = safeName;
      const sizeEl = document.createElement("span");
      sizeEl.className = "secrex-file-size";
      sizeEl.textContent = formatFileSize(file.size);
      meta.append(nameEl, sizeEl);
      const downloadBtn = document.createElement("button");
      downloadBtn.className = "button secondary secrex-download-file";
      downloadBtn.type = "button";
      downloadBtn.innerHTML = `${icons.download} `;
      downloadBtn.append(document.createTextNode(t("Download file", "下载文件")));
      downloadBtn.addEventListener("click", () => {
        if (closed || downloadBtn.disabled) return;
        const blob = new Blob([file.bytes], {
          type: "application/octet-stream",
        });
        const url = URL.createObjectURL(blob);
        activeDownloadUrls.add(url);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = safeName;
        anchor.rel = "noopener";
        anchor.hidden = true;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        const timerId = setTimeout(() => {
          revokeUrlTimers.delete(timerId);
          if (activeDownloadUrls.delete(url)) {
            URL.revokeObjectURL(url);
          }
        }, 60000);
        revokeUrlTimers.add(timerId);
      });
      card.append(preview, meta, downloadBtn);
      fileListResult.append(card);
    }
    filesSection.hidden = fileListResult.childElementCount === 0;
  }

  function updateCountdown() {
    if (!deadline || closed) return;
    const remainingMs = Math.max(
      0,
      Math.min(deadline - Date.now(), monotonicDeadline - performance.now()),
    );
    countdownValue.textContent = formatCountdown(remainingMs);
    countdownBar.classList.toggle("is-warning", remainingMs <= 60000);
    if (remainingMs <= 0) expireIfDue();
  }

  function close(message, tone = "") {
    closed = true;
    clearTimeout(timer);
    clearInterval(countdownInterval);
    countdownInterval = undefined;
    deadline = 0;
    monotonicDeadline = 0;
    countdownBar.classList.remove("is-warning");
    countdownValue.textContent = "";
    session = undefined;
    maskPassword();
    password.value = "";
    setFieldInvalid(password, false);
    clearResultSelection();
    clearFileState();
    result.textContent = "";
    result.hidden = true;
    resultSection.hidden = true;
    copyResult.disabled = true;
    selectResult.disabled = true;
    resultBar.hidden = true;
    unlock.hidden = true;
    reading.hidden = true;
    setStatus(status, message, tone);
  }

  function expireIfDue() {
    if (
      deadline &&
      (Date.now() >= deadline || performance.now() >= monotonicDeadline)
    )
      close(
        t("This reading session has expired.", "本次阅读会话已过期并销毁。"),
        "error",
      );
  }

  view.addEventListener("click", async () => {
    if (view.disabled) return;
    maskPassword();
    const supplied = password.value.trim();
    if (!isValidPassword(supplied)) {
      setFieldInvalid(password, true);
      setStatus(
        status,
        t(
          "Paste the complete share password and try again.",
          "请粘贴完整的分享密码后重试。",
        ),
        "error",
      );
      return;
    }
    setFieldInvalid(password, false);
    view.disabled = passwordToggle.disabled = true;
    password.readOnly = true;
    setStatus(status, t("Opening…", "正在验证并解密…"), "busy");
    const started = Date.now();
    const monotonicStarted = performance.now();
    try {
      const claim = await deriveClaim(id, supplied);
      if (closed) return;
      const encrypted = await post(`/${id}/claim`, { claim, session });
      if (closed) return;
      const decrypted = await decryptSecretBundle({
        ...encrypted,
        id,
        password: supplied,
      });
      if (closed) {
        wipeDecryptedFiles(decrypted);
        return;
      }
      deadline = started + encrypted.remainingMs;
      monotonicDeadline = monotonicStarted + encrypted.remainingMs;
      if (
        !Number.isFinite(deadline) ||
        deadline <= Date.now() ||
        monotonicDeadline <= performance.now()
      ) {
        wipeDecryptedFiles(decrypted);
        close(
          t("This reading session has expired.", "本次阅读会话已过期并销毁。"),
          "error",
        );
        return;
      }
      clearFileState();
      password.value = "";
      setFieldInvalid(password, false);
      const safeTitle = sanitizeTitle(decrypted.title ?? "");
      const hasTitle = safeTitle.length > 0;
      resultTitle.textContent = safeTitle;
      titleSection.hidden = !hasTitle;
      const hasText = decrypted.text.length > 0;
      result.textContent = decrypted.text;
      result.hidden = !hasText;
      resultSection.hidden = !hasText;
      resultBar.hidden = !hasText;
      copyResult.disabled = !hasText;
      selectResult.disabled = !hasText;
      const files = Array.isArray(decrypted.files) ? decrypted.files : [];
      if (files.length > 0) {
        renderResultFiles(files);
      }
      unlock.hidden = true;
      reading.hidden = false;
      setStatus(status, "");
      updateCountdown();
      clearInterval(countdownInterval);
      countdownInterval = setInterval(updateCountdown, 1000);
      if (hasText) result.focus();
      else {
        const firstDownloadBtn = fileListResult.querySelector(".secrex-download-file");
        if (firstDownloadBtn) firstDownloadBtn.focus();
      }
      timer = setTimeout(
        () =>
          close(
            t(
              "This reading session has expired.",
              "本次阅读会话已过期并销毁。",
            ),
            "error",
          ),
        Math.max(
          1,
          Math.min(deadline - Date.now(), monotonicDeadline - performance.now()),
        ),
      );
    } catch (error) {
      if (!closed) {
        if (error.message === "UNAVAILABLE") setFieldInvalid(password, true);
        setStatus(
          status,
          error.message === "UNAVAILABLE"
            ? t(
                "This secret is unavailable or the share password is incorrect.",
                "该信息已不可用，或分享密码不正确。",
              )
            : t(
                "Could not open the secret. Try again in this page.",
                "无法打开该信息，请在此页面重试。",
              ),
          "error",
        );
      }
    } finally {
      view.disabled = passwordToggle.disabled = false;
      password.readOnly = false;
    }
  });
  password.addEventListener("keydown", (event) => {
    if (event.key === "Enter") view.click();
  });
  copyResult.addEventListener("click", async () => {
    if (closed || copyResult.disabled) return;
    try {
      await navigator.clipboard.writeText(result.textContent);
      if (closed) return;
      setStatus(status, t("Copied.", "已复制。"), "success");
    } catch {
      if (closed) return;
      selectResultText();
      setStatus(
        status,
        t(
          "Use your browser’s copy command.",
          "请使用浏览器的复制功能。",
        ),
      );
    }
  });
  selectResult.addEventListener("click", () => {
    if (closed || selectResult.disabled) return;
    selectResultText();
    setStatus(status, t("Secret text selected.", "已全选私密内容。"));
  });
  result.addEventListener("keydown", (event) => {
    if (
      !closed &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "a"
    ) {
      event.preventDefault();
      selectResultText();
    }
  });
  end.addEventListener("click", async () => {
    clearResultSelection();
    clearFileState();
    result.textContent = "";
    result.hidden = true;
    resultSection.hidden = true;
    resultBar.hidden = true;
    copyResult.disabled = true;
    selectResult.disabled = true;
    reading.querySelector(".secrex-note").hidden = true;
    end.disabled = true;
    setStatus(status, t("Destroying…", "正在销毁…"), "busy");
    try {
      await post(`/${id}/end`, { session });
      if (!closed) close(t("Secret destroyed.", "信息已彻底销毁。"), "success");
    } catch {
      if (!closed)
        setStatus(
          status,
          t(
            "Could not confirm destruction. Try again or wait for expiry.",
            "未能确认销毁状态，请重试或等待自动过期。",
          ),
          "error",
        );
    } finally {
      end.disabled = false;
    }
  });
  document.addEventListener("visibilitychange", expireIfDue);
  window.addEventListener(
    "pagehide",
    () => close(t("This reading page has closed.", "阅读页面已关闭。")),
    { once: true },
  );
}

function showUnavailable(title, detail) {
  document.title = t("Secrex — ScaleTag", "Secrex — ScaleTag");
  main.innerHTML = `<section class="empty-page">
    <span class="eyebrow">${t("SECREX", "SECREX 阅后即焚")}</span>
    <h1>${escapeText(title)}</h1>
    <p>${escapeText(detail)}</p>
    <a class="button" href="/secrex">${t("Create a new secret", "创建新的密信")} ${icons.arrow}</a>
  </section>`;
}

function escapeText(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

const path = location.pathname.replace(/\/$/, "");
const id = path.startsWith("/secrex/") ? path.slice("/secrex/".length) : null;
if (!globalThis.crypto?.subtle) {
  showUnavailable(
    t("HTTPS is required.", "需要 HTTPS 环境。"),
    t(
      "Open Secrex over HTTPS to use browser encryption.",
      "请通过 HTTPS 打开 Secrex 以使用浏览器端加密。",
    ),
  );
} else if (!id) {
  createView();
} else if (isValidId(id)) {
  readView(id);
} else {
  showUnavailable(
    t("This secret is unavailable.", "此加密信息不可用。"),
    t(
      "The secret may have already been read, destroyed, or expired.",
      "该信息可能已被阅读、销毁或过期。",
    ),
  );
}
