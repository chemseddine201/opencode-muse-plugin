// Instant turn loop (default send mode).
//
// 0.9.2 waited inside `muse-cli send --wait` for the first reply, then
// sat out 10 s (or 120 s when subagent state was unknown) of quiet.
// Here the final message is dispatched with a short `--wait`
// (default 1 s) and the turn is driven by events. `--wait 0` is
// never used: measured 2026-12-28 it exits 0 with sent:true but the
// message never lands in the side chat (send-ack.js).
//   1. A local frame goes out before anything is spawned ("Sending…"),
//      and a second one only once this turn's user message is seen
//      in history (delivery confirmed, one retry, else fail fast).
//      Both are real events of this turn, nothing more is claimed.
//   2. `watch` rows become progress the moment they are parsed; each
//      non-token row triggers one history read (turn-source.js).
//   3. History gives replies (turn-replies.js) and rich progress.
//   4. Close, in order of strength:
//        agents known idle (agent-activity.js) -> one fresh history
//          read, then close ("idle");
//        agents known running -> stay open;
//        unknown -> close after quietMs (default 1.5 s, capped at 2 s) with
//          no new row and no new reply ("quiet").
//      There is no 120 s unknown wait in this mode.
//   5. After a close with signs of background work, the watch
//      stays open for a bounded late window (late-replies.js): a report
//      that lands later goes to the panel at once and into the editor
//      chat with the next reply, instead of being lost.
// Absolute cap: timeoutSeconds. No reply by then -> the same
// "did not reply" error as before; replies already collected are
// returned.

import { createPanelTurn } from "./panel-bus.js";
import { linkAbort, registerTurn } from "./turn-registry.js";
import { formatProgressCounters, newProgressCounters, watchRowToProgress }
  from "./progress-events.js";
import { extractProgressEvents, historyBaseline } from "./progress.js";
import { logLine } from "./debug.js";
import { MuseCliError, parseJsonOutput, runOnce } from "./muse-process.js";
import { createAgentActivity, rootAgentIdFromHistory } from "./agent-activity.js";
import { createTurnSource, readRawHistory } from "./turn-source.js";
import { anchorKey, scanTurnHistory } from "./turn-replies.js";
import { handOffLateReplies, stopLateReplies, takeLateReplies } from "./late-replies.js";
import { backgroundHint } from "./agent-activity.js";
import { confirmDelivered, undeliveredError, validateSendPayload }
  from "./send-ack.js";

function noReplyError(opts, threadId) {
  return new MuseCliError(
    `Your Muse did not reply within ${opts.timeoutSeconds}s (no reply appeared in the side chat). The request was delivered${threadId ? ` to side chat ${threadId}` : " to the main chat"} and may still complete there; check muse.ai / \`muse-cli history${threadId ? ` --thread ${threadId}` : ""}\` before retrying.`,
    "no_reply",
  );
}

/** Final send of one turn, instant mode. Returns { text, threadId, closedBy }. */
export async function sendFinalInstant({ opts, threadId, threadArgs, last,
  deadline, remaining, abortSignal, onProgress }) {
  const startedAt = Date.now();
  const counters = opts.progressCounters ?? newProgressCounters();
  opts.progressCounters = counters;
  stopLateReplies(threadId); // a new turn on this thread owns the watch now
  // Panel Cancel aborts this controller; the editor's own abort
  // is linked into it, so both stop the same real turn.
  const linked = linkAbort(abortSignal);
  const signal = linked.signal;
  const panel = createPanelTurn({ ...opts, threadId });
  const unregister = registerTurn({ turnId: panel.turnId,
    groupId: panel.groupId, controller: linked.controller });
  const sink = panel.wrap(onProgress);
  const seenRows = new Set();
  const historySeen = new Set();
  const emit = (ev) => {
    if (!opts.progressEnabled) return;
    counters.emitted++;
    if (!counters.firstProgressMs) counters.firstProgressMs = Date.now() - startedAt;
    try { sink({ at: Date.now(), ...ev }); } catch { /* progress never breaks a turn */ }
  };
  const local = (text) => emit({ seq: 0, kind: "local", src: "local", text, layer: 1 });
  local("Sending your request to Muse");
  for (const late of takeLateReplies(threadId)) {
    emit({ seq: 0, kind: "late", src: "late", layer: 1,
      text: `Muse sent this after the previous reply had closed: ${late}` });
  }

  const replyState = { baselineSeq: null, anchorSeq: null,
    anchorKey: anchorKey(last), seen: new Set(), writingSeqs: new Set() };
  const replies = [];
  let lastSignalAt = Date.now();
  let writingShown = false;
  let wakeUp = () => {};

  const activity = createAgentActivity({ opts, threadId, abortSignal: signal, counters,
    emit: (ev) => emit({ ...ev, src: "status" }) });

  const onHistory = (raw) => {
    activity.setRootAgentId(rootAgentIdFromHistory(raw));
    const floor = replyState.anchorSeq ?? replyState.baselineSeq;
    if (floor != null) {
      for (const ev of extractProgressEvents(raw, floor, historySeen)) {
        activity.observe(ev);
        emit({ ...ev, src: "history" });
      }
    }
    const scan = scanTurnHistory(raw, replyState);
    if (scan.writing && !writingShown) {
      writingShown = true;
      local("Muse is writing the reply");
    }
    if (scan.replies.length) {
      for (const r of scan.replies) replies.push(r);
      lastSignalAt = Date.now();
      if (!counters.firstReplyMs) counters.firstReplyMs = Date.now() - startedAt;
    }
    wakeUp();
  };
  const onRow = (row, line) => {
    lastSignalAt = Date.now();
    activity.observe(row);
    const event = String(row.event ?? "");
    if (event === "delta.text_append" && !writingShown) {
      writingShown = true;
      local("Muse is writing the reply");
    }
    if (backgroundHint(row)) void activity.check();
    if (event === "delta.message_done") counters.messageDone = (counters.messageDone ?? 0) + 1;
    const ev = watchRowToProgress(line, seenRows);
    if (ev) emit({ ...ev, src: "watch", event, ...(row.seq != null ? { seq: row.seq } : {}) });
    wakeUp();
  };

  // Mutable so the late-reply window can take the same watch over.
  const handlers = { row: onRow, history: onHistory };
  let source = null;
  let handedOff = false;
  let turnError = null;
  try {
    // Baseline first: it also gives the side chat's root agent id,
    // so scoped status checks work from the first watch row. The
    // watch still subscribes before the send.
    const baselineRaw = await readRawHistory(opts, threadId, signal, counters, 5);
    replyState.baselineSeq = baselineRaw ? historyBaseline(baselineRaw) : null;
    activity.setRootAgentId(rootAgentIdFromHistory(baselineRaw));
    source = createTurnSource({ opts, threadId, abortSignal: signal, counters,
      onRow: (row, line) => handlers.row(row, line),
      onHistory: (raw, why) => handlers.history(raw, why),
      silenceBaseMs: opts.silenceReadMs });
    // Dispatch ack: short --wait (never 0, see send-ack.js), payload
    // validated, then delivery proven by this turn's user message in
    // history. The confirming reads feed onHistory, so a reply that
    // already landed is collected, not re-read. One retry with a
    // longer wait; still unseen -> fail fast, no silent waiting.
    const waits = [opts.dispatchWaitSeconds ?? 1, 5];
    let deliveredSeq = null;
    for (let attempt = 0; attempt < waits.length && deliveredSeq == null; attempt++) {
      counters.dispatchAttempts = attempt + 1;
      const res = await runOnce({ command: opts.command,
        args: ["send", last, ...threadArgs, "--wait", String(waits[attempt])],
        timeoutMs: Math.min(remaining(), 120_000), abortSignal: signal,
        env: opts.env, spawnImpl: opts._spawn });
      validateSendPayload(parseJsonOutput(res, "send"), "send");
      counters.sentMs = Date.now() - startedAt;
      deliveredSeq = await confirmDelivered({
        readHistory: () => readRawHistory(opts, threadId, signal, counters),
        message: last, baselineSeq: replyState.baselineSeq,
        delaysMs: opts.confirmDelaysMs, abortSignal: signal, onRaw: onHistory });
      logLine(`[muse-send] attempt=${attempt + 1} wait=${waits[attempt]}s `
        + `delivered=${deliveredSeq != null} seq=${deliveredSeq ?? "-"} `
        + `baseline=${replyState.baselineSeq ?? "-"}`);
      if (deliveredSeq == null && attempt + 1 < waits.length) {
        local("Delivery not confirmed yet; sending once more");
      }
    }
    if (deliveredSeq == null) throw undeliveredError(threadId, waits.length);
    counters.deliveredMs = Date.now() - startedAt;
    local("Muse received the request");
    // Root is known by now (confirming history): one scoped status
    // check so running subagents reach the panel promptly, not only
    // at the close decision.
    void activity.check();
    source.startFallback();

    const closedBy = await new Promise((resolve, reject) => {
      let timer = null;
      let deciding = false;
      const finish = (how) => {
        if (timer) clearTimeout(timer);
        wakeUp = () => {};
        signal?.removeEventListener?.("abort", onAbort);
        resolve(how);
      };
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        wakeUp = () => {};
        reject(new MuseCliError("Request aborted; muse-cli was stopped. Your Muse may still finish the turn in the side chat.",
          signal.reason?.code === "canceled" ? "canceled" : "aborted"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener?.("abort", onAbort, { once: true });
      const arm = (ms) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => { timer = null; decide(); }, Math.max(0, ms));
      };
      const decide = async () => {
        if (deciding) return;
        deciding = true;
        try {
          const now = Date.now();
          if (now >= deadline) {
            if (replies.length) return finish("cap");
            if (timer) clearTimeout(timer);
            wakeUp = () => {};
            signal?.removeEventListener?.("abort", onAbort);
            return reject(noReplyError(opts, threadId));
          }
          if (!replies.length) return arm(deadline - now);
          // TURN_COLLECT=off: first reply only, as in 0.9.2.
          if (!opts.turnCollectEnabled) return finish("first-reply");
          const state = await activity.check();
          const after = Date.now();
          if (state.known && state.running > 0) {
            return arm(Math.min(deadline - after, opts.runningRecheckMs));
          }
          // Known idle: explicit end. One history read that started
          // after the status answer comes first (a report can land at
          // the moment the status empties); a new reply re-runs this.
          if (state.known) {
            const before = replies.length;
            await source.readFresh();
            if (replies.length > before) return arm(0);
            return finish("idle");
          }
          const quietUntil = lastSignalAt + opts.quietMs;
          if (after >= quietUntil) return finish("quiet");
          return arm(Math.min(deadline - after, quietUntil - after));
        } finally {
          deciding = false;
        }
      };
      wakeUp = () => { void decide(); };
      void decide();
    });
    counters.closedBy = closedBy;
    counters.collectedReplies = (counters.collectedReplies ?? 0) + replies.length;
    counters.collectMs = Date.now() - startedAt;
    const text = replies.map((r) => r.text).join("\n\n");
    panel.finish(text);
    if ((closedBy === "quiet" || closedBy === "idle") && activity.evidence()) {
      handedOff = handOffLateReplies({ opts, threadId, source, handlers,
        replyState, panel, onLate: opts.onLateReply });
    }
    return { text, threadId, closedBy };
  } catch (e) {
    turnError = e;
    throw e;
  } finally {
    unregister();
    linked.dispose();
    if (!handedOff) source?.stop();
    // Real close reason (abort / no-reply / undelivered / ...), so
    // the panel never falls back to the generic safety-net text.
    panel.close(turnError ?? undefined);
    logLine(`[muse-turn] mode=instant ${formatProgressCounters(counters)} `
      + `sentMs=${counters.sentMs ?? 0} firstProgressMs=${counters.firstProgressMs ?? 0} `
      + `firstReplyMs=${counters.firstReplyMs ?? 0} fallbackReads=${counters.fallbackReads ?? 0} `
      + `dispatchAttempts=${counters.dispatchAttempts ?? 0} deliveredMs=${counters.deliveredMs ?? 0}`);
  }
}
