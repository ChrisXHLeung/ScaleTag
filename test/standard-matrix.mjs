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
