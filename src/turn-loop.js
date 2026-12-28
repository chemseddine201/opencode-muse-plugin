// Instant turn loop (default send mode).
//
// 0.9.2 waited inside `muse-cli send --wait` for the first reply, then
// sat out 10 s (or 120 s when subagent state was unknown) of quiet.
// Here the final message is sent fire-and-forget (`--wait 0`) and the
// turn is driven by events:
//   1. A local frame goes out before anything is spawned ("Sending…"),
//      and a second one when muse-cli confirms the message was sent.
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
import { formatProgressCounters, newProgressCounters, watchRowToProgress }
  from "./progress-events.js";
import { extractProgressEvents, historyBaseline } from "./progress.js";
import { logLine } from "./debug.js";
import { MuseCliError, parseJsonOutput, runOnce } from "./muse-process.js";
import { createAgentActivity } from "./agent-activity.js";
import { createTurnSource, readRawHistory } from "./turn-source.js";
import { anchorKey, scanTurnHistory } from "./turn-replies.js";
import { handOffLateReplies, stopLateReplies, takeLateReplies } from "./late-replies.js";
import { backgroundHint } from "./agent-activity.js";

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
  const panel = createPanelTurn(opts);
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

  const activity = createAgentActivity({ opts, threadId, abortSignal, counters,
    emit: (ev) => emit({ ...ev, src: "status" }) });

  const onHistory = (raw) => {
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
  const source = createTurnSource({ opts, threadId, abortSignal, counters,
    onRow: (row, line) => handlers.row(row, line),
    onHistory: (raw, why) => handlers.history(raw, why),
    silenceBaseMs: opts.silenceReadMs });
  let handedOff = false;
  try {
    const baselineRaw = await readRawHistory(opts, threadId, abortSignal, counters, 5);
    replyState.baselineSeq = baselineRaw ? historyBaseline(baselineRaw) : null;
    const res = await runOnce({ command: opts.command,
      args: ["send", last, ...threadArgs, "--wait", "0"],
      timeoutMs: Math.min(remaining(), 120_000), abortSignal,
      env: opts.env, spawnImpl: opts._spawn });
    parseJsonOutput(res, "send");
    counters.sentMs = Date.now() - startedAt;
    local("Muse received the request");
    source.read("after-send");
    source.startFallback();

    const closedBy = await new Promise((resolve, reject) => {
      let timer = null;
      let deciding = false;
      const finish = (how) => {
        if (timer) clearTimeout(timer);
        wakeUp = () => {};
        abortSignal?.removeEventListener?.("abort", onAbort);
        resolve(how);
      };
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        wakeUp = () => {};
        reject(new MuseCliError("Request aborted; muse-cli was stopped. Your Muse may still finish the turn in the side chat.", "aborted"));
      };
      if (abortSignal?.aborted) return onAbort();
      abortSignal?.addEventListener?.("abort", onAbort, { once: true });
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
            abortSignal?.removeEventListener?.("abort", onAbort);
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
  } finally {
    if (!handedOff) source.stop();
    panel.close();
    logLine(`[muse-turn] mode=instant ${formatProgressCounters(counters)} `
      + `sentMs=${counters.sentMs ?? 0} firstProgressMs=${counters.firstProgressMs ?? 0} `
      + `firstReplyMs=${counters.firstReplyMs ?? 0} fallbackReads=${counters.fallbackReads ?? 0}`);
  }
}
