// Late replies (instant loop): a report written after the turn closed.
//
// With agent state unknown, the instant loop closes after a short quiet
// period. If background work was seen, a final report may still come
// later (the 2026-12-27 incident: 84 s gap). Rather than holding the
// editor turn open for minutes, the same watch stays open for a bounded
// window after close:
//   - a new reply in that side chat goes to the panel at once, and
//   - is shown at the start of the next turn of the same chat, as a
//     progress frame that says plainly it arrived after the last reply.
// The window ends early when a new turn starts on the same side chat.
// Reads in this window happen on watch rows, plus one history read per
// 30 s of silence. OPENCODE_MUSE_PLUGIN_LATE_WINDOW_SECONDS=0 turns it off.

import { logLine } from "./debug.js";
import { scanTurnHistory } from "./turn-replies.js";

const active = new Map(); // threadKey -> { stop }
const queued = new Map(); // threadKey -> [text]

const keyOf = (threadId) => threadId ?? "main";

export function _resetLateReplies() {
  for (const a of active.values()) a.stop();
  active.clear();
  queued.clear();
}

/** Stop the late window of a side chat (a new turn takes over). */
export function stopLateReplies(threadId) {
  const a = active.get(keyOf(threadId));
  if (a) a.stop();
}

/** Late replies waiting for the next turn of this side chat (consumed). */
export function takeLateReplies(threadId) {
  const list = queued.get(keyOf(threadId)) ?? [];
  queued.delete(keyOf(threadId));
  return list;
}

/**
 * Keep the turn's watch for lateWindowMs. Returns true when the source
 * was taken over (the caller must not stop it).
 */
export function handOffLateReplies({ opts, threadId, source, handlers,
  replyState, panel, onLate }) {
  const windowMs = opts.lateWindowMs ?? 0;
  if (!(windowMs > 0) || !source || !handlers) return false;
  const key = keyOf(threadId);
  active.get(key)?.stop();
  let stopped = false;
  // Never keeps the process alive on its own.
  const timer = setTimeout(() => entry.stop(), windowMs);
  timer.unref?.();
  const entry = {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      source.stop();
      if (active.get(key) === entry) active.delete(key);
    },
  };
  active.set(key, entry);
  handlers.row = () => {};
  handlers.history = (raw) => {
    if (stopped) return;
    const { replies } = scanTurnHistory(raw, replyState);
    for (const r of replies) {
      const list = queued.get(key) ?? [];
      list.push(r.text);
      queued.set(key, list);
      try { panel.late(r.text); } catch { /* panel is display only */ }
      try { onLate?.(threadId, r.text); } catch { /* never breaks */ }
      logLine(`[muse-turn] late reply collected thread=${threadId ?? "main"} chars=${r.text.length}`);
    }
  };
  source.setSilenceBase?.(opts.lateReadMs ?? 30_000);
  return true;
}
