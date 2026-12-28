// Agent activity layer (instant loop): "are any agents still working?"
//
// This is the one swappable piece that depends on the Phase 0 probes
// (scripts/probes/). Today no source of agent state is proven:
// `subagents.status` failed on every call in the owner's logs and
// `watch` drops every identity field. So the layer answers from
// whatever it can verify and says "unknown" otherwise; the turn loop
// then falls back to a short quiet period (<= 2 s), never to guessing.
//
// Sources, in order:
//   1. Status route: `muse-cli raw <route>` (default subagents.status).
//      The route and its query are settings, so a Phase 0 finding can
//      be applied without a code change:
//        OPENCODE_MUSE_PLUGIN_AGENT_STATUS=off          skip the route
//        OPENCODE_MUSE_PLUGIN_AGENT_STATUS_ROUTE=...    another route
//        OPENCODE_MUSE_PLUGIN_AGENT_STATUS_QUERY=session_id={thread}
//      A circuit breaker stops calling the route for the rest of the
//      process after 3 failures in a row (one log line), so a broken
//      route no longer costs a process spawn on every event.
//   2. Structured lifecycle fields on events (agent id + status). Used
//      only when an event really carries them; text is never parsed
//      into a "known" state.
// Text that merely sounds like background work ("2 subagents running")
// only marks evidence (the turn may have work in flight), which keeps
// the late-reply listener on after close.

import { logLine } from "./debug.js";
import { parseJsonOutput, runOnce } from "./muse-process.js";
import { subagentStatusLines } from "./progress-events.js";
import { subagentRunningState } from "./turn-completion.js";

const BREAKER_LIMIT = 3;
let consecutiveFailures = 0;
let breakerOpen = false;

export function _resetAgentActivity() {
  consecutiveFailures = 0;
  breakerOpen = false;
}

export function agentStatusConfig(env = process.env, threadId = null) {
  const pick = (name) => env[`OPENCODE_MUSE_PLUGIN_${name}`];
  if (pick("AGENT_STATUS") === "off") return null;
  const route = pick("AGENT_STATUS_ROUTE") || "subagents.list";
  const args = ["raw", route];
  const query = pick("AGENT_STATUS_QUERY");
  if (query) {
    for (const kv of String(query).split("&")) {
      const filled = kv.replace("{thread}", threadId ?? "");
      if (filled.includes("=")) args.push("--query", filled);
    }
  }
  return { route, args };
}

const RUNNING = new Set(["running", "active", "working", "in_progress",
  "in-progress", "pending", "queued", "starting", "spawned"]);
const FINISHED = new Set(["done", "completed", "complete", "finished",
  "succeeded", "success", "failed", "error", "canceled", "cancelled",
  "stopped"]);

/** Agent id + status when an event carries both as fields, else null. */
export function structuredLifecycle(row) {
  const p = row?.payload && typeof row.payload === "object" ? row.payload : row;
  if (!p || typeof p !== "object") return null;
  const id = [p.agent_id, p.subagent_id, p.worker_id, p.agent?.id,
    p.subagent?.id].find((v) => typeof v === "string" && v.trim());
  const status = [p.agent_status, p.subagent_status, p.agent?.status,
    p.subagent?.status, /subagent|worker|agent\./.test(String(row?.event ?? row?.event_name ?? ""))
      ? p.status : undefined]
    .find((v) => typeof v === "string" && v.trim());
  if (!id || !status) return null;
  const s = status.trim().toLowerCase();
  if (RUNNING.has(s)) return { id, running: true };
  if (FINISHED.has(s)) return { id, running: false };
  return null;
}

/** Weak sign of background work (never a "known" state). */
export function backgroundHint(row) {
  if (!row || typeof row !== "object") return false;
  if (row.kind === "subagent") return true;
  const event = String(row.event ?? row.event_name ?? "");
  if (/subagent|worker/i.test(event)) return true;
  const p = row.payload && typeof row.payload === "object" ? row.payload : row;
  if (p.kind === "browser_task") return true;
  const text = String(p.activity_text ?? p.display_text ?? p.text ?? "");
  return /\b(sub-?agents?|workers?)\b/i.test(text)
    && /\b(start|spawn|launch|running|working)/i.test(text);
}

/** Root agent id of a side chat, from its history events, or null. */
export function rootAgentIdFromHistory(raw) {
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  for (const ev of events) {
    const id = ev?.parent_agent_id ?? ev?.payload?.parent_agent_id;
    if (typeof id === "string" && id.trim()) return id;
  }
  return null;
}

/**
 * One turn's activity view. emit(ev) receives subagent status lines
 * (identity changes) when the status route answers.
 */
export function createAgentActivity({ opts, threadId, abortSignal, counters,
  emit = () => {} }) {
  const config = agentStatusConfig({ ...process.env, ...(opts.env ?? {}) }, threadId);
  const lifecycle = new Map(); // agent id -> running?
  const statusMemory = new Map();
  let evidence = false;
  let inFlight = null;
  let lastRoute = { known: false, running: 0 };
  let lastCheckAt = 0;
  // This side chat's root agent. subagents.list is global, so
  // without it the route answer is about other chats too and must
  // not be used (unknown -> quiet fallback, no panel pollution).
  let rootAgentId = opts.rootAgentId ?? null;

  const fromLifecycle = () => {
    if (!lifecycle.size) return null;
    let running = 0;
    for (const r of lifecycle.values()) if (r) running++;
    return { known: true, running, source: "events" };
  };

  const callRoute = async () => {
    if (!config || breakerOpen || !rootAgentId) {
      return { known: false, running: 0 };
    }
    counters && counters.statusChecks++;
    try {
      const res = await runOnce({ command: opts.command, args: config.args,
        timeoutMs: 20_000, abortSignal, env: opts.env, spawnImpl: opts._spawn });
      const json = parseJsonOutput(res, config.route);
      consecutiveFailures = 0;
      for (const ev of subagentStatusLines(json, statusMemory, rootAgentId)) emit(ev);
      const state = subagentRunningState(json, rootAgentId);
      if (state.known && state.running > 0) evidence = true;
      return state;
    } catch (e) {
      if (counters) counters.statusErrors++;
      if (e?.code === "aborted") return { known: false, running: 0 };
      consecutiveFailures++;
      if (consecutiveFailures >= BREAKER_LIMIT && !breakerOpen) {
        breakerOpen = true;
        logLine(`[muse-turn] agent status route ${config.route} failed `
          + `${consecutiveFailures} times in a row; not called again in this `
          + "process (run scripts/probes/phase0-probe.mjs to see why)");
      }
      return { known: false, running: 0 };
    }
  };

  return {
    setRootAgentId(id) {
      if (typeof id === "string" && id.trim()) rootAgentId = id;
    },
    rootAgentId: () => rootAgentId,
    /** Feed every watch row / progress event. */
    observe(row) {
      try {
        const life = structuredLifecycle(row);
        if (life) {
          lifecycle.set(life.id, life.running);
          if (life.running) evidence = true;
        }
        if (backgroundHint(row)) evidence = true;
      } catch { /* observation never breaks a turn */ }
    },
    /** Shared in-flight check -> {known, running, source}. */
    check() {
      // No root yet: not a real check, must not consume the throttle
      // (the post-delivery check would be swallowed by it).
      if (!rootAgentId) return Promise.resolve({ known: false, running: 0, source: "none" });
      if (inFlight) return inFlight;
      // One route call per 1.5 s at most; between calls the last answer
      // stands (events can still move a structured lifecycle state).
      if (Date.now() - lastCheckAt < 1_500) return Promise.resolve(this.last());
      lastCheckAt = Date.now();
      inFlight = (async () => {
        const route = await callRoute();
        lastRoute = route;
        if (route.known) return { ...route, source: "status-route" };
        return fromLifecycle() ?? { known: false, running: 0, source: "none" };
      })().finally(() => { inFlight = null; });
      return inFlight;
    },
    last() {
      return lastRoute.known ? { ...lastRoute, source: "status-route" }
        : fromLifecycle() ?? { known: false, running: 0, source: "none" };
    },
    evidence: () => evidence,
    routeAvailable: () => Boolean(config) && !breakerOpen,
  };
}
