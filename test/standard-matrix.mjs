// Pure test specification: no application, Playwright, file or environment dependencies.
export const matrix = [];
function add(id, expected, group, input = {}, source = "src/store.js") {
  matrix.push({ id, expected, group, input, source });
}
add("poll-availability", "201-confirmed-hidden", "ui", {}, "README.md#polls");
add("task-link-only", "managed-visible-reply", "ui", {}, "README.md#tasks-and-replies");

function publish(type, name, fields, valid) {
  add(`${type}-publish-${name}`, valid ? "201-persisted" : "400-unchanged", "publish",
    { type, fields }, "src/validation.js");
}
for (const type of ["poll", "task", "sale"]) {
  for (const [field, max] of [["title", 140], ["description", 4000], ["signature", 60],
    ...(type === "task" ? [["reward", 160]] : type === "sale" ? [["pickupLocation", 300]] : [])]) {
    for (const n of [0, 1, max - 1, max, max + 1]) {
      const optional = field === "description" ? type === "poll" : field === "signature" && type !== "poll";
      publish(type, `${field}-${n}`, { [field]: "a".repeat(n) }, n <= max && (optional || n > 0));
    }
  }
  publish(type, "no-consent", { retentionAccepted: false }, false);
  publish(type, "no-position", { location: null }, false);
  publish(type, "unlisted", { visibility: "unlisted", location: null }, true);
  publish(type, "unknown-visibility", { visibility: "private" }, false);
  for (const action of ["manage", "edit", "state", "qr"]) {
    for (const role of action === "qr" ? ["visitor"] : ["owner", "visitor", "other"]) {
      add(`${type}-${action}-${role}`, role !== "owner" && action !== "qr" ? "403-unchanged" : "200-verified",
        "access", { type, action, role });
    }
  }
  for (const consent of ["unlisted", "list", "map"]) {
    add(`${type}-discovery-${consent}`, consent === "map" ? "list-map" : consent === "list" ? "list-only" : "link-only",
      "discovery", { type, consent });
  }
}
for (const [field, max] of [["latitude", 90], ["longitude", 180]]) {
  for (const n of [-max - 1, -max, -max + 1, max - 1, max, max + 1])
    publish("poll", `${field}-${n}`, { location: { latitude: 0, longitude: 0, [field]: n } }, Math.abs(n) <= max);
}
for (const n of [0, 1, 1.5, 2, 167, 168, 169])
  publish("poll", `hours-${n}`, { votingHours: n }, [1, 2, 167, 168].includes(n));
for (const n of [1, 2, 3, 11, 12, 13])
  publish("poll", `options-${n}`, { options: Array.from({ length: n }, (_, i) => `Choice ${i}`) }, n >= 2 && n <= 12);
for (const n of [0, 1, 119, 120, 121])
  publish("poll", `label-${n}`, { options: ["A".repeat(n), "B"] }, n > 0 && n <= 120);
publish("poll", "duplicate", { options: ["Oak", " oak "] }, false);
publish("poll", "invalid-mode", { selectionMode: "ranked" }, false);
publish("poll", "invalid-results", { resultsVisibility: "never" }, false);
publish("poll", "single-if-needed", { allowIfNeeded: true }, false);
for (const [mode, body, status, counts] of [
  ["single", { optionId: 0 }, 400], ["single", { optionId: 1 }, 200, [1, 0]],
  ["single", { optionId: 2 }, 200, [0, 1]], ["single", { optionId: 3 }, 400],
  ["single", { optionIds: [1, 2] }, 400], ["multiple", { optionIds: [] }, 400],
  ["multiple", { optionIds: [1] }, 200, [1, 0]], ["multiple", { optionIds: [1, 1] }, 400],
  ["multiple", { optionIds: [1, 2] }, 200, [1, 1]], ["multiple", { optionIds: [1, 3] }, 400],
  ["availability", { optionIds: [1], ifNeededOptionIds: [2] }, 200, [1, 0]],
  ["availability", { optionIds: [1], ifNeededOptionIds: [1] }, 400],
  ["availability", { optionIds: [], ifNeededOptionIds: [] }, 200, [0, 0]],
]) {
  const choices = body.optionId ?? (body.optionIds.join("-") || "none");
  add(`vote-${mode}-${choices}${body.ifNeededOptionIds ? `-maybe-${body.ifNeededOptionIds.join("-") || "none"}` : ""}`,
    status === 200 ? "200-counted" : "400-unchanged", "vote", { mode, body, status, counts });
}
for (const [action, status] of Object.entries({
  anonymous: 403, duplicate: 409, closed: 409, locked: 409, change: 200, withdraw: 200, revote: 200,
  "edit-question": 409, "edit-description": 200, "no-ballot": 409, "mixed-withdraw": 400,
})) add(`poll-ballot-${action}`, `${status}-${status === 200 ? "persisted" : "unchanged"}`, "ballot", { action, status });
for (const visibility of ["live", "after_close", "organizer_first"])
  add(`poll-results-${visibility}`, "owner-visitor-close", "results", { visibility });
for (const type of ["poll", "task", "sale"]) {
  const states = {
    poll: ["open", "closed", "confirmed", "withdrawn"],
    task: ["open", "in_progress", "completed", "closed", "withdrawn"],
    sale: ["open", "reserved", "claimed", "closed"],
  }[type];
  for (const from of states) for (const to of [...states, "invalid"]) {
    let status = 200;
    if (to === "invalid" || (type === "poll" && to === "open")) status = 400;
    else if ((from === "withdrawn" && to !== "withdrawn") || (type === "sale" && from === "closed")) status = 404;
    else if (type === "task" && ["completed", "closed"].includes(from) && ![from, "withdrawn"].includes(to)) status = 409;
    else if (type === "sale" && from === "claimed" && ["reserved", "open"].includes(to)) status = 409;
    add(`${type}-owner-${from}-to-${to}`, `${status}-${status === 200 ? "persisted" : "unchanged"}`, "transition",
      { type, from, to, status });
  }
}
for (const kind of ["task", "wanted", "found", "lost"]) {
  if (kind !== "task") {
    publish("task", `${kind}-reward`, { taskKind: kind }, false);
    publish("task", `${kind}-deadline`, { taskKind: kind, reward: undefined, taskDueAt: 1900000020000 }, false);
  }
  for (const [action, status] of Object.entries({
    submit: 201, consent: 400, cookie: 403, contact: 400, completed: 409, closed: 409, assigned: 409,
    cooldown: 429, retry: 201, "wrong-form": 400, "assign-denied": 403, reopen: 200,
  })) add(`${kind}-reply-${action}`, `${status}-${status >= 400 ? "unchanged" : "verified"}`, "reply", { kind, action, status });
}
for (const n of [0, 1, 1.5, 2, 98, 99, 100])
  publish("sale", `quantity-${n}`, { quantity: n }, [1, 2, 98, 99].includes(n));
for (const [action, status] of Object.entries({
  below: 400, zero: 200, one: 200, full: 200, above: 400, stale: 409, visitor: 403, single: 409,
})) add(`sale-stock-${action}`, `${status}-${status === 200 ? "persisted" : "unchanged"}`, "stock", { action, status });
for (const [action, status] of Object.entries({
  cookie: 403, past: 400, late: 400, pending: 200, cancel: 200, accept: 200, release: 200, expire: 200,
})) add(`pickup-${action}`, `${status}-${status === 200 ? "verified" : "unchanged"}`, "pickup", { action, status });
for (const minutes of [14, 15, 16, 59, 60, 61, 1439, 1440, 1441, 10079, 10080, 10081]) {
  const valid = [15, 60, 1440, 10080].includes(minutes);
  add(`secrex-life-${minutes}`, valid ? "201-expiry" : "400-unchanged", "secrex", { minutes, valid }, "src/secrex.js");
}
for (const action of ["wrong-password", "session", "rival", "wrong-end", "destroy", "revoke", "wrong-revoke",
  "late-revoke", "pending-expiry", "session-expiry", "capped"])
  add(`secrex-${action}`, "session-verified", "secrex", { action }, "src/secrex-store.js");
for (const action of ["like", "report", "freeze", "no-like-cookie", "no-report-cookie"])
  add(`social-${action}`, action.startsWith("no") ? "403-unchanged" : "unique-verified", "social", { action });

for (const type of ["sale", "wanted", "found", "lost", "secrex"])
  add(`${type}-browser`, type === "secrex" ? "unlock-destroy" : "201-manage-visitor", "journey", { type }, "README.md#six-core-features");
for (const type of ["poll", "task", "sale"]) {
  add(`${type}-saved`, "save-filter-remove-undo", "saved", { type }, "public/local-posts.js");
  publish(type, "blocked-title", { title: "osti" }, false);
  for (const count of [0, 1, 2, 3])
    add(`${type}-photos-${count}`, count <= 2 ? "201-reencoded" : "400-unchanged", "photo", { type, count }, "src/sale-images.js");
  for (const delta of [-1, 0, 1]) {
    add(`${type}-retention-${delta}`, delta < 0 ? "200-readable" : "404-expired", "expiry", { type, delta });
  }
}
for (const kind of ["found", "lost"])
  add(`${kind}-photo`, "400-unchanged", "photo", { type: "task", count: 1, kind }, "src/validation.js");
for (const type of ["task", "sale"]) {
  const max = (type === "sale" ? 3 : 30) * 86400000;
  for (const ms of [-1, 0, 1, max - 1, max, max + 1]) {
    const valid = ms > 0 && ms <= max;
    add(`${type}-deadline-${ms}`, valid ? "201-persisted" : "400-unchanged", "deadline", { type, ms, valid });
  }
}
for (const action of ["before", "at", "after", "reschedule", "clear", "completed", "closed"])
  add(`task-due-${action}`, ["completed", "closed", "at", "after"].includes(action) ? "409-unchanged" : "201-replied",
    "due", { action });
for (const action of ["upcoming", "now", "finished", "reserved", "claimed"])
  add(`sale-window-${action}`, ["upcoming", "now"].includes(action) ? "listed-calendar" : "excluded-no-calendar", "window", { action });
for (const path of ["posts", "map"]) {
  for (const radiusKm of [1, 2, 3, 10, 50, 99, 100, 101]) {
    const valid = [2, 10, 50, 100].includes(radiusKm);
    add(`${path}-radius-${radiusKm}`, valid ? "200-empty" : "400-unchanged", "search",
      { path, fields: { radiusKm, location: { latitude: 0, longitude: 0 } } }, "src/app.js");
  }
  for (const n of [0, 1, 119, 120, 121])
    add(`${path}-query-${n}`, n <= 120 ? "200-empty" : "400-unchanged", "search",
      { path, fields: { query: "a".repeat(n) } }, "src/app.js");
  for (const [field, value] of Object.entries({ status: "inactive", type: "other", pickup: "past", sort: "nearest", radiusKm: 10 }))
    add(`${path}-invalid-${field}`, "400-unchanged", "search", { path, fields: { [field]: value } }, "src/app.js");
}
for (const n of [0, 1, 2, 19, 20, 21])
  add(`saved-size-${n}`, n >= 1 && n <= 20 ? "200-ordered" : "400-unchanged", "statuses", { n }, "src/app.js");
for (const type of ["poll", "task", "sale"]) {
  add(`${type}-visits`, "distinct-7-30", "traffic", { type }, "src/traffic.js");
  add(`${type}-draft`, "owner-public-fields-only", "draft", { type }, "public/local-posts.js");
}
add("offline-saved", "offline-readable-reconnect", "offline", {}, "public/offline.js");
for (const [field, max] of [["text", 12000], ["files", 3], ["bytes", 1048576]]) {
  for (const size of [0, 1, max - 1, max, max + 1]) {
    const valid = size <= max && (field !== "text" || size > 0);
    add(`secrex-${field}-${size}`, valid ? "201-shared" : "ui-unchanged", "bundle",
      { type: "secrex", field, size, valid }, "public/secrex.js");
  }
}
add("task-discovery-twins", "public-only-noindex", "crosscheck", {}, "test/discovery.test.js:43");
add("sale-two-managers", "403-200-200-409-stock-2", "crosscheck", {}, "test/app.test.js:195");
add("pickup-window-reapply", "pending-none-pending", "crosscheck", {}, "test/app.test.js:1141");
add("poll-organizer-expiry", "private-to-public-1-0", "crosscheck", {}, "test/app.test.js:712");
for (const type of ["poll", "task", "sale"]) {
  add(`${type}-six-reporters`, "freeze-sixth", "crosscheck", { type }, "test/reports.browser.mjs:34");
  add(`${type}-poster`, "png-2480x3508", "crosscheck", { type }, "test/poster.browser.mjs:58");
}
for (const quantity of [0, 1, 1.5, 99, 100])
  add(`sale-ui-quantity-${quantity}`, [1, 99].includes(quantity) ? "201-claimed" : "ui-unchanged",
    "crosscheck", { quantity }, "public/sales.js");
for (let count = 2; count <= 12; count++)
  add(`poll-ui-choices-${count}`, "201-persisted", "crosscheck", { count }, "public/app.js");
add("poll-ui-duplicate", "400-unchanged", "crosscheck", { count: 2, duplicate: true }, "src/validation.js");
for (const lang of ["en", "zh", "ja", "ko", "fr", "pt", "es", "de", "it"])
  add(`mobile-create-${lang}`, "localized-320px", "crosscheck", { lang }, "test/locale.browser.mjs");
