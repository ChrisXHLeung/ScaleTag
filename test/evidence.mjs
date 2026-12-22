// The one place that writes test evidence. Every assertion prints a CHECK line (name, expected, actual,
// result, tested SHA) before it returns or throws. Values are sensitive unless the caller opts in with
// `assert.public.*`; sensitive values are described by type and length only, never hashed or excerpted.
import strict from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const self = fileURLToPath(import.meta.url);
const sha = /^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA ?? "") ? process.env.GITHUB_SHA : "unknown";
const LIMIT = 600;
const FAILED = "check failed: ";
export const EVIDENCE_LINE = /^(?:CHECK|TEST|ERROR) /;

// Second line of defence for values a caller declared public but that turn out to hold a credential.
const CREDENTIALS = [
  [/([?#&](?:key|token|password|code|session|revoke|claim)=)[^"'&\s\\]+/gi, "$1<redacted>"],
  [/(\/secrex\/)[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g, "$1<redacted>"],
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "<redacted>"],
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "<redacted>"],
  [/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{16,}/g, "<redacted>"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<redacted>"],
];
const oneLine = text => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replaceAll("##[", "# #[");
const clip = text => text.length > LIMIT ? `${text.slice(0, LIMIT)}…(+${text.length - LIMIT} chars)` : text;

/** Shape of a value without its content. Booleans, null and undefined carry no payload and stay readable. */
export function describe(value) {
  if (value === null || value === undefined || typeof value === "boolean") return String(value);
  if (typeof value === "string") return `<string length=${value.length}>`;
  if (typeof value !== "object") return `<${typeof value}>`;
  if (ArrayBuffer.isView(value)) return `<bytes length=${value.byteLength}>`;
  if (value instanceof ArrayBuffer) return `<bytes length=${value.byteLength}>`;
  if (Array.isArray(value)) return `<array length=${value.length}>`;
  if (value instanceof RegExp) return "<regexp>";
  if (value instanceof Error) return `<${errorClass(value)}>`;
  if (value instanceof Map || value instanceof Set) return `<${value.constructor.name} size=${value.size}>`;
  return `<object keys=${Object.keys(value).length}>`;
}

/** Verbatim single-line rendering, only for values the caller declared public. */
export function show(value) {
  let text;
  if (value instanceof RegExp) text = String(value);
  else if (value instanceof Error || ArrayBuffer.isView(value) || typeof value === "function") text = describe(value);
  else {
    try { text = JSON.stringify(value) ?? String(value); } catch { text = describe(value); }
  }
  for (const [pattern, replacement] of CREDENTIALS) text = text.replace(pattern, replacement);
  return clip(oneLine(text));
}

/** For third-party process output: drops every long opaque token, keeps the words needed to diagnose. */
export function redactText(value) {
  let text = String(value ?? "");
  for (const [pattern, replacement] of CREDENTIALS) text = text.replace(pattern, replacement);
  return text.replace(/[A-Za-z0-9_+/=-]{20,}/g, token =>
    /^[a-z/_-]+$/.test(token) ? token : `<redacted length=${token.length}>`);
}

export function writeLine(line) {
  process.stderr.write(`${oneLine(line)}\n`);
}

/** The unified output function. `isPublic` must be stated by the caller; the default hides both values. */
export function record({ name, expected, actual, pass, isPublic = false, context }) {
  const render = isPublic ? show : describe;
  writeLine(`CHECK result=${pass ? "pass" : "fail"} name=${name} expected=${render(expected)} actual=${render(actual)}` +
    `${isPublic ? "" : " values=sensitive"}${context && isPublic ? ` context=${show(context)}` : ""} sha=${sha}`);
}

function errorClass(error) {
  const name = /^\w{1,60}$/.test(error?.name ?? "") ? error.name : "Error";
  return /^[A-Z][A-Z0-9_]{1,60}$/.test(error?.code ?? "") ? `${name} code=${error.code}` : name;
}

function frames(error) {
  const found = [];
  for (const [, file, line] of String(error?.stack ?? "").matchAll(/(?:file:\/\/)?(\/[^\s():]+):(\d+):\d+/g)) {
    if (file.startsWith(root) && file !== self && !file.includes("/node_modules/"))
      found.push(`${file.slice(root.length)}:${line}`);
  }
  return [...new Set(found)].slice(0, 5);
}

/** Describes any exception by class, code and repository frames. Foreign messages may quote page or
 *  request content, so they are withheld except for module-loading faults. */
export function describeError(error) {
  while (error?.code === "ERR_TEST_FAILURE" && error.cause && typeof error.cause === "object") error = error.cause;
  const message = String(error?.message ?? "");
  const loading = ["SyntaxError", "ReferenceError"].includes(error?.name) || /^ERR_(?:MODULE|UNSUPPORTED|IMPORT)/.test(error?.code ?? "");
  const shown = message.startsWith(FAILED) ? message : loading ? clip(redactText(message)) :
    `<message withheld length=${message.length}>`;
  return `ERROR ${errorClass(error)} ${shown} at=${frames(error).join(",") || "unknown"}`;
}

export function safeError(error) {
  const safe = new Error(describeError(error));
  safe.stack = safe.message;
  return safe;
}

/** One line per node:test event, or "" when there is nothing safe to print. */
export function formatEvent({ type, data }) {
  if (type === "test:stderr") {
    const line = data.message.replace(/\r?\n$/, "");
    if (EVIDENCE_LINE.test(line)) return line;
    // A test file that cannot load reports only here; these fault classes name code, not data.
    return /^(?:SyntaxError|ReferenceError|(?:Type)?Error \[ERR_(?:MODULE|UNSUPPORTED)\w*\]): /.test(line) ? `ERROR ${oneLine(redactText(line))}` : "";
  }
  if (type !== "test:pass" && type !== "test:fail") return "";
  const marked = value => value !== undefined && value !== false;
  const state = marked(data.skip) ? "skip" : marked(data.todo) ? "todo" : type.slice(5);
  const line = `TEST result=${state} name=${show(data.name)} duration_ms=${Math.round(data.details?.duration_ms ?? 0)} sha=${sha}`;
  return type === "test:fail" ? `${line}\n${oneLine(describeError(data.details?.error))}` : line;
}

const sources = new Map();
const sites = new Map();
const PUBLIC_LITERAL_OWNER = /\b(?:locator|getByRole|getAttribute|querySelector|querySelectorAll|request)\($/;

// Reads one call from source, returning its text and its first argument. String literals are masked,
// other than selectors, attribute names and routes, because a literal may be a fixture credential.
function readCall(source, start) {
  const open = source.indexOf("(", start);
  let i = open + 1, depth = 1, first = "", done = false;
  const add = text => { if (!done) first += text; };
  const skipQuoted = quote => {
    const from = i++;
    while (i < source.length && source[i] !== quote) {
      if (source[i] === "\\") i++;
      else if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
        let nested = 1;
        i += 2;
        while (i < source.length && nested) {
          if ("\"'`".includes(source[i])) { skipQuoted(source[i]); continue; }
          if (source[i] === "{") nested++;
          if (source[i] === "}") nested--;
          i++;
        }
        continue;
      }
      i++;
    }
    return source.slice(from, ++i);
  };
  while (open >= 0 && i < source.length && depth) {
    const char = source[i];
    if ("\"'`".includes(char)) {
      const visible = PUBLIC_LITERAL_OWNER.test(first.trimEnd());
      const literal = skipQuoted(char);
      add(visible ? literal : `${char}…${char}`);
    } else if (char === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
    } else if (char === "/" && /[(,=:[!&|?{};>]\s*$/.test(source.slice(Math.max(0, i - 40), i))) {
      i++;
      let inClass = false;
      while (i < source.length && (source[i] !== "/" || inClass)) {
        if (source[i] === "\\") i++;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        i++;
      }
      i++;
      add("/…/");
    } else {
      if ("([{".includes(char)) depth++;
      if (")]}".includes(char)) depth--;
      if (!depth || (depth === 1 && char === ",")) done = true;
      add(char);
      i++;
    }
  }
  const text = first.replace(/\s+/g, " ").trim();
  return { whole: source.slice(open, i), first: text.length > 160 ? `${text.slice(0, 160)}…` : text };
}

function callSite(below) {
  const holder = {}, previous = Error.stackTraceLimit;
  Error.stackTraceLimit = 1;
  Error.captureStackTrace(holder, below);
  Error.stackTraceLimit = previous;
  const position = holder.stack.match(/(?:file:\/\/)?(\/[^\s()]+):(\d+):(\d+)\)?\s*$/);
  if (!position) return { where: "unknown", first: "", whole: "" };
  const id = position[0];
  if (sites.has(id)) return sites.get(id);
  const [, file, line, column] = position;
  const where = `${file.startsWith(root) ? file.slice(root.length) : "external"}:${line}`;
  let site = { where, first: "", whole: "" };
  if (file.startsWith(root)) {
    if (!sources.has(file)) sources.set(file, readFileSync(file, "utf8"));
    const source = sources.get(file);
    let offset = 0;
    for (let row = 1; row < Number(line); row++) offset = source.indexOf("\n", offset) + 1;
    site = { where, ...readCall(source, offset + Number(column) - 1) };
  }
  sites.set(id, site);
  return site;
}

const PHRASE = {
  equal: "", deepEqual: "", strictEqual: "", deepStrictEqual: "",
  notEqual: "not ", notDeepEqual: "not ", match: "match ", doesNotMatch: "no match for ",
};

function wrap(method, isPublic) {
  const native = strict[method];
  const render = isPublic ? show : describe;
  function finish(site, args, error, caught) {
    // Print messages written at the call site. A bare variable such as result.stderr may carry data.
    const extra = method === "ok" && isPublic ? args[2] : undefined;
    const message = args[method === "ok" || method === "fail" ? (method === "ok" ? 1 : 0) : 2];
    const label = typeof message === "string" && message && !message.includes("::") &&
      (extra || site.whole.includes(JSON.stringify(message).slice(1, -1)) || (isPublic && /`\s*,?\s*\)$/.test(site.whole))) ? `${show(message)} ` : "";
    const name = `${site.where} ${label}${method}(${site.first})`;
    let expected, actual;
    if (method === "ok") [expected, actual] = extra ? [show(extra.expected), show(extra.actual)] : ["truthy", render(args[0])];
    else if (method === "throws" || method === "rejects") {
      expected = `${method} ${args[1] === undefined ? "any error" : render(args[1])}`;
      actual = caught ? describe(caught.error) : "no error";
    } else if (method === "fail") [expected, actual] = ["unreachable", "reached"];
    else [expected, actual] = [PHRASE[method] + render(args[1]), render(args[0])];
    writeLine(`CHECK result=${error ? "fail" : "pass"} name=${name} expected=${expected} actual=${actual}` +
      `${isPublic ? "" : " values=sensitive"}${extra?.context ? ` context=${show(extra.context)}` : ""} sha=${sha}`);
    if (!error) return;
    const raw = value => typeof value === "boolean" || (isPublic && typeof value === "number") ? value : render(value);
    throw new strict.AssertionError({
      message: `${FAILED}${name} expected=${expected} actual=${actual}`,
      actual: method === "ok" || method in PHRASE ? raw(args[0]) : actual,
      expected: method in PHRASE ? raw(args[1]) : expected,
      operator: method, stackStartFn: check,
    });
  }
  function check(...args) {
    const site = callSite(check);
    let caught;
    const input = [...args];
    if (method === "ok") input.length = Math.min(input.length, 2);
    if (method === "throws" && typeof args[0] === "function") {
      input[0] = () => { try { return args[0](); } catch (error) { caught = { error }; throw error; } };
    }
    if (method === "rejects") {
      const watch = promise => {
        if (typeof promise?.then === "function") promise.then(undefined, error => { caught = { error }; });
        return promise;
      };
      input[0] = typeof args[0] === "function" ? () => watch(args[0]()) : watch(args[0]);
      return native(...input).then(() => finish(site, args, null, caught), error => finish(site, args, error, caught));
    }
    let failure = null;
    try { native(...input); } catch (error) { failure = error ?? new Error("assertion failed"); }
    finish(site, args, failure, caught);
  }
  return check;
}

const METHODS = ["ok", "equal", "notEqual", "deepEqual", "notDeepEqual", "match", "doesNotMatch", "throws", "rejects", "fail"];
const build = isPublic => Object.fromEntries(METHODS.map(method => [method, wrap(method, isPublic)]));

const assert = { ...build(false), AssertionError: strict.AssertionError };
/** Callers use this only for fixed values and interface text that may appear in a public log. */
assert.public = Object.freeze(build(true));
export default Object.freeze(assert);
