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

import { elapsedLabel, enrichProgressText, redactSecrets } from "./progress.js";

const MAX_TEXT = 500;

function clean(text) {
  const out = redactSecrets(String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .replace(/\s+/g, " ")
    .trim());
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT - 1)}…` : out;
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
    // Full detail (owner rule 2026-12-28): a vague label alone is
    // not enough — append tool/task/path/command/query/URL fields
    // wherever the row carries them (top level, payload, data,
    // metadata, tool call). A row with details but no label still
    // emits, from the details alone. Nothing is invented.
    const p = row.payload && typeof row.payload === "object" ? row.payload : {};
    const text = enrichProgressText(
      row.activity_text ?? row.display_text ?? row.text
        ?? p.display_text ?? p.activity_text,
      row.data, p.data, row.tool_call, row.toolCall,
      p.tool_call, p.toolCall, row.metadata, p.metadata, row, p);
    if (!text) return null;
    const key = `${event}:${row.seq ?? ""}:${text}`;
    if (seen.has(key)) return null;
    seen.add(key);
    return { seq: row.seq ?? 0, kind: "watch", text, layer: 1 };
  } catch {
    return null;
  }
}

function agentArray(json) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return null;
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
 * Defensive subagents.status/list -> progress lines for CHANGES only.
 * `state` is a Map id->status kept by the caller across checks; a line
 * is emitted when an agent appears or its status changes. Unknown
 * shapes return []. Never throws, never invents names/statuses.
 */
export function subagentStatusLines(json, state = new Map()) {
  const out = [];
  try {
    const agents = agentArray(json);
    if (agents) {
      agents.forEach((agent, i) => {
        if (!agent || typeof agent !== "object") return;
        const id = firstString(agent, ["id", "agent_id", "session_id"]) || `#${i}`;
        const name = firstString(agent, ["name", "label"]);
        const status = firstString(agent, ["status", "state", "phase"]);
        // Full detail: task title, current tool/path/command/query
        // when the status object carries them.
        const detail = enrichProgressText("", agent, agent.data,
          agent.current, agent.activity);
        if (!name && !status && !detail) return;
        const signature = `${status}|${detail}`;
        if (state.get(id) === signature) return;
        state.set(id, signature);
        const label = name || "subagent";
        const head = status ? `${label}: ${status}` : `${label} started`;
        out.push({ seq: 0, kind: "subagent", layer: 1,
          text: clean(detail ? `${head} — ${detail}` : head) });
      });
      return out;
    }
    // Count-only shape, e.g. {running: 2}: report changes in the count.
    const running = json?.running ?? json?.running_count ?? json?.active;
    if (Number.isInteger(running) && state.get("__running") !== running) {
      const firstObservation = !state.has("__running");
      state.set("__running", running);
      // A first observation of zero is not progress (nothing ran yet
      // in this turn); only transitions to zero after running count.
      if (firstObservation && running === 0) return out;
      out.push({ seq: 0, kind: "subagent", layer: 1,
        text: running === 1 ? "1 subagent running" : `${running} subagents running` });
    }
  } catch { /* malformed shape: no lines, heartbeat stays truth */ }
  return out;
}

/**
 * Shared progress renderer for Antigravity (visible text) and
 * OpenCode/VS Code (reasoning deltas). Owner-verified 2026-12-28:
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
  const line = (text, now) => {
    lastLineAt = now;
    emitted++;
    return `- [${elapsedLabel(startedAt, now)}] ${text}\n`;
  };
  return {
    /** Progress event -> rendered line, or null when duplicate/empty. */
    render(ev, now = Date.now()) {
      const text = clean(typeof ev === "string" ? ev : ev?.text);
      if (!text || seen.has(text.toLowerCase())) return null;
      seen.add(text.toLowerCase());
      stillCount = 0; // real progress resets the still-working backoff
      return line(text, now);
    },
    /** Silence tick -> throttled still-working line, or null. */
    stillWorking(now = Date.now()) {
      const interval = Math.min(
        stillWorkingAfterMs * 2 ** stillCount, 240_000);
      if (now - lastLineAt < interval) return null;
      stillCount++;
      return line("Still working…", now);
    },
    /** Blank line separating the progress list from the final answer. */
    separator() { return emitted ? "\n" : ""; },
    get emittedCount() { return emitted; },
  };
}

/** Safe per-turn counters (numbers only, no bodies/tokens). */
export function newProgressCounters() {
  return { watchRows: 0, emitted: 0, statusChecks: 0,
    statusErrors: 0, watchErrors: 0, collectedReplies: 0 };
}

export function formatProgressCounters(c) {
  if (!c) return "";
  return `progressWatchRows=${c.watchRows} progressEmitted=${c.emitted} `
    + `subagentChecks=${c.statusChecks} subagentErrors=${c.statusErrors} `
    + `watchErrors=${c.watchErrors} collectedReplies=${c.collectedReplies ?? 0}`;
}
