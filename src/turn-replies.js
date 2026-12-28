// Which history events are this turn's replies (instant loop).
//
// Same rules as `muse-cli send` (cli.py is_reply), with one deliberate
// difference kept from the 0.9.2 collector:
//   - message.assistant only, newer than this turn's anchor
//   - commentary is progress, not a reply
//   - a message still being written has no `status` yet and its text is
//     cut short: it is not a reply until `status` is set ("writing")
//   - difference: push-classified messages (reply_to_message_id pointing
//     at themselves) DO count; the 2026-12-27 incident's final report
//     had that shape and muse-cli's own rule dropped it.
// Anchor: this turn's own user message, found by its text, so a late
// "OK" to an earlier chunk or another client's traffic before it is
// never taken for this turn's reply. Until the anchor is seen, the
// pre-send baseline seq is the floor; with neither, nothing counts.

function text(p) {
  let best = "";
  for (const c of [p?.content, p?.display_text, p?.text]) {
    if (typeof c === "string" && c.trim().length > best.trim().length) best = c;
  }
  return best.trim();
}

/** First characters of a message, normalised for anchor matching. */
export function anchorKey(message, length = 120) {
  return String(message ?? "").replace(/\s+/g, " ").trim().slice(0, length);
}

/**
 * Scan raw history. state (mutated): { baselineSeq, anchorSeq, anchorKey,
 * seen:Set, writingSeqs:Set }. Returns { replies:[{seq,text}],
 * writing:boolean, newestSeq }.
 */
export function scanTurnHistory(raw, state) {
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  const sorted = [...events].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0));
  let newestSeq = 0;
  if (state.anchorSeq == null && state.anchorKey) {
    for (const ev of sorted) {
      const seq = ev?.seq ?? 0;
      if (ev?.event_name !== "message.user") continue;
      if (state.baselineSeq != null && seq <= state.baselineSeq) continue;
      const body = anchorKey(text(ev.payload ?? ev));
      if (body && (body.startsWith(state.anchorKey) || state.anchorKey.startsWith(body))) {
        state.anchorSeq = seq;
        break;
      }
    }
  }
  const floor = state.anchorSeq ?? state.baselineSeq;
  const replies = [];
  let writing = false;
  for (const ev of sorted) {
    try {
      const seq = ev?.seq ?? 0;
      newestSeq = Math.max(newestSeq, seq);
      if (floor == null || !seq || seq <= floor) continue;
      if (ev.event_name !== "message.assistant") continue;
      const p = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
      if (p.metadata?.message_kind === "commentary") continue;
      const body = text(p);
      if (!body) continue;
      if (!p.status) { writing = true; state.writingSeqs?.add(seq); continue; }
      if (state.seen.has(seq)) continue;
      state.seen.add(seq);
      replies.push({ seq, text: body });
    } catch { /* one malformed event never breaks the turn */ }
  }
  return { replies, writing, newestSeq };
}
