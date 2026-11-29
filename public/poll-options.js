import { count, t } from "/common.js";
import { localTimeRangeText, readLocalDateTime, toLocalDateTime } from "/pickup.js";

export function pollOptionValue({ label, startsAt, endsAt }) {
  return startsAt === undefined ? label : { label, startsAt, endsAt };
}

export function pollOptionText(option) {
  return option.startsAt === undefined
    ? option.label
    : `${option.label} · ${localTimeRangeText(option)}`;
}

export function pollAvailabilityCounts({ votes, ifNeededVotes }) {
  const available = count(votes);
  const ifNeeded = count(ifNeededVotes);
  return `${t(`${available} available`, `${available} 票确定可行`)} · ${t(`${ifNeeded} if needed`, `${ifNeeded} 票必要时可行`)}`;
}

export function mountPollOptionTime(row, choice = "") {
  const label = typeof choice === "string" ? choice : choice?.label;
  row.querySelector("input").value = typeof label === "string" ? label.slice(0, 120) : "";
  const details = document.createElement("details");
  details.className = "poll-option-time";
  details.innerHTML = `<summary></summary>
    <div class="poll-option-fields">
      <label>${t("Start time", "开始时间")}<input type="datetime-local"></label>
      <label>${t("End time", "结束时间")}<input type="datetime-local"></label>
    </div>
    <p class="field-hint">${t("Times use your device’s time zone.", "时间以设备所在时区为准。")}</p>`;
  const [start, end] = details.querySelectorAll("input");
  for (const [input, time] of [[start, choice?.startsAt], [end, choice?.endsAt]]) {
    input.value = typeof time === "string" ? time : toLocalDateTime(time);
    if (Number.isSafeInteger(time)) {
      input.defaultValue = input.value;
      input.dataset.originalTime = time;
    }
  }
  details.open = Boolean(start.value || end.value);
  row.append(details);
}

export function numberPollOptionTime(row, number) {
  const summary = row.querySelector(".poll-option-time summary");
  summary.textContent = t("Add an optional time", "添加时段（选填）");
  summary.setAttribute("aria-label", `${t(`Option ${number}`, `选项 ${number}`)} · ${summary.textContent}`);
}

function readTime(input) {
  if (input.value === input.defaultValue && input.dataset.originalTime)
    return Number(input.dataset.originalTime);
  return readLocalDateTime(input);
}

export function readPollOption(row, { draft = false } = {}) {
  const label = row.querySelector("input").value;
  const [start, end] = row.querySelectorAll(".poll-option-time input");
  if (!start.value && !end.value) return draft ? label : label.trim();
  const startsAt = readTime(start);
  const endsAt = readTime(end);
  if (startsAt >= 0 && endsAt < Date.UTC(10000, 0, 1) && startsAt < endsAt) return { label: draft ? label : label.trim(), startsAt, endsAt };
  if (draft) return { label, startsAt: start.value, endsAt: end.value };
  const details = start.closest("details");
  details.open = true;
  (start.value && startsAt >= 0 && startsAt < Date.UTC(10000, 0, 1) ? end : start).focus();
  throw new Error(t("Choose a valid start and end time for this option.", "请选择有效的选项开始和结束时间。"));
}
