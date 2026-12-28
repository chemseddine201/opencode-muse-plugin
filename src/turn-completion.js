// Turn-completion collection (unreleased branch) — collect ALL assistant replies
// in a turn, not just the first.
//
// Proven incident (2026-12-27, Antigravity, 0.9.2): the agent wrote an
// intermediate closed message at 22:44:07 while browser subagents ran,
// muse-cli `send` returned that first reply and broke, the plugin
// closed the editor turn on it, and the final report written at
// 22:45:31 stayed orphaned in the Muse side chat. Upstream muse-cli
// itself collects multiple replies + a quiet period everywhere except
// `send` (chat.py QUIET=10s, bridge idle-after-quiet, SETTLE=15s for
// downloads); this module applies the same pattern in the plugin, plus
// a subagents.status guard because quiet alone is not enough here:
// the incident gap was 84s with ~60s of silence before the final.
//
// Design (owner rules: event-driven, no open loops, no
// check-every-second polling, no added load):
// - One deadline timer, reset by watch activity events. History and
//   subagents.status are fetched ONLY at deadline expiry (and once
//   right after the first reply), never on an interval.
// - At expiry: collect any new assistant replies from raw history,
//   then check subagents.status. Running -> stay open. Known empty ->
//   one short final quiet, re-check, then close. Unknown shape ->
//   longer quiet fallback when there is background evidence, short
//   quiet otherwise; never close instantly on unknown, never hang:
//   the absolute turn cap (timeoutSeconds, default 1800s) always ends
//   collection with whatever was collected. Caller heartbeats keep
//   the editor connection alive meanwhile.
// - Reply classification is defensive: every non-commentary
//   message.assistant event after the baseline counts, INCLUDING
//   proactive-push-classified messages (reply_to_message_id pointing
//   at itself), which muse-cli's is_reply rejects. Whether the final
//   report is push-classified could not be verified from the build
//   VM (no muse-cli there), so both shapes are collected.
// Nothing here invents text: only history events become replies.

function replyText(payload) {
  const candidates = [payload?.content, payload?.display_text, payload?.text];
  let best = "";
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > best.trim().length) best = c;
  }
  return best.trim();
}

/**
 * Non-commentary assistant replies in raw history after baselineSeq,
 * in seq order: [{seq, text}]. Includes push-classified messages.
 * Dedupes by seq via `seen` (mutated). Never throws.
 */
export function extractAssistantReplies(raw, baselineSeq = 0, seen = new Set()) {
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  const out = [];
  for (const ev of [...events].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))) {
    try {
      const seq = ev?.seq ?? 0;
      if (!seq || seq <= baselineSeq || seen.has(seq)) continue;
      if (ev.event_name !== "message.assistant") continue;
      const p = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
      if (p.metadata?.message_kind === "commentary") continue;
      const text = replyText(p);
      if (!text) continue;
      seen.add(seq);
      out.push({ seq, text });
    } catch { /* one malformed event never breaks the turn */ }
  }
  return out;
}

const RUNNING_STATES = new Set([
  "running", "active", "working", "in_progress", "in-progress",
  "pending", "queued", "starting", "spawned",
]);

/**
 * Defensive subagents.status -> { known, running }.
 * known=false when the shape is unrecognized (caller must not treat
 * that as "empty"). Never throws, never guesses a count.
 */
export function subagentRunningState(json, rootAgentId = null) {
  try {
    if (!json || typeof json !== "object") return { known: false, running: 0 };
    const r = json.result && typeof json.result === "object" ? json.result : json;
    if (rootAgentId) {
      // subagents.list is global: only this side chat's descendants
      // count. A bare global count proves nothing about this turn.
      const rows = [...(Array.isArray(r.active) ? r.active : []),
        ...(Array.isArray(r.recent) ? r.recent : []),
        ...(Array.isArray(json.agents) ? json.agents : [])];
      if (!Array.isArray(r.active) && !Array.isArray(json.agents)) {
        return { known: false, running: 0 };
      }
      const mine = new Set([rootAgentId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const a of rows) {
          const id = a?.agent_id ?? a?.id;
          const parent = a?.parent_agent_id ?? a?.parentAgentId;
          if (id && parent && mine.has(parent) && !mine.has(id)) {
            mine.add(id); grew = true;
          }
        }
      }
      let running = 0;
      for (const a of rows) {
        const id = a?.agent_id ?? a?.id;
        if (!id || id === rootAgentId || !mine.has(id)) continue;
        const status = String(a?.status ?? a?.state ?? a?.phase ?? "")
          .trim().toLowerCase();
        if (RUNNING_STATES.has(status)) running++;
      }
      return { known: true, running };
    }
    const count = r.active_count ?? json.running ?? json.running_count
      ?? json.active_count ?? json.count;
    if (Number.isInteger(count) && count >= 0) {
      return { known: true, running: count };
    }
    let agents = null;
    if (Array.isArray(r.active)) agents = r.active;
    else if (r.row && typeof r.row === "object") agents = [r.row];
    else if (Array.isArray(json)) agents = json;
    else {
      for (const key of ["agents", "subagents", "items", "results", "workers"]) {
        if (Array.isArray(json[key])) { agents = json[key]; break; }
      }
    }
    if (agents) {
      let running = 0;
      let recognized = agents.length === 0;
      for (const agent of agents) {
        const status = String(agent?.status ?? agent?.state ?? agent?.phase ?? "")
          .trim().toLowerCase();
        if (!status) continue;
        recognized = true;
        if (RUNNING_STATES.has(status)) running++;
      }
      if (recognized) return { known: true, running };
    }
  } catch { /* fall through to unknown */ }
  return { known: false, running: 0 };
}

/**
 * Collect subsequent replies after the first one.
 *
 * deps:
 *   firstReply        text already returned by muse-cli send
 *   baselineSeq       history seq before this turn's final send
 *   fetchHistory()    -> raw history JSON or null (best-effort)
 *   checkSubagents()  -> {known, running}
 *   activity          { lastAt: () => ms, subscribe: (fn) => unsub }
 *                     watch-activity source; every event extends quiet
 *   backgroundEvidence  true when watch/progress showed work in flight
 *   quietMs           quiet after last activity before expiry check
 *   finalQuietMs      extra quiet after status first reads empty
 *   unknownQuietMs    total quiet required when status shape unknown
 *                     and background evidence exists
 *   runningRecheckMs  wait between expiry checks while agents run
 *   deadlineMs        absolute cap timestamp; collection ends there
 *   abortSignal       optional; abort ends collection with collected
 * Returns { text, replies, closedBy } — text is all replies joined.
 */
export async function collectTurnReplies(deps) {
  const {
    firstReply, baselineSeq = 0, fetchHistory, checkSubagents,
    activity, backgroundEvidence: evidenceInput = false,
    quietMs = 10_000, finalQuietMs = 10_000, unknownQuietMs = 120_000,
    runningRecheckMs = 30_000, deadlineMs = Date.now() + 1_800_000,
    abortSignal,
  } = deps;
  const replies = [firstReply];
  // Evidence may be live (watch rows arriving during collection).
  const backgroundEvidence = () => (typeof evidenceInput === "function"
    ? Boolean(evidenceInput()) : Boolean(evidenceInput));
  const seenSeqs = new Set();
  let firstReplySeqMarked = false;
  let lastActivityAt = Math.max(Date.now(), activity?.lastAt?.() ?? 0);
  let emptyObservedAt = null;
  let closedBy = "quiet";

  const ingestHistory = async () => {
    let added = 0;
    try {
      const raw = await fetchHistory();
      if (!raw) return 0;
      for (const reply of extractAssistantReplies(raw, baselineSeq, seenSeqs)) {
        // The first history reply matching send's return is the same
        // message, not a second one. Later identical texts are kept.
        if (!firstReplySeqMarked && reply.text === firstReply.trim()) {
          firstReplySeqMarked = true;
          continue;
        }
        replies.push(reply.text);
        added++;
      }
    } catch { /* history is best-effort; collected replies stand */ }
    return added;
  };

  // Watch activity extends quiet and triggers a history ingest
  // (throttled, in-flight guarded): if a new reply landed, wake the
  // wait immediately instead of sleeping out the recheck deadline.
  let wake = null;
  let ingestInFlight = false;
  let lastIngestAt = 0;
  const unsubscribe = activity?.subscribe?.(() => {
    lastActivityAt = Date.now();
    if (ingestInFlight || Date.now() - lastIngestAt < 1_000) {
      wake?.(false);
      return;
    }
    ingestInFlight = true;
    lastIngestAt = Date.now();
    ingestHistory()
      .then((added) => wake?.(added > 0))
      .catch(() => wake?.(false))
      .finally(() => { ingestInFlight = false; });
  });
  const onAbort = () => wake?.(true);
  abortSignal?.addEventListener?.("abort", onAbort, { once: true });

  // One timer per wait; watch activity extends the target in place
  // instead of waking the loop (no status/history spawn per row).
  const waitUntil = (targetMs) => new Promise((resolve) => {
    let target = targetMs;
    let timer = null;
    const arm = () => {
      const delay = target - Date.now();
      if (delay <= 0 || abortSignal?.aborted) {
        wake = null;
        return resolve();
      }
      // Ref'd on purpose: this wait is the turn's lifeline; unref
      // would let the process exit mid-collection when the watch
      // child has already ended and no spawn is in flight.
      timer = setTimeout(() => { wake = null; resolve(); }, delay);
    };
    wake = (breakWait) => {
      if (timer) clearTimeout(timer);
      if (breakWait || abortSignal?.aborted) {
        wake = null;
        return resolve();
      }
      target = Math.min(
        deadlineMs, Math.max(target, lastActivityAt + quietMs));
      arm();
    };
    arm();
  });

  try {
    // Immediate check: collect anything already written, learn status.
    await ingestHistory();
    for (;;) {
      if (abortSignal?.aborted) { closedBy = "aborted"; break; }
      if (Date.now() >= deadlineMs) { closedBy = "cap"; break; }
      const state = await checkSubagents().catch(
        () => ({ known: false, running: 0 }));
      const now = Date.now();
      if (state.known && state.running > 0) {
        emptyObservedAt = null;
        // Agents still working: stay open. Wake on activity, else
        // re-check at the running deadline (not a polling interval:
        // one timer, reset by every watch event).
        await waitUntil(Math.min(
          deadlineMs,
          Math.max(lastActivityAt + quietMs, now + runningRecheckMs),
        ));
        if (await ingestHistory()) lastActivityAt = Date.now();
        continue;
      }
      if (state.known && state.running === 0) {
        // Known-empty status is strong evidence the turn is done.
        // The final-quiet race (report written moments after status
        // empties) only exists when subagents actually ran this
        // turn; without that evidence close immediately so normal
        // turns gain no latency.
        if (!backgroundEvidence()) {
          // Re-ingest before closing: the status check may have
          // executed after the final report was written while the
          // previous history fetch executed before it.
          if (await ingestHistory()) {
            lastActivityAt = Date.now();
            continue;
          }
          closedBy = "empty-fast";
          break;
        }
        if (emptyObservedAt === null) {
          emptyObservedAt = now;
          // Final quiet: a report can be written moments after the
          // status first reads empty. One last history+status check
          // after it, then close.
          await waitUntil(Math.min(
            deadlineMs,
            Math.max(lastActivityAt + quietMs, now + finalQuietMs),
          ));
          if (await ingestHistory()) {
            lastActivityAt = Date.now();
            emptyObservedAt = null;
            continue;
          }
          const confirm = await checkSubagents().catch(
            () => ({ known: false, running: 0 }));
          if (confirm.known && confirm.running > 0) {
            emptyObservedAt = null;
            continue;
          }
          closedBy = "empty";
          break;
        }
        closedBy = "empty";
        break;
      }
      // Unknown status shape: never close instantly, never hang.
      // Explicit end evidence beats the long unknown quiet: once a
      // later reply (the final report) has been collected and the
      // watch has been quiet for quietMs, close — do not sit out
      // unknownQuietMs after the work visibly finished.
      const requiredQuiet = backgroundEvidence() && replies.length < 2
        ? Math.max(quietMs, unknownQuietMs)
        : quietMs;
      const quietUntil = lastActivityAt + requiredQuiet;
      if (now >= quietUntil) {
        if (await ingestHistory()) {
          lastActivityAt = Date.now();
          continue;
        }
        closedBy = backgroundEvidence() && replies.length < 2 ? "unknown-quiet" : "quiet";
        break;
      }
      await waitUntil(Math.min(deadlineMs, quietUntil));
      if (await ingestHistory()) lastActivityAt = Date.now();
    }
  } finally {
    unsubscribe?.();
    abortSignal?.removeEventListener?.("abort", onAbort);
  }
  // Last chance at the cap/abort: include anything already written.
  if (closedBy === "cap") await ingestHistory();
  return { text: replies.join("\n\n"), replies, closedBy };
}
