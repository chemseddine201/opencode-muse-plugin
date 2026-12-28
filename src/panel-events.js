// Panel row contract + Muse progress-event -> row mapping (panel 0.1.0).
//
// Design pattern studied from the installed Antigravity extension
// (2026-12-28): a sidebar webview rendering a trajectory of typed,
// statused steps grouped into stages. Only the pattern and vocabulary
// are adopted; all code here is ours.
//
// Contract (one JSON object per line on the panel bus):
//   { v:1, kind:"turn",  turnId, status, startedAt, endedAt? }
//   { v:1, kind:"stage", turnId, id, title, status, startedAt, endedAt? }
//   { v:1, kind:"row",   turnId, id, stageId, type, status, title,
//     target?: {kind:"file", path, line?} | {kind:"url", url},
//     detail?, startedAt, endedAt? }
// Types: view_file | edit_file | run_command | search_web | browser |
//        subagent | planner | error | generic
// Statuses: pending | running | done | error | canceled
// Updates reuse the same id; the panel updates rows in place.
// Details are carried only when the source event carries them.

const MAX_TITLE = 220;
const MAX_DETAIL = 4000;

function clean(text, max = MAX_TITLE) {
  return String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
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
const ERROR_RE = /\b(error|failed|failure|blocked|exception|denied)\b/i;

function inferStatus(text, kind) {
  if (ERROR_RE.test(text)) return "error";
  if (DONE_RE.test(text) && !RUNNING_RE.test(text)) return "done";
  if (RUNNING_RE.test(text)) return "running";
  // Commentary/presentation lines describe work already observed.
  return kind === "subagent" ? "running" : "done";
}

/** Pull structured targets out of an enriched progress line. */
export function extractTargets(text) {
  const out = {};
  const analyzed = text.match(/Analyzed\s+`([^`]+)`/);
  const command = text.match(/command:\s*`([^`]+)`/);
  const query = text.match(/query:\s*([^\u00b7\u2014\n]+)/);
  const tool = text.match(/tool:\s*([A-Za-z0-9_.-]+)/);
  const pathLabel = text.match(/path:\s*`([^`]+)`/)
    || text.match(/path:\s*(\S+)/);
  const task = text.match(/task:\s*([^\u00b7\u2014\n]+)/);
  const mdLink = text.match(/\[(https?:\/\/[^\]]+)\]\((https?:\/\/[^)]+)\)/);
  const bareUrl = text.match(/https?:\/\/[^\s)]+/);
  if (analyzed) {
    const lineMatch = analyzed[1].match(/^(.*?)#L(\d+)$/);
    out.path = lineMatch ? lineMatch[1] : analyzed[1];
    if (lineMatch) out.line = Number(lineMatch[2]);
  }
  if (command) out.command = clean(command[1]);
  if (query) out.query = clean(query[1]);
  if (tool) out.tool = tool[1];
  if (!out.path && pathLabel) out.path = clean(pathLabel[1]);
  if (task) out.task = clean(task[1]);
  const url = mdLink?.[2] ?? bareUrl?.[0];
  if (url) out.url = url;
  return out;
}

function inferType(text, kind, t) {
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

function buildTitle(text, type, t) {
  if (type === "view_file" && t.path) {
    return `Analyzed ${t.path}${t.line ? ` #L${t.line}` : ""}`;
  }
  if (type === "edit_file" && t.path) return `Edited ${t.path}`;
  if (type === "run_command" && t.command) return `Ran ${t.command}`;
  if (type === "search_web" && t.query) return `Searched ${t.query}`;
  if (type === "browser" && t.url) {
    try { return `Browsing ${new URL(t.url).hostname}`; } catch { /* keep text */ }
  }
  return clean(text.replace(/\s*[—·-]\s*(tool|command|query):.*$/i, ""));
}

/**
 * Stateful per-turn mapper: progress events in, panel events out.
 * Commentary opens a stage (previous stage closes done). A new row
 * closes the previous running row. Same subagent label / same title
 * in a stage updates the existing row instead of duplicating it.
 */
export function createPanelMapper({ turnId, now = () => Date.now() } = {}) {
  let stageSeq = 0;
  let rowSeq = 0;
  let stage = null;
  let runningRow = null;
  const byKey = new Map();

  const closeRow = (out, status = "done") => {
    if (!runningRow) return;
    out.push({ ...runningRow, status, endedAt: now() });
    runningRow = null;
  };
  const closeStage = (out, status = "done") => {
    closeRow(out, status === "error" ? "error" : "done");
    if (!stage) return;
    out.push({ ...stage, status, endedAt: now() });
    stage = null;
  };
  const openStage = (out, title) => {
    closeStage(out);
    stageSeq++;
    const full = clean(title, MAX_DETAIL);
    stage = { v: 1, kind: "stage", turnId, id: `stage-${stageSeq}`,
      title: clean(title) || "Working", status: "running",
      // The step carries its own message/detail under its title.
      ...(full && full !== clean(title) ? { detail: full } : {}),
      startedAt: now() };
    out.push({ ...stage });
    return stage;
  };

  return {
    turnStart(title = "Muse is working") {
      const out = [{ v: 1, kind: "turn", turnId, status: "running",
        startedAt: now() }];
      openStage(out, title);
      return out;
    },
    push(ev) {
      const out = [];
      try {
        const text = clean(redactSecrets(
          typeof ev === "string" ? ev : ev?.text), MAX_DETAIL);
        if (!text) return out;
        const kind = typeof ev === "object" ? ev?.kind : "";
        const agent = typeof ev === "object" && ev?.agent
          ? String(ev.agent) : "main";
        if (kind === "commentary" && agent === "main") {
          if (stage && stage.title.toLowerCase() === text.toLowerCase()) {
            return out;
          }
          openStage(out, text);
          return out;
        }
        if (!stage) openStage(out, "Working");
        // Each agent's in-progress nests under that agent: a
        // subagent parent row (identity + task) is created on
        // first sight, its action rows carry parentId. The main
        // agent's rows stay directly under the current step.
        let parentId = null;
        if (agent !== "main" && kind !== "subagent") {
          const pkey = `sub:${agent.toLowerCase()}`;
          let parent = byKey.get(pkey);
          if (!parent) {
            rowSeq++;
            parent = { v: 1, kind: "row", turnId,
              id: `row-${rowSeq}`, stageId: stage.id,
              type: "subagent", status: "running", agent,
              title: "Subagent: " + agent,
              detail: "Subagent " + agent + " is working",
              startedAt: now() };
            byKey.set(pkey, parent);
            out.push({ ...parent });
          }
          parentId = parent.id;
        }
        const t = extractTargets(text);
        const type = inferType(text, kind, t);
        let title = buildTitle(text, type, t);
        if (kind === "subagent") {
          // Identity + task, never a bare "started": who it is,
          // what it works on, under the current step (stageId).
          const label = clean(text.split(":")[0]) || "subagent";
          title = "Subagent: " + label
            + (t.task ? " \u2014 " + t.task : "");
        }
        const status = inferStatus(text, kind);
        const key = kind === "subagent"
          ? `sub:${(agent !== "main" ? agent
              : text.split(":")[0]).toLowerCase()}`
          : `${stage.id}:${agent}:${title.toLowerCase()}`;
        const existing = byKey.get(key);
        if (existing) {
          // A later history-enriched version of the same action
          // upgrades the row: richer detail and target win, the
          // generic watch-only version never downgrades it.
          const richer = text.length > (existing.detail?.length ?? 0);
          const updated = { ...existing, title, status,
            type: existing.type === "generic" ? type : existing.type,
            ...(t.path ? { target: { kind: "file", path: t.path,
              ...(t.line ? { line: t.line } : {}) } }
              : t.url ? { target: { kind: "url", url: t.url } } : {}),
            detail: richer && text !== title ? text : existing.detail,
            endedAt: status === "running" ? undefined : now() };
          byKey.set(key, updated);
          if (status === "running") runningRow = updated;
          else if (runningRow?.id === updated.id) runningRow = null;
          out.push({ ...updated });
          return out;
        }
        closeRow(out);
        rowSeq++;
        const row = { v: 1, kind: "row", turnId, id: `row-${rowSeq}`,
          stageId: stage.id, type, status, title, agent,
          ...(parentId ? { parentId } : {}),
          startedAt: now(),
          ...(status === "running" ? {} : { endedAt: now() }),
          ...(t.path ? { target: { kind: "file", path: t.path,
            ...(t.line ? { line: t.line } : {}) } }
            : t.url ? { target: { kind: "url", url: t.url } } : {}),
          // Every action row carries its full message/detail
          // under it; subagent rows always do.
          detail: text !== title || kind === "subagent"
            ? text : title };
        byKey.set(key, row);
        if (status === "running") runningRow = row;
        out.push({ ...row });
      } catch { /* mapping never breaks a turn */ }
      return out;
    },
    finish(finalText = "") {
      const out = [];
      closeStage(out);
      const text = clean(redactSecrets(finalText), MAX_DETAIL);
      if (text) {
        rowSeq++;
        out.push({ v: 1, kind: "row", turnId, id: `row-${rowSeq}`,
          stageId: `stage-${stageSeq || 1}`, type: "planner",
          status: "done", title: "Final report", detail: text,
          startedAt: now(), endedAt: now() });
      }
      out.push({ v: 1, kind: "turn", turnId, status: "done",
        endedAt: now() });
      return out;
    },
    fail(message = "") {
      const out = [];
      closeStage(out, "error");
      const text = clean(redactSecrets(message), MAX_DETAIL);
      if (text) {
        rowSeq++;
        out.push({ v: 1, kind: "row", turnId, id: `row-${rowSeq}`,
          stageId: `stage-${stageSeq || 1}`, type: "error",
          status: "error", title: "Turn failed", detail: text,
          startedAt: now(), endedAt: now() });
      }
      out.push({ v: 1, kind: "turn", turnId, status: "error",
        endedAt: now() });
      return out;
    },
  };
}
