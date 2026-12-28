// Panel text helpers (panel 0.6.1): cleaning, secret redaction and
// structured detail extraction for one progress line. Split out of
// panel-events.js so the mapper stays small; behaviour of the
// exported helpers is unchanged except that details now keep every
// file and their line breaks, and a cut is always marked.

export const MAX_TITLE = 220;
export const MAX_DETAIL = 4000;

/** One-line text: whitespace collapsed, cut marked with an ellipsis. */
export function clean(text, max = MAX_TITLE) {
  const s = String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? s.slice(0, max - 1) + "\u2026" : s;
}

/**
 * Multi-line detail: line breaks kept, runs of spaces collapsed.
 * A cut is never silent: it says how many characters were left out.
 */
export function cleanDetail(text, max = MAX_DETAIL) {
  const s = String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n\u2026 (${s.length - max} more characters cut)`;
}

/** Redact obvious secret values; labels like "token file" stay. */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(token|password|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi,
      "$1=[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]")
    .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, "$1[redacted]");
}

const RUNNING_RE = /\b(running|started|starting|working|in[ -]progress|searching|checking|reading|writing|editing|browsing|loading)\b/i;
const DONE_RE = /\b(completed|complete|done|finished|passed|succeeded|success)\b/i;
export const ERROR_RE = /\b(error|failed|failure|blocked|exception|denied)\b/i;

export function inferStatus(text, kind) {
  if (ERROR_RE.test(text)) return "error";
  if (DONE_RE.test(text) && !RUNNING_RE.test(text)) return "done";
  if (RUNNING_RE.test(text)) return "running";
  // Commentary/presentation lines describe work already observed.
  return kind === "subagent" ? "running" : "done";
}

/** Pull structured targets out of an enriched progress line. */
export function extractTargets(text) {
  const out = {};
  const analyzedAll = [...text.matchAll(/Analyzed\s+`([^`]+)`/g)];
  const command = text.match(/command:\s*`([^`]+)`/);
  const query = text.match(/query:\s*([^\u00b7\u2014\n]+)/);
  const tool = text.match(/tool:\s*([A-Za-z0-9_.-]+)/);
  const pathLabel = text.match(/path:\s*`([^`]+)`/)
    || text.match(/path:\s*(\S+)/);
  const task = text.match(/task:\s*([^\u00b7\u2014\n]+)/);
  const more = text.match(/\+(\d+) more files/);
  const mdLink = text.match(/\[(https?:\/\/[^\]]+)\]\((https?:\/\/[^)]+)\)/);
  const bareUrl = text.match(/https?:\/\/[^\s)\]]+/);
  const files = [];
  for (const m of analyzedAll) {
    const lineMatch = m[1].match(/^(.*?)#L(\d+)(?:-(\d+))?$/);
    const file = lineMatch
      ? { path: lineMatch[1], line: Number(lineMatch[2]),
          ...(lineMatch[3] ? { lineEnd: Number(lineMatch[3]) } : {}) }
      : { path: m[1] };
    if (!files.some((f) => f.path === file.path && f.line === file.line)) {
      files.push(file);
    }
  }
  if (files.length) {
    out.path = files[0].path;
    if (files[0].line) out.line = files[0].line;
  }
  if (command) out.command = clean(command[1], MAX_DETAIL);
  if (query) out.query = clean(query[1]);
  if (tool) out.tool = tool[1];
  if (!out.path && pathLabel) {
    out.path = clean(pathLabel[1]);
    files.push({ path: out.path });
  }
  if (task) out.task = clean(task[1]);
  if (files.length) out.files = files;
  if (more) out.moreFiles = Number(more[1]);
  const url = mdLink?.[2] ?? bareUrl?.[0];
  if (url) out.url = url;
  return out;
}

/** Labeled specifics shown under every row; only what was seen. */
export function rowSpecs(t) {
  const specs = {};
  for (const k of ["tool", "command", "query", "url", "task", "moreFiles"]) {
    if (t[k] !== undefined) specs[k] = t[k];
  }
  if (t.files?.length) specs.files = t.files;
  return Object.keys(specs).length ? specs : null;
}

export function inferType(text, kind, t) {
  if (kind === "subagent") return "subagent";
  if (ERROR_RE.test(text) && !t.path && !t.command) return "error";
  if (t.command || /\b(ran|running tests|npm |node |git )\b/i.test(text)) {
    return "run_command";
  }
  if (t.path) {
    return /\b(edit|edited|wrote|writing|created|updated|modified|patched)\b/i
      .test(text) ? "edit_file" : "view_file";
  }
  if (/\b(browser|browsing|opened|navigat)/i.test(text) && t.url) return "browser";
  if (t.query || /\b(search|searching|searched|google|yahoo)\b/i.test(text)) {
    return "search_web";
  }
  if (t.url) return "browser";
  return "generic";
}

export function buildTitle(text, type, t) {
  const extra = (t.files?.length ?? 0) - 1 + (t.moreFiles ?? 0);
  const others = extra > 0 ? ` (+${extra} more)` : "";
  if (type === "view_file" && t.path) {
    const range = t.files?.[0]?.lineEnd ? `-${t.files[0].lineEnd}` : "";
    return `Analyzed ${t.path}${t.line ? ` #L${t.line}${range}` : ""}${others}`;
  }
  if (type === "edit_file" && t.path) return `Edited ${t.path}${others}`;
  if (type === "run_command" && t.command) return clean(`Ran ${t.command}`);
  if (type === "search_web" && t.query) return `Searched ${t.query}`;
  if (type === "browser" && t.url) {
    try { return `Browsing ${new URL(t.url).hostname}`; } catch { /* keep text */ }
  }
  return clean(text.replace(/\s*[—·-]\s*(tool|command|query):.*$/i, ""));
}
