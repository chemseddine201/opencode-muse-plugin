// Dispatch acknowledgement for `muse-cli send`.
//
// Measured on the owner's PC (2026-12-28): `send --wait 0` exits 0
// and prints {"sent":true,"stream":2,"note":"fire-and-forget; ..."},
// but the message never lands in the side chat -- new thread or
// existing one, history stays empty and search finds nothing.
// `send --wait 1` delivers: the user message (and usually the reply)
// is in history immediately after, even when the payload note says
// "no assistant reply within 1s". So the payload alone proves
// nothing: a send only counts once this turn's own user message is
// seen in history after the pre-send baseline. One retry with a
// longer wait covers a dispatch that still did not land; after that
// the turn fails fast with the real reason instead of waiting for a
// reply to a message that was never delivered.

import { MuseCliError } from "./muse-process.js";
import { anchorKey } from "./turn-replies.js";
import { logLine } from "./debug.js";

/**
 * Validate a `send` payload. Real shape: {sent:true, stream, note}
 * or {sent:true, stream, reply:{...}}; there is no ok/id field, so
 * an explicit false/error is the only payload-level failure. The
 * summary is safe for the debug log (no message text).
 */
export function validateSendPayload(json, what = "send") {
  const bad = !json || typeof json !== "object"
    || json.sent === false || json.ok === false
    || (typeof json.error === "string" && json.error.trim() !== "");
  const summary = {
    keys: json && typeof json === "object" ? Object.keys(json) : [],
    sent: json?.sent ?? null,
    ok: json?.ok ?? null,
    stream: json?.stream ?? null,
    hasReply: Boolean(json?.reply?.text),
    note: typeof json?.note === "string" ? json.note.slice(0, 120) : null,
  };
  logLine(`[muse-send] ${what} payload ${JSON.stringify(summary)}`);
  if (bad) {
    throw new MuseCliError(
      `muse-cli ${what} reported failure in its JSON payload `
      + `(${JSON.stringify(summary)}); the message was not accepted.`,
      "send_rejected",
    );
  }
  return summary;
}

function eventText(ev) {
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  let best = "";
  for (const c of [p.content, p.display_text, p.text,
    ev?.display_text, ev?.content, ev?.text]) {
    if (typeof c === "string" && c.trim().length > best.trim().length) best = c;
  }
  return best;
}

/**
 * Seq of this turn's user message in raw history, or null. Matches
 * by normalised prefix (same rule as the reply anchor) and, when a
 * baseline is known, only counts messages newer than it, so an
 * identical older message never confirms a new dispatch.
 */
export function findUserMessageSeq(raw, message, baselineSeq = null) {
  const key = anchorKey(message);
  if (!key) return null;
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  for (const ev of [...events].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))) {
    const seq = ev?.seq ?? 0;
    if (ev?.event_name !== "message.user" || !seq) continue;
    if (baselineSeq != null && seq <= baselineSeq) continue;
    const body = anchorKey(eventText(ev));
    if (body && (body.startsWith(key) || key.startsWith(body))) return seq;
  }
  return null;
}

const sleep = (ms, abortSignal) => new Promise((resolve, reject) => {
  if (abortSignal?.aborted) {
    return reject(new MuseCliError(
      "Request aborted while confirming delivery; muse-cli was stopped.",
      "aborted"));
  }
  const timer = setTimeout(resolve, ms);
  abortSignal?.addEventListener?.("abort", () => {
    clearTimeout(timer);
    reject(new MuseCliError(
      "Request aborted while confirming delivery; muse-cli was stopped.",
      "aborted"));
  }, { once: true });
});

/**
 * Poll history until this turn's user message appears.
 * readHistory() -> raw history JSON or null (best-effort);
 * onRaw(raw) lets the caller feed the same read into its event loop
 * so replies/progress in it are not wasted. Returns the seq, or
 * null after the delays are exhausted. History reads themselves
 * take ~1.5-3 s on the owner's PC, so the default schedule
 * (read, +1 s, read, +2 s, read) spans roughly 8-12 s worst case
 * and one read in the normal case.
 */
export async function confirmDelivered({ readHistory, message, baselineSeq,
  delaysMs = [0, 1_000, 2_000], abortSignal, onRaw }) {
  for (const delay of delaysMs) {
    if (delay > 0) await sleep(delay, abortSignal);
    if (abortSignal?.aborted) {
      throw new MuseCliError(
        "Request aborted while confirming delivery; muse-cli was stopped.",
        "aborted");
    }
    const raw = await readHistory();
    if (!raw) continue;
    if (onRaw) { try { onRaw(raw); } catch { /* caller detail only */ } }
    const seq = findUserMessageSeq(raw, message, baselineSeq);
    if (seq != null) return seq;
  }
  return null;
}

export function undeliveredError(threadId, attempts) {
  return new MuseCliError(
    `muse-cli send reported success but the message never appeared `
    + `in ${threadId ? `side chat ${threadId}` : "the main chat"} `
    + `history after ${attempts} dispatch attempt(s), so no reply can `
    + `come. This is the measured --wait 0 failure shape; the plugin `
    + `now dispatches with a short --wait and confirms delivery, so `
    + `check muse-cli auth/status and retry.`,
    "send_undelivered",
  );
}
