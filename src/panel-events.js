// Panel row contract + Muse progress-event -> row mapping (panel 0.6.1).
//
// Design pattern studied from the installed Antigravity extension
// (2026-12-28): a sidebar webview rendering a trajectory of typed,
// statused steps grouped into stages. Only the pattern and vocabulary
// are adopted; all code here is ours.
//
// Contract (one JSON object per line on the panel bus):
//   { v:1, kind:"turn",  turnId, groupId, status, prompt?, startedAt, endedAt? }
// groupId = the whole editor chat: one main task in the panel;
// every turn of that chat (first message, tool continuations,
// later continues) is a sub-message under it.
//   { v:1, kind:"stage", turnId, id, title, status, order,
//     startedAt, endedAt? }   (one "Worked for Xs" work segment)
//   { v:1, kind:"row",   turnId, id, stageId, type, status, title,
//     order, entry? ("comment" | "final" timeline entries),
//     agent, parentId?, task?, parentAgent?,
//     target?: {kind:"file", path, line?} | {kind:"url", url},
//     specs?: {tool?, files?:[{path,line?}], moreFiles?, command?,
//              query?, url?, task?},
//     detail?, startedAt, endedAt? }
// Types: view_file | edit_file | run_command | search_web | browser |
//        subagent | planner | error | generic
// Statuses: pending | running | done | error | canceled
// Hierarchy: every subagent has one "subagent" row (who + task);
// its own actions carry parentId = that row; a subagent spawned by
// another subagent carries parentId = its parent's row. The main
// agent's actions sit directly under the current step (stage).
// Updates reuse the same id; the panel updates rows in place.
// Details are carried only when the source event carries them.

import {
  MAX_DETAIL, buildTitle, clean, cleanDetail, extractTargets,
  inferStatus, inferType, redactSecrets, rowSpecs,
} from "./panel-targets.js";

export { extractTargets, redactSecrets } from "./panel-targets.js";

function targetOf(t) {
  if (t.path) {
    return { kind: "file", path: t.path, ...(t.line ? { line: t.line } : {}) };
  }
  return t.url ? { kind: "url", url: t.url } : undefined;
}

/** Same action seen again (watch line, then richer history line)? */
function sameAction(row, oneLine) {
  if (row.status === "running") return true;
  const prev = row.message ?? "";
  return prev === oneLine || oneLine.includes(prev) || prev.includes(oneLine);
}

/**
 * Stateful per-turn mapper: progress events in, panel events out.
 * Timeline model (Antigravity-style): the user prompt, then work
 * segments ("Worked for Xs") holding the actions, main-agent
 * commentary as its own timeline entry between segments, every
 * subagent as a "Started <name>" entry with its own collapse, and
 * the final report last. `order` is creation order, so a snapshot
 * (stages and rows sent separately) rebuilds the same timeline.
 * Each agent keeps its own running action: a new action of
 * an agent closes only that agent's previous running action, never
 * another agent's. A later, richer version of the same action
 * updates its row; a repeated but different action gets a new row.
 */
export function createPanelMapper({ turnId, now = () => Date.now() } = {}) {
  let stageSeq = 0;
  let rowSeq = 0;
  let orderSeq = 0;
  let turnStartedAt = null;
  let turnPrompt = "";
  let stage = null;
  const running = new Map(); // agent key -> running action row
  const agentRows = new Map(); // agent key -> subagent row
  const byKey = new Map();
  const nextId = () => `row-${++rowSeq}`;
  const agentKey = (name) => String(name).toLowerCase();

  // "message" is the mapper's own matching key, not panel data.
  const emit = (out, row) => {
    const { message: _m, ...rest } = row;
    out.push(rest);
    return row;
  };
  const store = (key, row) => {
    byKey.set(key, row);
    if (row.type === "subagent" && row.agent && row.agent !== "main") {
      agentRows.set(agentKey(row.agent), row);
    }
    return row;
  };

  const closeRunning = (out, key, status = "done") => {
    const row = running.get(key);
    if (!row) return;
    running.delete(key);
    const closed = { ...row, status, endedAt: now() };
    for (const [k, r] of byKey) if (r.id === row.id) byKey.set(k, closed);
    emit(out, closed);
  };
  const closeStage = (out, status = "done") => {
    closeRunning(out, "main", status === "error" ? "error" : "done");
    if (!stage) return;
    out.push({ ...stage, status, endedAt: now() });
    stage = null;
  };
  const openStage = (out) => {
    closeStage(out);
    stageSeq++;
    stage = { v: 1, kind: "stage", turnId, id: `stage-${stageSeq}`,
      title: "Working", status: "running", order: ++orderSeq,
      startedAt: now() };
    out.push({ ...stage });
    return stage;
  };
  const ensureStage = (out) => stage ?? openStage(out);

  /** The one row standing for a subagent, created on first sight.
   * Depth is unlimited: an orchestrator's subagent's subagent
   * chains as deep as the source reports. A parent learned late
   * (child seen first) links the existing row in place; cycles
   * in bad data never link. */
  const ensureAgentRow = (out, name, parentName, seen = new Set()) => {
    const key = agentKey(name);
    const existing = agentRows.get(key);
    let parentId = existing?.parentId;
    let parentAgent = existing?.parentAgent;
    if (!parentId && parentName && agentKey(parentName) !== "main"
        && agentKey(parentName) !== key
        && !seen.has(agentKey(parentName))) {
      const parentRow = ensureAgentRow(out, parentName, null,
        new Set([...seen, key]));
      // Refuse a link that would close a cycle A -> B -> A.
      const byRowId = new Map([...agentRows.values()]
        .map((r) => [r.id, r]));
      let cursor = parentRow;
      let cyclic = false;
      const walked = new Set();
      while (cursor && !walked.has(cursor.id)) {
        if (existing && cursor.id === existing.id) { cyclic = true; break; }
        walked.add(cursor.id);
        cursor = cursor.parentId ? byRowId.get(cursor.parentId) : null;
      }
      if (parentRow && !cyclic) {
        parentId = parentRow.id;
        parentAgent = parentName;
      }
    }
    if (existing) {
      if (parentId && !existing.parentId) {
        const linked = { ...existing, parentId, parentAgent };
        store(`sub:${key}`, linked);
        return emit(out, linked);
      }
      return existing;
    }
    const row = { v: 1, kind: "row", turnId, id: nextId(),
      stageId: stage?.id ?? null, type: "subagent", status: "running",
      order: ++orderSeq,
      agent: name, ...(parentId ? { parentId, parentAgent } : {}),
      title: `Subagent: ${name}`,
      detail: `Subagent ${name} is working; its task has not been reported yet.`,
      startedAt: now() };
    store(`sub:${key}`, row);
    return emit(out, row);
  };

  /** Lifecycle/status line for one subagent: updates its own row. */
  const subagentUpdate = (out, ev, text, oneLine) => {
    const named = typeof ev?.agent === "string" && ev.agent
      && ev.agent !== "main" ? ev.agent : "";
    const label = named || (oneLine.includes(":")
      ? clean(oneLine.split(":")[0]) : "");
    const t = extractTargets(oneLine);
    const status = inferStatus(oneLine, "subagent");
    if (!label) {
      // Count-only line ("2 subagents running"): one row, in place.
      ensureStage(out);
      const prior = byKey.get("subagent-count");
      const row = { ...(prior ?? { v: 1, kind: "row", turnId,
        id: nextId(), stageId: stage.id, type: "subagent",
        agent: "main", order: ++orderSeq, startedAt: now() }),
      status, title: oneLine, detail: text,
      endedAt: status === "running" ? undefined : now() };
      store("subagent-count", row);
      return emit(out, row);
    }
    // Always ensure: a placeholder row created for a child seen
    // first learns its own parent here and links in place.
    // Parents created on the way are emitted; the row itself
    // goes out once, already updated, below.
    const scratch = [];
    let base = ensureAgentRow(scratch, label, ev?.parentAgent);
    for (const r of scratch) if (r.id !== base.id) out.push(r);
    const task = t.task ?? base.task;
    const updated = { ...base, status, agent: base.agent ?? label,
      ...(task ? { task } : {}),
      title: `Subagent: ${label}${task ? ` \u2014 ${task}` : ""}`,
      detail: text.length >= (base.detail?.length ?? 0)
        || /its task has not been reported/.test(base.detail ?? "")
        ? text : base.detail,
      ...(rowSpecs(t) ? { specs: { ...(base.specs ?? {}), ...rowSpecs(t) } } : {}),
      endedAt: status === "running" ? undefined : now() };
    store(`sub:${agentKey(label)}`, updated);
    emit(out, updated);
    if (status !== "running") closeRunning(out, agentKey(label), status);
    return updated;
  };

  /** One action (or a subagent's own message) as a row. */
  const actionRow = (out, ev, kind, text, oneLine, agent) => {
    const akey = agent === "main" ? "main" : agentKey(agent);
    if (agent === "main") ensureStage(out);
    const parent = agent === "main" ? null
      : ensureAgentRow(out, agent, ev?.parentAgent);
    const t = extractTargets(oneLine);
    const type = kind === "commentary" ? "planner"
      : inferType(oneLine, kind, t);
    const title = kind === "commentary" ? clean(oneLine)
      : buildTitle(oneLine, type, t);
    const status = kind === "commentary" ? "done"
      : inferStatus(oneLine, kind);
    const baseKey = agent === "main"
      ? `${stage.id}:main:${title.toLowerCase()}`
      : `${akey}:${title.toLowerCase()}`;
    let key = baseKey;
    let existing = byKey.get(key);
    for (let n = 2; existing && !sameAction(existing, oneLine); n++) {
      key = `${baseKey}#${n}`;
      existing = byKey.get(key);
    }
    const target = targetOf(t);
    const specs = rowSpecs(t);
    if (existing) {
      // A later history-enriched version of the same action
      // upgrades the row: richer detail and target win, the
      // generic watch-only version never downgrades it.
      const richer = text.length > (existing.detail?.length ?? 0);
      const updated = { ...existing, title: richer ? title : existing.title,
        status,
        type: existing.type === "generic" ? type : existing.type,
        ...(target ? { target } : {}),
        ...(specs ? { specs: { ...(existing.specs ?? {}), ...specs } } : {}),
        message: richer ? oneLine : existing.message,
        detail: richer ? text : existing.detail,
        endedAt: status === "running" ? undefined : now() };
      byKey.set(key, updated);
      if (status === "running") running.set(akey, updated);
      else if (running.get(akey)?.id === updated.id) running.delete(akey);
      return emit(out, updated);
    }
    closeRunning(out, akey);
    const row = { v: 1, kind: "row", turnId, id: nextId(),
      stageId: parent?.stageId ?? stage?.id ?? null, type, status,
      title, agent, order: ++orderSeq,
      ...(parent ? { parentId: parent.id } : {}),
      startedAt: now(),
      ...(status === "running" ? {} : { endedAt: now() }),
      ...(target ? { target } : {}),
      ...(specs ? { specs } : {}),
      message: oneLine,
      // Every row carries its full message under it.
      detail: text };
    byKey.set(key, row);
    if (status === "running") running.set(akey, row);
    return emit(out, row);
  };

  const closeAll = (out, status) => {
    for (const key of [...running.keys()]) closeRunning(out, key, status);
    for (const row of agentRows.values()) {
      if (row.status !== "running") continue;
      const closed = { ...row, status, endedAt: now() };
      store(`sub:${agentKey(row.agent)}`, closed);
      emit(out, closed);
    }
  };
  const lastRow = (out, type, status, title, text) => {
    out.push({ v: 1, kind: "row", turnId, id: nextId(),
      stageId: null, type, agent: "main", entry: "final",
      order: ++orderSeq,
      status, title, detail: text, startedAt: now(), endedAt: now() });
  };

  return {
    turnStart(prompt = "") {
      turnPrompt = cleanDetail(redactSecrets(prompt));
      turnStartedAt = now();
      return [{ v: 1, kind: "turn", turnId, status: "running",
        ...(turnPrompt ? { prompt: turnPrompt } : {}),
        startedAt: turnStartedAt }];
    },
    push(ev) {
      const out = [];
      try {
        const raw = redactSecrets(typeof ev === "string" ? ev : ev?.text);
        const text = cleanDetail(raw);
        const oneLine = clean(raw, MAX_DETAIL);
        if (!oneLine) return out;
        const kind = typeof ev === "object" ? ev?.kind : "";
        const agent = typeof ev === "object" && ev?.agent
          ? String(ev.agent) : "main";
        if (kind === "commentary" && agent === "main") {
          // Generic heartbeat lines are not timeline entries.
          if (/^(muse is working|working|muse is thinking)[.!]?$/i
              .test(clean(raw))) return out;
          if (byKey.get("last-comment")?.message === oneLine) return out;
          // Commentary closes the current work segment and stands
          // as its own entry, like Antigravity's comments between
          // "Worked for Xs" collapses.
          closeStage(out);
          const row = { v: 1, kind: "row", turnId, id: nextId(),
            stageId: null, type: "planner", agent: "main",
            entry: "comment", order: ++orderSeq, status: "done",
            title: clean(oneLine), detail: text, message: oneLine,
            startedAt: now(), endedAt: now() };
          byKey.set("last-comment", row);
          emit(out, row);
          return out;
        }
        if (kind === "subagent") subagentUpdate(out, ev, text, oneLine);
        else actionRow(out, ev, kind, text, oneLine, agent);
      } catch { /* mapping never breaks a turn */ }
      return out;
    },
    finish(finalText = "") {
      const out = [];
      closeAll(out, "done");
      closeStage(out);
      const text = cleanDetail(redactSecrets(finalText));
      if (text) lastRow(out, "planner", "done", "Final report", text);
      out.push({ v: 1, kind: "turn", turnId, status: "done",
        ...(turnPrompt ? { prompt: turnPrompt } : {}),
        startedAt: turnStartedAt, endedAt: now() });
      return out;
    },
    /** A reply that arrived after the turn closed (late window). */
    late(text = "") {
      const out = [];
      const body = cleanDetail(redactSecrets(text));
      if (body) lastRow(out, "planner", "done", "Later report from Muse", body);
      return out;
    },
    cancel(message = "") {
      const out = [];
      closeAll(out, "canceled");
      closeStage(out, "canceled");
      const text = cleanDetail(redactSecrets(message));
      if (text) lastRow(out, "error", "canceled", "Canceled", text);
      out.push({ v: 1, kind: "turn", turnId, status: "canceled",
        ...(turnPrompt ? { prompt: turnPrompt } : {}),
        startedAt: turnStartedAt, endedAt: now() });
      return out;
    },
    fail(message = "") {
      const out = [];
      closeAll(out, "error");
      closeStage(out, "error");
      const text = cleanDetail(redactSecrets(message));
      if (text) lastRow(out, "error", "error", "Turn failed", text);
      out.push({ v: 1, kind: "turn", turnId, status: "error",
        ...(turnPrompt ? { prompt: turnPrompt } : {}),
        startedAt: turnStartedAt, endedAt: now() });
      return out;
    },
  };
}
