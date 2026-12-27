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

const MAX_TEXT = 300;

function clean(text) {
  return String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .trim()
    .slice(0, MAX_TEXT);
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
    const text = clean(row.activity_text ?? row.display_text ?? row.text);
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
        const name = firstString(agent, ["name", "label", "title", "task"]);
        const status = firstString(agent, ["status", "state", "phase"]);
        if (!name && !status) return;
        const prev = state.get(id);
        if (prev === status) return;
        state.set(id, status);
        const label = name || "subagent";
        out.push({ seq: 0, kind: "subagent", layer: 1,
          text: clean(status ? `${label}: ${status}` : `${label} started`) });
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
