// Event-driven real progress (0.9.2) — no polling loops.
//
// Owner design rule (2026-12-27): progress reacts to agent/subagent
// EVENTS; no open loops, no check-every-second polling, no added load.
// One shared mechanism feeds OpenCode (reasoning deltas) and
// Antigravity (visible text via proxy reasoning_content): both consume
// onProgress from sendToMuse, so the event source lives there once.
//
// Sources, both event-driven:
//   1. `muse-cli watch --thread <id>` — one long-lived subscription
//      process per turn (chat.subscribe). Rows arrive as NDJSON lines
//      the moment the gateway emits them; we parse on data events.
//      Verified in muse-cli source: watch subscribes with the thread's
//      session_id + capabilities ["chat_cancel","delta_stream"] and
//      prints {event, seq, display_text?, content?, text?,
//      activity_text?, status?} per row, flushed per event.
//      Whether side-chat rows actually flow on the current gateway is
//      unverified (PROTOCOL.md says threaded replies never arrive
//      live) — if none arrive, heartbeat remains the honest fallback.
//   2. `subagents.status` raw route — checked ONLY when triggered by
//      an event: once when the watch starts, then on watch rows
//      (throttled, in-flight guarded). Never on a timer. Its response
//      shape is unverified (doctor --subagents-shape probe exists);
//      parsing below is defensive: unknown shapes yield no lines,
//      never invented ones.
//
// Nothing here invents progress: no event, no line.

import { elapsedLabel, enrichProgressText, eventParentAgent,
  redactSecrets } from "./progress.js";

const MAX_TEXT = 500;

function clean(text) {
  const s = redactSecrets(String(text ?? ""))
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .trim();
  // A cut is marked, never silent (panel 0.6.1 rule).
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT - 1) + "\u2026" : s;
}

/** Incremental NDJSON line splitter for a child process stdout. */
export function createLineSplitter(onLine) {
  let buffer = "";
  return {
    push(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) { try { onLine(line); } catch { /* never break a turn */ } }
      }
    },
    flush() {
      const line = buffer.trim();
      buffer = "";
      if (line) { try { onLine(line); } catch { /* never break a turn */ } }
    },
  };
}

// Watch events that are the reply itself (partial or final) must never
// be re-emitted as progress — that would duplicate the answer.
const REPLY_EVENTS = new Set([
  "delta.text_append", "delta.message_done", "message.assistant",
  "message.user", "chat.stream", "sessions.updated",
]);

/**
 * One watch NDJSON row -> progress event {seq,kind,text,layer} or null.
 * Emits only rows carrying human activity/presentation text; dedupes
 * via `seen` (mutated). Never throws.
 */
export function watchRowToProgress(line, seen = new Set()) {
  try {
    const row = typeof line === "string" ? JSON.parse(line) : line;
    if (!row || typeof row !== "object") return null;
    const event = typeof row.event === "string" ? row.event : "";
    if (!event || REPLY_EVENTS.has(event)) return null;
    // Watch rows are text-only in practice, but harvest any
    // structured detail a row does carry instead of dropping it.
    const text = enrichProgressText(
      row.activity_text ?? row.display_text ?? row.text, row);
    if (!text) return null;
    const key = `${event}:${row.seq ?? ""}:${text}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const agent = row.agent_name ?? row.subagent_name
      ?? row.worker_name ?? row.agent_id ?? row.subagent_id
      ?? "main";
    const parentAgent = eventParentAgent(row);
    return { seq: row.seq ?? 0, kind: "watch", text, layer: 1,
      agent: String(agent), ...(parentAgent ? { parentAgent } : {}) };
  } catch {
    return null;
  }
}

function agentArray(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return null;
  // Proven shape (Phase 0 probe, 2026-12-28): subagents.list ->
  // {ok, result:{active_count, recent_count, active:[...], recent:[...]}}
  // rows carry agent_id/parent_agent_id/status/prompt. status with
  // agent_id -> {ok, result:{row:{...}}}.
  const r = json.result && typeof json.result === "object" ? json.result : json;
  if (r.row && typeof r.row === "object") return [r.row];
  const rows = [...(Array.isArray(r.active) ? r.active : []),
    ...(Array.isArray(r.recent) ? r.recent : [])];
  if (rows.length || Array.isArray(r.active)) {
    const seen = new Set();
    return rows.filter((a) => {
      const id = a?.agent_id ?? a?.id;
      if (!id || seen.has(id)) return Boolean(id) ? false : true;
      seen.add(id); return true;
    });
  }
  for (const key of ["agents", "subagents", "items", "results", "workers"]) {
    if (Array.isArray(json[key])) return json[key];
  }
  return null;
}

function firstString(obj, keys) {
  for (const k of keys) {
    if (typeof obj?.[k] === "string" && obj[k].trim()) return clean(obj[k]);
  }
  return "";
}

/**
 * Agents belonging to one side chat: descendants of its root agent
 * (parent_agent_id chain, transitive). subagents.list is global --
 * measured 2026-12-28 it lists every chat's agents, so unscoped it
 * both pollutes the panel and keeps a finished turn open while
 * unrelated work runs. No root id -> null (caller must not guess).
 */
export function scopedAgents(agents, rootAgentId) {
  if (!Array.isArray(agents) || !rootAgentId) return null;
  const mine = new Set([rootAgentId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const a of agents) {
      const id = a?.agent_id ?? a?.id;
      const parent = a?.parent_agent_id ?? a?.parentAgentId;
      if (id && parent && mine.has(parent) && !mine.has(id)) {
        mine.add(id); grew = true;
      }
    }
  }
  return agents.filter((a) => mine.has(a?.agent_id ?? a?.id)
    && (a?.agent_id ?? a?.id) !== rootAgentId);
}

/**
 * Defensive subagents.status/list -> progress lines for CHANGES only.
 * `state` is a Map id->status kept by the caller across checks; a line
 * is emitted when an agent appears or its status changes. Unknown
 * shapes return []. Never throws, never invents names/statuses.
 */
export function subagentStatusLines(json, state = new Map(), rootAgentId = null) {
  const out = [];
  try {
    const all = agentArray(json);
    // Scoped to this side chat when its root is known; a global
    // count-only shape is never emitted for a scoped turn.
    const agents = rootAgentId ? scopedAgents(all, rootAgentId) : all;
    if (rootAgentId && !agents) return out;
    if (agents) {
      // A parent named by id resolves to that agent's own label,
      // so nesting matches the rows the panel keys by label.
      const labelById = new Map();
      agents.forEach((agent) => {
        const id = firstString(agent, ["id", "agent_id", "session_id"]);
        const name = firstString(agent, ["name", "label", "title", "task"])
          || clean(String(agent.prompt ?? "").split("\n")[0]).slice(0, 80);
        if (id && name) labelById.set(id, name);
      });
      agents.forEach((agent, i) => {
        if (!agent || typeof agent !== "object") return;
        const id = firstString(agent, ["id", "agent_id", "session_id"]) || `#${i}`;
        const name = firstString(agent, ["name", "label", "title", "task"])
          || clean(String(agent.prompt ?? "").split("\n")[0]).slice(0, 80);
        const status = firstString(agent, ["status", "state", "phase"]);
        if (!name && !status) return;
        const label = name || "subagent";
        // Re-emit when the agent's own in-progress changes, not
        // only its status: activity, task, tool, query, path.
        const sig = [status,
          firstString(agent, ["activity_text", "current_activity",
            "activity", "progress_text", "message", "detail"]),
          ["task","title","tool","tool_name","query","path","url"]
            .map((k) => firstString(agent, [k])).join("~"),
        ].join("|");
        if (state.get(id) === sig) return;
        state.set(id, sig);
        const parentRef = eventParentAgent(agent);
        const parentAgent = labelById.get(parentRef) ?? parentRef;
        out.push({ seq: 0, kind: "subagent", layer: 1, agent: label,
          ...(parentAgent ? { parentAgent } : {}),
          text: enrichProgressText(
            status ? `${label}: ${status}` : `${label} started`,
            agent) });
      });
      return out;
    }
    // Count-only shape, e.g. {running: 2}: report changes in the count.
    const running = json?.running ?? json?.running_count
      ?? json?.result?.active_count ?? json?.active_count;
    if (Number.isInteger(running) && state.get("__running") !== running) {
      const firstObservation = !state.has("__running");
      state.set("__running", running);
      // A first observation of zero is not progress (nothing ran yet
      // in this turn); only transitions to zero after running count.
      if (firstObservation && running === 0) return out;
      out.push({ seq: 0, kind: "subagent", layer: 1,
        text: running === 0 ? "Subagents completed"
          : running === 1 ? "1 subagent running"
          : `${running} subagents running` });
    }
  } catch { /* malformed shape: no lines, heartbeat stays truth */ }
  return out;
}

/**
 * Shared progress renderer for Antigravity (visible text) and
 * OpenCode/the editor (reasoning deltas). Owner-verified 2026-12-28:
 * plain "[29s] text\n" lines render as ONE wall of text in
 * Antigravity because markdown collapses single newlines, identical
 * lines repeat ("Running audit tests" x3), and "Still working…"
 * every 30s spams the turn. So: each line is a markdown list item
 * (renders on its own line), identical text is emitted once per
 * turn, and still-working appears only after 60s of silence, then
 * backs off (120s, 240s cap). Driven by existing events/heartbeat
 * ticks only — no new timers or polling.
 */
export function createProgressRenderer({ startedAt = Date.now(),
  stillWorkingAfterMs = 60_000 } = {}) {
  const seen = new Set();
  let lastLineAt = startedAt;
  let stillCount = 0;
  let emitted = 0;
  const line = (text, now, box = "x") => {
    lastLineAt = now;
    emitted++;
    return `- [${box}] [${elapsedLabel(startedAt, now)}] ${text}\n`;
  };
  return {
    /**
     * Progress event -> Antigravity-style checklist line, or null.
     * Closest protocol-compatible shape to the native UI (owner
     * screenshot 2026-12-28): commentary = bold stage title with
     * elapsed; actions = checklist items, [ ] while running,
     * [x] when done. Native collapsible rows / clickable file
     * chips are runtime UI, not markdown — not faked here.
     */
    render(ev, now = Date.now()) {
      const text = clean(typeof ev === "string" ? ev : ev?.text);
      if (!text || seen.has(text.toLowerCase())) return null;
      seen.add(text.toLowerCase());
      stillCount = 0; // real progress resets the still-working backoff
      const kind = typeof ev === "object" ? ev?.kind : "";
      if (kind === "commentary") {
        lastLineAt = now;
        emitted++;
        return `\n**[${elapsedLabel(startedAt, now)}] ${text}**\n`;
      }
      const running = /\b(running|started|working|in.progress)\b/i.test(text)
        && !/\b(completed|done|finished)\b/i.test(text);
      return line(text, now, running ? " " : "x");
    },
    /** Silence tick -> throttled still-working line, or null. */
    stillWorking(now = Date.now()) {
      const interval = Math.min(
        stillWorkingAfterMs * 2 ** stillCount, 240_000);
      if (now - lastLineAt < interval) return null;
      stillCount++;
      return line("Still working…", now, " ");
    },
    /** Blank line separating the progress list from the final answer. */
    separator() { return emitted ? "\n" : ""; },
    get emittedCount() { return emitted; },
  };
}

/**
 * Meaningful watch rows justify ONE history read for rich detail
 * (tool/path/query live only in history --raw): subagent/worker
 * lifecycle, presentations, commentary, and new assistant messages.
 * Token-stream rows are not meaningful — they only extend quiet.
 */
/**
 * Rows worth ONE throttled history read for full detail: any
 * activity/presentation/action row that is not token streaming.
 * Separate from isMeaningfulWatchRow (lifecycle evidence for turn
 * collection): detail reads must not force status checks or mark
 * background evidence, they only enrich what the sidebar shows.
 */
export function isHistoryWorthyWatchRow(line) {
  try {
    const row = typeof line === "string" ? JSON.parse(line) : line;
    const event = String(row?.event ?? "").toLowerCase();
    if (!event || event.startsWith("delta.text")
        || event === "chat.stream" || event === "message.user"
        || event === "sessions.updated") return false;
    if (/presentation|commentary|tool|action|activity|subagent|worker/
      .test(event)) return true;
    return Boolean(clean(
      row.activity_text ?? row.display_text ?? row.text));
  } catch {
    return false;
  }
}

export function isMeaningfulWatchRow(line) {
  try {
    const row = typeof line === "string" ? JSON.parse(line) : line;
    const event = String(row?.event ?? "").toLowerCase();
    if (!event || event.startsWith("delta.text") || event === "chat.stream") {
      return false;
    }
    if (/subagent|worker|presentation|commentary/.test(event)) return true;
    if (event === "message.assistant") return true;
    const text = clean(row.activity_text ?? row.display_text ?? row.text);
    return /\b(subagent|worker|agent)\b/i.test(text)
      && /\b(start|run|complet|finish|done|fail)/i.test(text);
  } catch {
    return false;
  }
}

/** Safe per-turn counters (numbers only, no bodies/tokens). */
export function newProgressCounters() {
  return { watchSpawns: 0, watchRows: 0, emitted: 0, statusChecks: 0,
    statusErrors: 0, watchErrors: 0, watchEndedEarly: 0,
    historyReads: 0, collectedReplies: 0, closedBy: "", collectMs: 0 };
}

export function formatProgressCounters(c) {
  if (!c) return "";
  return `watchSpawns=${c.watchSpawns ?? 0} progressWatchRows=${c.watchRows} `
    + `progressEmitted=${c.emitted} subagentChecks=${c.statusChecks} `
    + `subagentErrors=${c.statusErrors} watchErrors=${c.watchErrors} `
    + `watchEndedEarly=${c.watchEndedEarly ?? 0} `
    + `historyReads=${c.historyReads ?? 0} `
    + `collectedReplies=${c.collectedReplies ?? 0} `
    + `closedBy=${c.closedBy || "-"} collectMs=${c.collectMs ?? 0}`;
}
