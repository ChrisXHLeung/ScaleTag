import { api, date, escape, showFormError, t } from "/common.js";
import { readLocalDateTime, toLocalDateTime } from "/pickup.js";
import {
  createPickupApplicantKeyPair,
  decryptPickupLocationForApplicant,
  encryptPickupLocationForApplicant,
} from "/pickup-crypto.js";

function applicantKeyStorageKey(saleId) {
  return `scaletag-pickup-key-${saleId}`;
}

function readApplicantKey(saleId) {
  try {
    const raw = localStorage.getItem(applicantKeyStorageKey(saleId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.applicantPublicKey !== "string" || !parsed.privateKeyBundle) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeApplicantKey(saleId, keyPair) {
  try {
    localStorage.setItem(applicantKeyStorageKey(saleId), JSON.stringify({
      applicantPublicKey: keyPair.applicantPublicKey,
      privateKeyBundle: keyPair.privateKeyBundle,
    }));
    return true;
  } catch {
    return false;
  }
}

export function clearApplicantKey(saleId) {
  try {
    localStorage.removeItem(applicantKeyStorageKey(saleId));
  } catch {
    // Ignore storage removal errors in restricted browsers.
  }
}

export function mountPickupRequest(host, sale) {
  host.innerHTML = `
    <p>${t("Request pickup first. Return in this browser to see if you were selected.", "请先申请领取，再用同一浏览器回来查看是否获选。")}</p>
    <form id="pickup-request-form" hidden>
      <label for="pickup-request-time">${t("When can you pick it up?", "你什么时候可以领取？")}</label>
      <input type="datetime-local" id="pickup-request-time" required>
      <p class="field-hint">${t("Times use your device’s time zone.", "时间以设备所在时区为准。")}</p>
      <button class="button secondary small" type="submit">${t("Request pickup", "申请领取")}</button>
    </form>
    <p id="pickup-request-status" role="status"></p>
    <p id="requested-pickup-time" class="field-hint" hidden></p>
    <div id="pickup-request-details" hidden></div>
    <div class="local-post-controls">
      <button class="button secondary small" type="button" id="check-pickup-request">${t("Check pickup request", "查看领取申请")}</button>
      <button class="button secondary small" type="button" id="cancel-pickup-request" hidden>${t("Cancel pickup request", "取消领取申请")}</button>
    </div>
    <p class="form-error" role="alert" hidden></p>`;
  const form = host.querySelector("form");
  const time = form.querySelector("input");
  const submit = form.querySelector("button");
  const details = host.querySelector("#pickup-request-details");
  const status = host.querySelector("#pickup-request-status");
  const requestedTime = host.querySelector("#requested-pickup-time");
  const check = host.querySelector("#check-pickup-request");
  const cancel = host.querySelector("#cancel-pickup-request");
  const error = host.querySelector('[role="alert"]');
  let busy = false, queued = false, revision = 0, expiryTimer;
  let observedHold = sale.reservedUntil;
  let observedWindow = JSON.stringify(sale.pickupWindow ?? null);

  function syncWindowBounds(window) {
    time.max = toLocalDateTime(window?.endsAt ?? sale.endsAt);
    if (window) time.min = toLocalDateTime(window.startsAt);
    else time.removeAttribute("min");
  }

  function clearLocation() {
    clearTimeout(expiryTimer);
    details.textContent = "";
    details.hidden = true;
  }

  async function render(result, requestRevision) {
    if (result.state === "none" || result.state === "unavailable") {
      clearApplicantKey(sale.id);
    }
    let decryptedLocation = null;
    let decryptError = null;
    if (result.state === "accepted") {
      const stored = readApplicantKey(sale.id);
      if (!stored || !result.encryptedPickupLocation || !result.applicantPublicKey || !result.requestId) {
        decryptError = t(
          "Could not decrypt the pickup location in this browser. The local encryption key is missing or cleared.",
          "无法在此浏览器中解密领取地点。本地加密密钥已丢失或被清除。",
        );
      } else {
        try {
          decryptedLocation = await decryptPickupLocationForApplicant(
            stored.privateKeyBundle,
            result.applicantPublicKey,
            result.encryptedPickupLocation,
            `${sale.id}:${result.requestId}`,
          );
        } catch {
          decryptError = t(
            "Could not decrypt the pickup location in this browser. The local encryption key is missing or cleared.",
            "无法在此浏览器中解密领取地点。本地加密密钥已丢失或被清除。",
          );
        }
      }
    }
    if (requestRevision !== revision || !host.isConnected) return;
    clearLocation();
    if ((!["pending", "accepted"].includes(result.state) && document.activeElement === cancel) ||
        (result.state !== "none" && form.contains(document.activeElement))) check.focus();
    form.hidden = result.state !== "none";
    cancel.hidden = !["pending", "accepted"].includes(result.state);
    status.textContent = result.state === "accepted"
      ? t("Your pickup request was confirmed.", "你的领取申请已确认。")
      : result.state === "pending"
        ? t("Your pickup request is pending.", "你的领取申请正在等待确认。")
        : result.state === "unavailable" ? t("This giveaway is no longer available.", "这条闲置赠予已下架或到期。") : "";
    requestedTime.hidden = !result.pickupAt;
    requestedTime.textContent = result.pickupAt ? `${t("Requested pickup time", "申请领取时间")} · ${date(result.pickupAt)}` : "";
    if (result.state === "accepted") {
      if (decryptError) {
        showFormError(error, decryptError, { focus: false });
      } else {
        details.textContent = decryptedLocation;
        details.hidden = false;
      }
      expiryTimer = setTimeout(() => { clearLocation(); void run("status"); }, Math.max(0, result.reservedUntil - result.serverTime));
    }
    if (result.pickupAt) time.value = toLocalDateTime(result.pickupAt);
  }

  async function run(action, pickupAt) {
    if (busy) {
      if (action === "status") queued = true;
      return;
    }
    if (!host.isConnected || document.hidden) return;
    busy = true;
    const requestRevision = revision;
    if (action === "status") clearLocation();
    error.hidden = true;
    for (const button of [submit, check, cancel]) button.setAttribute("aria-disabled", "true");
    let generatedKey = false;
    try {
      const payload = { action, pickupAt };
      if (action === "request") {
        const existing = readApplicantKey(sale.id);
        if (existing) {
          payload.applicantPublicKey = existing.applicantPublicKey;
        } else {
          const keyPair = await createPickupApplicantKeyPair();
          if (!writeApplicantKey(sale.id, keyPair)) {
            throw new Error(t(
              "This browser cannot store the encryption key needed to receive the private pickup location.",
              "此浏览器无法保存接收私密领取地点所需的加密密钥。",
            ));
          }
          generatedKey = true;
          payload.applicantPublicKey = keyPair.applicantPublicKey;
        }
      }
      const result = await api(`/api/sales/${sale.id}/pickup-request`, payload);
      if (action === "cancel") clearApplicantKey(sale.id);
      if (requestRevision === revision && host.isConnected) await render(result, requestRevision);
    } catch (e) {
      if (generatedKey) clearApplicantKey(sale.id);
      if (requestRevision === revision && host.isConnected) showFormError(error, e, { focus: false });
    } finally {
      busy = false;
      for (const button of [submit, check, cancel]) button.removeAttribute("aria-disabled");
      if (queued) {
        queued = false;
        void run("status");
      }
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const pickupAt = readLocalDateTime(time);
    if (!Number.isSafeInteger(pickupAt)) {
      showFormError(error, t("Choose a future time within the pickup hours and giveaway lifetime.", "请选择领取时段和赠予有效期内的未来时间。"), { focus: false });
      return;
    }
    void run("request", pickupAt);
  };
  check.onclick = () => { if (!busy) void run("status"); };
  cancel.onclick = () => {
    if (!busy && confirm(t("Cancel this pickup request?", "取消这条领取申请？"))) {
      clearLocation();
      void run("cancel");
    }
  };
  syncWindowBounds(sale.pickupWindow);
  window.addEventListener("pagehide", () => { revision++; clearLocation(); });
  window.addEventListener("pageshow", event => { if (event.persisted) void run("status"); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void run("status"); });
  void run("status");

  return state => {
    const nextWindow = "pickupWindow" in state ? JSON.stringify(state.pickupWindow ?? null) : observedWindow;
    if (observedHold === state.reservedUntil && nextWindow === observedWindow) return;
    observedHold = state.reservedUntil;
    observedWindow = nextWindow;
    if ("pickupWindow" in state) syncWindowBounds(state.pickupWindow);
    revision++;
    clearLocation();
    void run("status");
  };
}

export function mountPickupManagement(host, sale, key, onChange, getPickupLocation) {
  host.innerHTML = `
    <h3>${t("Pickup requests", "领取申请")}</h3>
    <button type="button" class="button secondary small" id="refresh-pickup-requests">${t("Refresh pickup requests", "刷新领取申请")}</button>
    <p role="status" class="field-hint"></p>
    <ul></ul><p class="form-error" role="alert" hidden></p>`;
  const refresh = host.querySelector("button");
  const list = host.querySelector("ul");
  const status = host.querySelector('[role="status"]');
  const error = host.querySelector('[role="alert"]');
  let busy = false;
  let latestRequests = sale.pickupRequests ?? [];

  function render(current) {
    if (current.saleState === "claimed") {
      host.remove();
      return;
    }
    if (Array.isArray(current.pickupRequests)) latestRequests = current.pickupRequests;
    if (list.contains(document.activeElement)) refresh.focus();
    status.textContent = current.selectedPickupRequestId
      ? t("A pickup request is confirmed.", "已确认一条领取申请。")
      : latestRequests.length ? "" : t("No pickup requests yet.", "暂时没有领取申请。");
    list.innerHTML = latestRequests.map(request => `
      <li><span>${escape(date(request.pickupAt))}</span>
      ${current.selectedPickupRequestId === request.id ? ` <strong>${t("Confirmed", "已确认")}</strong>` : ""}
      ${current.selectedPickupRequestId ? "" : ` <button type="button" class="button secondary small" data-request-id="${escape(request.id)}">${t("Confirm pickup request", "确认领取申请")}</button>`}</li>`).join("");
  }

  async function update(path, data) {
    if (busy) return;
    busy = true;
    error.hidden = true;
    const buttons = [...host.querySelectorAll("button")];
    buttons.forEach(button => button.setAttribute("aria-disabled", "true"));
    try {
      const payload = typeof data === "function" ? await data() : data;
      const current = await api(`/api/sales/${sale.id}/${path}`, { key, ...payload });
      if (host.isConnected) onChange(current);
    } catch (e) {
      if (host.isConnected) showFormError(error, e, { focus: false });
    } finally {
      busy = false;
      buttons.forEach(button => button.removeAttribute("aria-disabled"));
    }
  }

  refresh.onclick = () => void update("manage");
  list.onclick = event => {
    const button = event.target.closest("[data-request-id]");
    if (!busy && button) {
      const requestId = button.dataset.requestId;
      void update("state", async () => {
        const request = latestRequests.find(item => item.id === requestId);
        const location = getPickupLocation?.();
        if (!request?.applicantPublicKey || !location) {
          throw new Error(t("Refresh pickup requests and try again.", "请刷新领取申请后重试。"));
        }
        const encryptedPickupGrant = await encryptPickupLocationForApplicant(
          request.applicantPublicKey,
          location,
          `${sale.id}:${requestId}`,
        );
        return { state: "reserved", requestId, encryptedPickupGrant };
      });
    }
  };
  render(sale);
  return { render, refresh: () => void update("manage") };
}
