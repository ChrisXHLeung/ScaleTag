import { htmlLangFor, intlLocaleFor, language, t, translateError } from "/locale.js";
if (typeof document !== "undefined") document.documentElement.lang = htmlLangFor(language);
if (typeof document !== "undefined" && language !== "en") {
  const labels = {
    ".skip-link": t("Skip to content", "跳至内容"),
    '[data-nav="create"]': t("Create a post", "创建帖子"),
    '[data-nav="saved"]': t("Saved links", "已保存链接"),
    ".site-footer > div:first-child p": t("A question. A place. Seven days.", "一个问题，一个地方，七天时间。"),
    "#install-app": t("Install app", "安装应用"),
    '.footer-links a[href="/privacy"]': t("Privacy & retention", "隐私与数据保留"),
    '.footer-links a[href="/secrex"]': t("Secrex", "Secrex 阅后即焚"),
    ".footer-links span": t("Made for small conversations.", "让身边的交流更简单。"),
    "#connection-status": t("You’re offline. Publishing, voting, likes and replies need a connection. Results shown may be out of date.", "当前处于离线状态。发布、投票、点赞和回复需要联网，显示的结果可能不是最新的。"),
    "#install-title": t("Install ScaleTag", "安装 ScaleTag"),
    ".install-dialog > p:not([id])": t("Keep a little curiosity on your home screen. Publishing, voting and live results still need an internet connection.", "将 ScaleTag 放在主屏幕。发布、投票和查看实时结果仍需网络连接。"),
    "#install-native": t("Install ScaleTag", "安装 ScaleTag"),
    ".install-dialog dt:first-of-type": t("iPhone or iPad", "iPhone 或 iPad"),
    ".install-dialog dd:first-of-type": t("Open ScaleTag in Safari, tap Share, then Add to Home Screen. Choose Open as Web App if shown.", "在 Safari 中打开 ScaleTag，点击分享，然后选择添加到主屏幕。如果出现“作为网页应用打开”，请选择它。"),
    ".install-dialog dt:last-of-type": t("Android or desktop", "安卓或电脑"),
    ".install-dialog dd:last-of-type": t("Open your browser’s menu and choose Install app or Add to Home Screen, when available.", "打开浏览器菜单，选择安装应用或添加到主屏幕（如果可用）。"),
    "#install-message": t("No app store account is needed.", "无需应用商店账号。"),
    "#app-update strong": t("A new version is ready.", "新版本已准备就绪。"),
    "#app-update p": t("Finish or copy your draft before updating.", "更新前请完成或复制草稿。"),
    "#apply-update": t("Update & reload", "更新并重新加载"),
    "#dismiss-update": t("Later", "稍后"),
    ".loading-state": t("Loading…", "正在加载…"),
  };
  for (const [selector, text] of Object.entries(labels)) {
    const node = document.querySelector(selector);
    if (node) node.textContent = text;
  }
  document.querySelector("nav")?.setAttribute("aria-label", t("Main navigation", "主导航"));
  document.querySelector("#close-install")?.setAttribute("aria-label", t("Close installation guide", "关闭安装指南"));
  document.querySelector("#app-update")?.setAttribute("aria-label", t("App update", "应用更新"));
  document.querySelector("#dismiss-update")?.setAttribute("title", t("Remind me on my next visit", "下次访问时提醒我"));
}
const main = document.querySelector("#main");
const escape = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const icons = {
  arrow:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>',
  shield:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  qr: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h3v3h4v4h-7zm7 0v3"/></svg>',
  download:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>',
};
const intlLocale = intlLocaleFor(language);
const date = (time) =>
  new Intl.DateTimeFormat(intlLocale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(time));
const shortDate = (time) =>
  new Intl.DateTimeFormat(intlLocale, { month: "short", day: "numeric" }).format(
    new Date(time),
  );
const count = (value) => new Intl.NumberFormat(intlLocale).format(value);
export function postKindSwitch(current) {
  const entries = [
    ["/create", t("Poll", "投票")],
    ["/create/task", t("Task", "任务")],
    ["/create/sale", t("Free Giveaways", "闲置赠予")],
    ["/create/wanted", t("Wanted", "求赠")],
    ["/create/found", t("Lost & Found", "失物招领")],
    ["/secrex", t("Secrex", "Secrex 阅后即焚")],
  ];
  const links = entries.map(([path, label]) =>
    `<a href="${path}"${(path === current || (path === "/create/found" && current === "/create/lost")) ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  return `<nav class="post-kind-switch" aria-label="${t("Post type", "帖子类型")}">${links}</nav>`;
}
export const ballotsSubmitted = (value) => `${t("Ballots submitted", "已提交选票")}: ${count(value)}`;
const percent = (votes, total) =>
  total ? ((votes / total) * 100).toFixed(1).replace(/\.0$/, "") : "0";
function remaining(end, now = Date.now()) {
  const minutes = Math.max(0, Math.ceil((end - now) / 60000));
  if (!minutes) return t("Voting closed", "投票已结束");
  if (minutes >= 1440)
    return t(`${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h left`, `剩余 ${Math.floor(minutes / 1440)} 天 ${Math.floor((minutes % 1440) / 60)} 小时`);
  return minutes >= 60
    ? t(`${Math.floor(minutes / 60)}h ${minutes % 60}m left`, `剩余 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`)
    : t(`${minutes}m left`, `剩余 ${minutes} 分钟`);
}
function toast(message) {
  const element = document.querySelector("#toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    element.hidden = true;
  }, 4500);
}
async function api(path, body, { signal } = {}) {
  if (!navigator.onLine)
    throw new Error(
      t("You’re offline. Reconnect to publish, vote or load current results.", "当前离线。请重新连接后发布、投票或查看最新结果。"),
    );
  let response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      signal,
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
  } catch {
    throw new Error(t("Could not connect. Check your connection and try again.", "无法连接。请检查网络后重试。"));
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(
      t("The service is temporarily unavailable. Please try again.", "服务暂时不可用，请重试。"),
    );
  }
  if (!response.ok) {
    const error = new Error(
      translateError(data.error ?? t("Something went wrong. Please try again.", "操作失败，请重试。")),
    );
    error.status = response.status;
    throw error;
  }
  return data;
}
function locate() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation)
      return reject(
        new Error(
          t("Location is not supported in this browser. Try a browser with location access.", "此浏览器不支持定位。请使用支持定位的浏览器。"),
        ),
      );
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }),
      (e) =>
        reject(
          new Error(
            e.code === 1
              ? t("Location permission is required. Allow it in your browser settings and try again.", "需要定位权限。请在浏览器设置中允许定位后重试。")
              : e.code === 3
                ? t("Location timed out. Please try again.", "定位超时，请重试。")
                : t("Your location is unavailable. Check your device location settings and try again.", "无法获取位置。请检查设备定位设置后重试。"),
          ),
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 },
    );
  });
}
function notice() {
  return `<div class="retention-note">${icons.clock}<div><strong>${t("Available for 30 days. Backed up for recovery.", "保留 30 天，并保留用于灾难恢复的备份。")}</strong><p>${t("Posts leave the website 30 days after publication. Private daily backups are retained for up to 90 days after each backup is created. Save anything you need before the public link expires.", "帖子发布 30 天后从网站移除。每日私有备份自创建起最多保留 90 天。请在公开链接失效前保存需要的内容。")}</p></div></div>`;
}

export function postVisibilityFields() {
  return `<label for="post-visibility">${t("Post visibility", "帖子可见范围")}</label>
    <select id="post-visibility" name="visibility" aria-describedby="post-visibility-hint">
      <option value="public">${t("Public discovery", "公开发现")}</option>
      <option value="unlisted">${t("Anyone with the link", "仅通过链接访问")}</option>
    </select>
    <p id="post-visibility-hint" class="field-hint">${t("Anyone who has the link can open a link-only post. It stays out of PostList and the map.", "任何持有链接的人都可以打开仅链接可见的帖子。帖子不会出现在 PostList 或地图上。")}</p>`;
}

export function bindPostVisibility(form) {
  const visibility = form.elements.visibility;
  const fields = form.querySelector(".post-location-fields");
  const consent = fields.querySelector("input[type=checkbox]");
  const unlisted = () => visibility.value === "unlisted";
  function render() {
    fields.hidden = fields.disabled = unlisted();
  }
  visibility.addEventListener("change", render);
  form.addEventListener("draftreset", render);
  render();
  return {
    get unlisted() { return unlisted(); },
    payload(location) {
      return unlisted()
        ? { visibility: "unlisted" }
        : { visibility: "public", location, mapVisible: consent.checked };
    },
  };
}
const DATA_IMAGE_PATTERN =
  /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
function photoFields(prefix, label = t("Photos (optional)", "照片（选填）")) {
  return `<label for="${prefix}-images">${label}</label><input id="${prefix}-images" type="file" accept="image/jpeg,image/png,image/webp" multiple aria-describedby="${prefix}-image-hint ${prefix}-image-error"><p class="field-hint" id="${prefix}-image-hint">${t("Up to 2 JPEG, PNG or WebP photos. Each original must be at most 1 MiB (1,048,576 bytes). Originals are uploaded to the server for validation. Photos over 600 KiB are compressed to at most 300 KiB; smaller photos keep as much quality as possible. Photos are public; check for faces, addresses and other private details.", "最多 2 张 JPEG、PNG 或 WebP 照片，每张原图不超过 1 MiB（1,048,576 字节）。原图上传后由服务器验证，超过 600 KiB 的照片会压至不超过 300 KiB；较小的照片尽量保留画质。照片会公开，请先检查是否露出人脸、地址或其他隐私。")}</p><p id="${prefix}-image-error" class="form-error" role="alert" hidden></p><div id="${prefix}-photo-preview" class="sale-photo-preview"></div>`;
}
function bindPhotoInput(root, prefix) {
  const filesInput = root.querySelector(`#${prefix}-images`);
  const imageError = root.querySelector(`#${prefix}-image-error`);
  const preview = root.querySelector(`#${prefix}-photo-preview`);
  function validateFiles() {
    const files = [...(filesInput?.files ?? [])];
    if (files.length > 2)
      throw new Error(
        t("Choose no more than 2 photos.", "最多只能选择 2 张照片。"),
      );
    for (const file of files) {
      if (file.size > 1048576)
        throw new Error(
          t(
            `${file.name}: the original photo exceeds 1 MiB. Choose a smaller original.`,
            `${file.name}：原图超过 1 MiB，请选择较小的原图。`,
          ),
        );
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type))
        throw new Error(
          t(
            `${file.name}: choose a JPEG, PNG or WebP photo.`,
            `${file.name}：请选择 JPEG、PNG 或 WebP 照片。`,
          ),
        );
    }
    return files;
  }
  let previewURLs = [];
  function clearPreviews() {
    previewURLs.forEach((url) => URL.revokeObjectURL(url));
    previewURLs = [];
    preview?.replaceChildren();
  }
  filesInput.onchange = () => {
    clearPreviews();
    imageError.hidden = true;
    try {
      for (const file of validateFiles()) {
        const url = URL.createObjectURL(file);
        previewURLs.push(url);
        const figure = document.createElement("figure"),
          img = document.createElement("img"),
          caption = document.createElement("figcaption");
        img.src = url;
        img.alt = file.name;
        caption.textContent = `${file.name} · ${Math.ceil(file.size / 1024)} KiB`;
        figure.append(img, caption);
        preview.append(figure);
      }
    } catch (e) {
      imageError.textContent = e.message;
      imageError.hidden = false;
    }
  };
  window.addEventListener(
    "pagehide",
    () => previewURLs.forEach((url) => URL.revokeObjectURL(url)),
    { once: true },
  );
  return {
    validateFiles,
    async readImages(progressNode) {
      const files = validateFiles();
      if (!files.length) return [];
      if (progressNode)
        progressNode.textContent = t(
          "Preparing original photos…",
          "正在读取原始照片…",
        );
      const images = await Promise.all(
        files.map(
          (file) =>
            new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () =>
                reject(
                  new Error(
                    t(
                      "Could not read a photo. Select it again.",
                      "无法读取照片，请重新选择。",
                    ),
                  ),
                );
              reader.readAsDataURL(file);
            }),
        ),
      );
      if (progressNode)
        progressNode.textContent = t(
          "Uploading and checking photos. Please wait…",
          "正在上传并验证照片，请稍候…",
        );
      return images;
    },
  };
}
function uploadedPhotosHtml(images = [], labelEn = "Photo", labelZh = "照片") {
  const valid = (images ?? []).filter((src) => DATA_IMAGE_PATTERN.test(src));
  if (!valid.length) return "";
  return `<div class="sale-photos">${valid
    .map(
      (src, i) =>
        `<img src="${escape(src)}" alt="${t(`${labelEn} ${i + 1}`, `${labelZh} ${i + 1}`)}" loading="lazy">`,
    )
    .join("")}</div>`;
}

export {
  t,
  main,
  escape,
  icons,
  date,
  shortDate,
  count,
  percent,
  remaining,
  toast,
  api,
  locate,
  notice,
  DATA_IMAGE_PATTERN,
  photoFields,
  bindPhotoInput,
  uploadedPhotosHtml,
};

export function managementPasswordForm(unlock) {
  main.innerHTML = `<section class="manage-page"><form id="manage-password-form" class="form-card">
    <h1>${t("Manage this post", "管理此帖子")}</h1>
    <label for="manage-password">${t("Management password", "管理密码")}</label>
    <div class="manage-password-input">
      <input id="manage-password" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="128" required>
      <button id="manage-password-toggle" type="button" class="button secondary small" aria-controls="manage-password">${t("Show password", "显示密码")}</button>
    </div>
    <button class="button" type="submit">${t("Unlock", "解锁")}</button>
    <p class="form-error" role="alert" hidden></p>
  </form></section>`;
  const form = main.querySelector("#manage-password-form");
  const input = form.querySelector("input");
  const submit = form.querySelector('[type="submit"]');
  const toggle = form.querySelector("#manage-password-toggle");
  const error = form.querySelector(".form-error");
  function setVisible(visible) {
    input.type = visible ? "text" : "password";
    toggle.textContent = visible ? t("Hide password", "隐藏密码") : t("Show password", "显示密码");
  }
  const mask = () => setVisible(false);
  toggle.onclick = () => setVisible(input.type === "password");
  window.addEventListener("pagehide", mask);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    mask();
    const value = input.value.trim();
    if (!value) {
      error.textContent = t("The management password is invalid.", "管理密码不正确。");
      error.hidden = false;
      input.focus();
      input.select();
      return;
    }
    submit.disabled = toggle.disabled = true;
    error.hidden = true;
    try {
      await unlock(value);
      input.value = "";
      window.removeEventListener("pagehide", mask);
    } catch (e) {
      error.textContent = e.status === 403
        ? t("The management password is invalid.", "管理密码不正确。")
        : e.message;
      error.hidden = false;
      input.focus();
      input.select();
    } finally {
      submit.disabled = toggle.disabled = false;
    }
  };
}

export function managementDetails(url) {
  return `<p>${t("Save the management URL and password. The password cannot be recovered if lost.", "请保存管理网址和密码。密码丢失后无法找回。")}</p>
    <label for="manage-link">${t("Management URL", "管理网址")}</label>
    <input id="manage-link" readonly value="${escape(url)}">
    <button id="copy-manage-link" type="button" class="button secondary small">${t("Copy URL and password", "复制网址和密码")}</button>
    <div id="manage-copy-fallback" hidden>
      <label for="manage-copy-text">${t("Management details to copy", "可复制的管理信息")}</label>
      <textarea id="manage-copy-text" readonly rows="3"></textarea>
    </div>`;
}

export function linkCopyFallback(inputId) {
  return `<div hidden><label for="${inputId}">${t("Public link", "公开链接")}</label><input id="${inputId}" readonly></div>`;
}

export function bindLinkCopy(control, getLink, copiedMessage) {
  const fallback = control.nextElementSibling;
  const input = fallback.querySelector("input");
  let copyRequest = 0;
  control.onclick = async () => {
    const link = getLink();
    if (!link) return;
    const request = ++copyRequest;
    const current = () => request === copyRequest && control.isConnected && getLink() === link;
    try {
      await navigator.clipboard.writeText(link);
      if (!current()) return;
      fallback.hidden = true;
      toast(copiedMessage);
    } catch {
      if (!current()) return;
      input.value = link;
      fallback.hidden = false;
      input.focus();
      input.select();
      toast(t("Copy the selected link.", "请复制选中的链接。"));
    }
  };
}

export function bindManagementCopy(url, key) {
  const button = main.querySelector("#copy-manage-link");
  const fallback = main.querySelector("#manage-copy-fallback");
  const input = main.querySelector("#manage-copy-text");
  function clearFallback() {
    if (fallback) fallback.hidden = true;
    if (input) input.value = "";
  }
  function onPageHide() {
    if (!button?.isConnected) {
      window.removeEventListener("pagehide", onPageHide);
      return;
    }
    clearFallback();
  }
  window.addEventListener("pagehide", onPageHide);
  button.onclick = async () => {
    const message = t(`Management URL: ${url}\nManagement password: ${key}`, `管理网址：${url}\n管理密码：${key}`);
    try {
      await navigator.clipboard.writeText(message);
      if (!button.isConnected) return;
      clearFallback();
      toast(t("Management details copied.", "管理信息已复制。"));
    } catch {
      if (!button.isConnected) return;
      fallback.hidden = false;
      input.value = message;
      input.focus();
      input.select();
      toast(t("Copy the selected management details.", "请复制选中的管理信息。"));
    }
  };
}

export function mountNativeShare(anchor, { title, url } = {}) {
  if (!anchor || !url || typeof navigator?.share !== "function") return;
  if (typeof navigator.canShare === "function") {
    try {
      if (!navigator.canShare({ title, url })) return;
    } catch {
      return;
    }
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "button secondary";
  btn.dataset.nativeShare = "";
  btn.textContent = t("Share link", "分享链接");
  let sharing = false;
  btn.onclick = async () => {
    if (sharing) return;
    sharing = true;
    btn.disabled = true;
    try {
      await navigator.share({ title, url });
    } catch (error) {
      if (error?.name !== "AbortError") {
        toast(t("Could not open share sheet. Use Copy link instead.", "无法打开系统分享，请改用复制链接。"));
      }
    } finally {
      sharing = false;
      btn.disabled = false;
    }
  };
  anchor.before(btn);
}

export function setActiveNav(name) {
  document.querySelectorAll("header nav a[data-nav]").forEach((link) => {
    const active = link.dataset.nav === name;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

export function mountPollOptionOrder(row, onMove) {
  const controls = document.createElement("div");
  controls.className = "poll-option-order";
  controls.innerHTML = `<button type="button" class="button secondary small">↑</button>
    <button type="button" class="button secondary small">↓</button>`;
  const [up, down] = controls.children;
  row.querySelector("input").after(controls);

  up.onclick = () => {
    row.previousElementSibling?.before(row);
    onMove();
    (up.disabled ? down : up).focus();
  };
  down.onclick = () => {
    row.nextElementSibling?.after(row);
    onMove();
    (down.disabled ? up : down).focus();
  };
}

export function syncPollOptionOrder(row, index, total) {
  const [up, down] = row.querySelector(".poll-option-order").children;
  const number = index + 1;
  up.setAttribute("aria-label", t(`Move option ${number} up`, `上移选项 ${number}`));
  down.setAttribute("aria-label", t(`Move option ${number} down`, `下移选项 ${number}`));
  up.disabled = index === 0;
  down.disabled = index === total - 1;
}

export function showFormError(node, error, { focus = true } = {}) {
  const msg = typeof error === "string" ? error : (error?.message ?? "");
  node.textContent = msg;
  node.hidden = !msg;
  if (msg && focus) {
    node.tabIndex = -1;
    node.scrollIntoView?.({ block: "nearest" });
    node.focus?.({ preventScroll: true });
  }
}

export function bindCharCounter(input, counterEl, statusEl) {
  if (!input || !counterEl) return () => {};
  const max = input.maxLength;
  if (!(max > 0)) return () => {};
  function update() {
    const used = input.value.length;
    counterEl.textContent = `${count(used)} / ${count(max)}`;
    const near = used >= max * 0.9;
    counterEl.classList.toggle("char-limit-near", near);
    if (statusEl) {
      const status = used >= max
        ? t("Character limit reached.", "已达到字数上限。")
        : near
          ? t("Approaching the character limit.", "已接近字数上限。")
          : "";
      if (statusEl.textContent !== status) statusEl.textContent = status;
    }
  }
  input.addEventListener("input", update);
  input.addEventListener("draftreset", update);
  input.form?.addEventListener("draftreset", update);
  update();
  return update;
}
