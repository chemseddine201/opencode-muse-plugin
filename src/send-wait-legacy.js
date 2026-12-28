// Legacy final send (0.9.2 behaviour, kept unchanged as the rollback
// path): `muse-cli send --wait N` blocks until the first reply, then
// turn-completion.js collects later replies with the quiet periods
// (10 s, 120 s when subagent state is unknown). Used only when
// OPENCODE_MUSE_PLUGIN_SEND_MODE=wait (or sendMode: "wait"). The default
// is the instant loop in turn-loop.js.
import { spawn } from "node:child_process";
import { extractReplyText } from "./core.js";
import {
  createLineSplitter, formatProgressCounters, isMeaningfulWatchRow,
  isHistoryWorthyWatchRow, newProgressCounters,
  subagentStatusLines, watchRowToProgress,
} from "./progress-events.js";
import { logLine } from "./debug.js";
import { createPanelTurn } from "./panel-bus.js";
import { linkAbort, registerTurn } from "./turn-registry.js";
import { collectTurnReplies, subagentRunningState } from "./turn-completion.js";
import { extractProgressEvents, historyBaseline } from "./progress.js";
import { MuseCliError, parseJsonOutput, runOnce, spawnSpec } from "./muse-process.js";
import { validateSendPayload } from "./send-ack.js";
import { rootAgentIdFromHistory } from "./agent-activity.js";

/**
 * Event-driven progress while the final send waits (0.9.2). One
 * long-lived `muse-cli watch` subscription per turn; rows are parsed
 * on stdout data events. subagents.status is checked only when an
 * event triggers it (watch start / watch row, throttled, in-flight
 * guarded) — never on a timer, no polling loops, no added load.
 * Best-effort: any failure just means heartbeat-only progress.
 * Counters (numbers only) go to opts.progressCounters if provided.
 */
export function startProgressEvents(opts, threadId, onProgress, abortSignal, baselineSeq = 0, rootAgentId = opts.rootAgentId ?? null) {
  const counters = opts.progressCounters ?? newProgressCounters();
  const seen = new Set();
  const agentState = new Map();
  let stopped = false;
  let statusInFlight = null;
  let statusRecheckPending = false;
  let lastStatusAt = 0;
  let lastActivityAt = 0;
  let backgroundEvidence = false;
  const historySeen = new Set();
  let historyInFlight = false;
  let historyPending = false;
  let lastHistoryAt = 0;
  const activityListeners = new Set();
  const emit = (ev) => {
    if (!onProgress || !opts.progressEnabled) return;
    // Subagent changes stay visible during collection too: the
    // collector waiting is exactly when the user needs to see them.
    if (ev.kind === "subagent") backgroundEvidence = true;
    counters.emitted++;
    try { onProgress(ev); } catch { /* progress never breaks a turn */ }
  };
  // One in-flight status call shared by progress + turn collection.
  // force=true (collector expiry checks) bypasses the progress
  // throttle but still joins an in-flight call. Returns the parsed
  // {known, running} state; unknown on any failure.
  const checkSubagents = (force = false) => {
    // subagents.list is global; without this chat's root id its
    // answer is about other chats and must not be used/emitted.
    if (stopped || !rootAgentId) return Promise.resolve({ known: false, running: 0 });
    if (statusInFlight) {
      // A watch row arrived during this check: its result may
      // predate the row, so queue one trailing recheck.
      if (!force) statusRecheckPending = true;
      return statusInFlight;
    }
    if (!force && Date.now() - lastStatusAt < opts.progressStatusMinGapMs) {
      return Promise.resolve({ known: false, running: 0 });
    }
    lastStatusAt = Date.now();
    counters.statusChecks++;
    statusInFlight = (async () => {
      try {
        const res = await runOnce({
          command: opts.command, args: ["raw", "subagents.list"],
          timeoutMs: 30_000, abortSignal, env: opts.env, spawnImpl: opts._spawn,
        });
        const json = parseJsonOutput(res, "subagents.status");
        const state = subagentRunningState(json, rootAgentId);
        if (state.known && state.running > 0) backgroundEvidence = true;
        // Changes emit from every check (deduped by agentState),
        // including collector expiry checks during collection.
        for (const ev of subagentStatusLines(json, agentState, rootAgentId)) emit(ev);
        return state;
      } catch {
        counters.statusErrors++; /* shape/route unverified: silent */
        return { known: false, running: 0 };
      } finally {
        statusInFlight = null;
        if (statusRecheckPending && !stopped) {
          statusRecheckPending = false;
          void checkSubagents();
        }
      }
    })();
    return statusInFlight;
  };
  // Rich detail lives only in history --raw. Read it ONLY on
  // meaningful watch events (subagent lifecycle / presentation /
  // commentary / new message), one shared throttle + in-flight
  // guard + one trailing read — never polling, never per token row.
  const readHistoryDetail = () => {
    if (stopped || !opts.progressEnabled) return;
    if (historyInFlight) { historyPending = true; return; }
    if (Date.now() - lastHistoryAt < 5_000) { historyPending = true; return; }
    historyInFlight = true;
    lastHistoryAt = Date.now();
    fetchRawHistory(opts, threadId, abortSignal, counters)
      .then((raw) => {
        if (!raw || stopped) return;
        for (const ev of extractProgressEvents(raw, baselineSeq ?? 0, historySeen)) {
          emit(ev);
        }
      })
      .catch(() => {})
      .finally(() => {
        historyInFlight = false;
        if (historyPending && !stopped) {
          historyPending = false;
          lastHistoryAt = 0; // trailing read for the queued event
          readHistoryDetail();
        }
      });
  };
  const splitter = createLineSplitter((line) => {
    counters.watchRows++;
    lastActivityAt = Date.now();
    for (const fn of activityListeners) {
      try { fn(); } catch { /* activity never breaks a turn */ }
    }
    const ev = watchRowToProgress(line, seen);
    if (ev) emit(ev);
    if (isMeaningfulWatchRow(line)) {
      backgroundEvidence = true;
      readHistoryDetail();
      void checkSubagents(true); // lifecycle event: check now
    } else if (isHistoryWorthyWatchRow(line)) {
      // Action row: fetch its full detail from history (throttled
      // + trailing read inside), without touching lifecycle state.
      readHistoryDetail();
      void checkSubagents();
    } else {
      void checkSubagents(); // event-triggered, throttled above
    }
  });
  let child = null;
  try {
    const spec = spawnSpec(opts.command, [
      "watch", ...(threadId ? ["--thread", threadId] : []),
      "--timeout", String(opts.timeoutSeconds), "--n", "1000000", "--all",
    ]);
    counters.watchSpawns++;
    child = (opts._spawn ?? spawn)(spec.file, spec.args, {
      shell: false, windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d) => splitter.push(String(d)));
    child.stderr?.on("data", () => {}); // drain; never log bodies
    child.on("error", () => { counters.watchErrors++; });
    child.on("close", () => {
      splitter.flush();
      if (!stopped) counters.watchEndedEarly++;
    });
  } catch { counters.watchErrors++; }
  return {
    counters,
    checkSubagents: () => checkSubagents(true),
    activity: {
      lastAt: () => lastActivityAt,
      subscribe: (fn) => {
        activityListeners.add(fn);
        return () => activityListeners.delete(fn);
      },
    },
    backgroundEvidence: () => backgroundEvidence,
    stop: () => {
      stopped = true;
      try { child?.kill(); } catch { /* already gone */ }
    },
  };
}

/** Raw side-chat history JSON, or null. Best-effort, never throws. */
export async function fetchRawHistory(opts, threadId, abortSignal, counters) {
  if (counters) counters.historyReads = (counters.historyReads ?? 0) + 1;
  try {
    const res = await runOnce({
      command: opts.command,
      args: ["history", ...(threadId ? ["--thread", threadId] : []),
        "--raw", "--limit", "100"],
      timeoutMs: 30_000, abortSignal, env: opts.env, spawnImpl: opts._spawn,
    });
    return parseJsonOutput(res, "history");
  } catch {
    return null;
  }
}

/** Final send of one turn, legacy blocking mode. */
export async function sendFinalLegacy({ opts, threadId, threadArgs, last,
  deadline, remaining, abortSignal, onProgress }) {
  const waitSeconds = Math.max(10, Math.floor(remaining() / 1000) - 5);
  // Baseline seq before the final send, so turn collection only
  // counts replies written by THIS turn. Best-effort: on failure
  // collection is skipped rather than risking stale replies.
  const counters = opts.progressCounters ?? newProgressCounters();
  opts.progressCounters = counters;
  const baselineRaw = opts.turnCollectEnabled
    ? await fetchRawHistory(opts, threadId, abortSignal, counters)
    : null;
  const baselineSeq = baselineRaw ? historyBaseline(baselineRaw) : null;
  // Subscribe before the final send so this turn's events are caught.
  // The subscription now lives through collection: watch
  // activity extends the quiet deadline after the first reply.
  const linked = linkAbort(abortSignal);
  const signal = linked.signal;
  const panel = createPanelTurn({ ...opts, threadId });
  const unregister = registerTurn({ turnId: panel.turnId,
    groupId: panel.groupId, controller: linked.controller });
  const events = startProgressEvents(opts, threadId, panel.wrap(onProgress), signal, baselineSeq, rootAgentIdFromHistory(baselineRaw));
  let turnError = null;
  try {
    const res = await runOnce({
      command: opts.command,
      args: ["send", last, ...threadArgs, "--wait", String(waitSeconds)],
      timeoutMs: remaining(),
      abortSignal: signal,
      env: opts.env,
      spawnImpl: opts._spawn,
    });
    const json = parseJsonOutput(res, "send");
    validateSendPayload(json, "send");
    const reply = extractReplyText(json);
    if (reply == null) {
      throw new MuseCliError(
        `Your Muse did not reply within ${opts.timeoutSeconds}s (muse-cli returned no reply text). The request was delivered${threadId ? ` to side chat ${threadId}` : " to the main chat"} and may still complete there; check muse.ai / \`muse-cli history${threadId ? ` --thread ${threadId}` : ""}\` before retrying.`,
        "no_reply",
      );
    }
    if (!opts.turnCollectEnabled || baselineSeq === null) {
      panel.finish(reply); return { text: reply, threadId };
    }
    // muse-cli send returns the FIRST reply; if subagents are still
    // working, the final report is a later message. Collect it.
    const collectStartedAt = Date.now();
    const collected = await collectTurnReplies({
      firstReply: reply,
      baselineSeq,
      fetchHistory: () => fetchRawHistory(opts, threadId, signal, counters),
      checkSubagents: events.checkSubagents,
      activity: events.activity,
      backgroundEvidence: events.backgroundEvidence,
      quietMs: opts.turnQuietMs,
      finalQuietMs: opts.turnFinalQuietMs,
      unknownQuietMs: opts.turnUnknownQuietMs,
      runningRecheckMs: opts.turnRunningRecheckMs,
      deadlineMs: deadline,
      abortSignal: signal,
    });
    counters.collectedReplies =
      (counters.collectedReplies ?? 0) + collected.replies.length;
    counters.closedBy = collected.closedBy;
    counters.collectMs = Date.now() - collectStartedAt;
    panel.finish(collected.text); return { text: collected.text, threadId };
  } catch (e) {
    turnError = e;
    throw e;
  } finally {
    unregister(); linked.dispose();
    events.stop(); panel.close(turnError ?? undefined);
    // Counters in every leg (OpenCode / proxy / Antigravity extend):
    // numbers only, to the --log file when configured.
    logLine(`[muse-turn] ${formatProgressCounters(counters)}`);
  }
}
