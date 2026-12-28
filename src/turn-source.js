// Live sources of one instant turn: one `muse-cli watch` subscription
// plus one coalesced history reader. Event-driven:
//   - every watch row is handed to onRow the moment it is parsed
//   - rows that mean "the thread changed" (any row except reply token
//     streaming) trigger one history read at once: no 5 s throttle,
//     one read in flight, one trailing read queued behind it
//   - a reply-done row (delta.message_done) also triggers a read at once
// Fallback only while the watch is silent: muse-cli documents that a
// side chat's replies may never arrive live, so if no row arrives for
// a while the reader reads history on a backoff (2 s for the first
// 30 s of silence, then 5 s, then 10 s after 2 min). Any watch row resets
// it. This is the same kind of read `muse-cli send --wait` did once a
// second; Phase 0 probe P3 shows whether it ever runs.
// Every failure is swallowed: a dead watch or a failed read degrades
// detail, never the turn.

import { spawn } from "node:child_process";
import { createLineSplitter } from "./progress-events.js";
import { parseJsonOutput, runOnce, spawnSpec } from "./muse-process.js";

/** Raw side-chat history JSON, or null. Best-effort, never throws. */
export async function readRawHistory(opts, threadId, abortSignal, counters, limit = 30) {
  if (counters) counters.historyReads = (counters.historyReads ?? 0) + 1;
  try {
    const res = await runOnce({
      command: opts.command,
      args: ["history", ...(threadId ? ["--thread", threadId] : []),
        "--raw", "--limit", String(limit)],
      timeoutMs: 30_000, abortSignal, env: opts.env, spawnImpl: opts._spawn,
    });
    return parseJsonOutput(res, "history");
  } catch {
    return null;
  }
}

const TOKEN_ROWS = new Set(["delta.text_append", "chat.stream"]);

/** Backoff for silence reads: ms of silence -> next read delay. */
export function silenceDelay(silentMs, base = 2_000) {
  if (silentMs < 30_000) return base;
  if (silentMs < 120_000) return Math.max(base, 5_000);
  return Math.max(base, 10_000);
}

/**
 * createTurnSource({ opts, threadId, abortSignal, counters,
 *   onRow(row, line), onHistory(raw, reason), silenceBaseMs })
 * Returns { read(reason), startFallback(), stopFallback(), stop() }.
 */
export function createTurnSource({ opts, threadId, abortSignal, counters,
  onRow = () => {}, onHistory = () => {}, silenceBaseMs = 2_000 }) {
  let stopped = false;
  let inFlight = false;
  let pending = null;
  let lastRowAt = Date.now();
  let fallbackOn = false;
  let fallbackTimer = null;
  let started = 0;
  let completed = 0;
  const waiters = []; // { target, resolve }

  const read = (reason = "event") => {
    if (stopped) return;
    if (inFlight) { pending = reason; return; }
    inFlight = true;
    const mine = ++started;
    readRawHistory(opts, threadId, abortSignal, counters)
      .then((raw) => { if (raw && !stopped) onHistory(raw, reason); })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        completed = mine;
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (completed >= waiters[i].target) waiters.splice(i, 1)[0].resolve();
        }
        if (pending && !stopped) {
          const next = pending;
          pending = null;
          read(next);
        } else armFallback();
      });
  };

  const armFallback = () => {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
    if (!fallbackOn || stopped) return;
    const silent = Date.now() - lastRowAt;
    const delay = silenceDelay(silent, silenceBaseMs);
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (stopped || !fallbackOn) return;
      if (Date.now() - lastRowAt >= silenceBaseMs) {
        if (counters) counters.fallbackReads = (counters.fallbackReads ?? 0) + 1;
        read("silence");
      } else armFallback();
    }, delay);
    // The turn's own wait keeps the process alive; this timer never does.
    fallbackTimer.unref?.();
  };

  const splitter = createLineSplitter((line) => {
    if (counters) counters.watchRows++;
    lastRowAt = Date.now();
    let row = null;
    try { row = JSON.parse(line); } catch { return; }
    if (!row || typeof row !== "object") return;
    try { onRow(row, line); } catch { /* a row never breaks a turn */ }
    const event = String(row.event ?? "");
    if (!TOKEN_ROWS.has(event)) read(event === "delta.message_done" ? "message-done" : "row");
    else armFallback();
  });

  let child = null;
  try {
    const spec = spawnSpec(opts.command, [
      "watch", ...(threadId ? ["--thread", threadId] : []),
      "--timeout", String(opts.timeoutSeconds), "--n", "1000000", "--all",
    ]);
    if (counters) counters.watchSpawns++;
    child = (opts._spawn ?? spawn)(spec.file, spec.args, {
      shell: false, windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d) => splitter.push(String(d)));
    child.stderr?.on("data", () => {}); // drain; never log bodies
    child.on("error", () => { if (counters) counters.watchErrors++; });
    child.on("close", () => {
      splitter.flush();
      if (!stopped && counters) counters.watchEndedEarly++;
    });
  } catch { if (counters) counters.watchErrors++; }

  return {
    read,
    /** Resolves after a history read that started after this call. */
    readFresh() {
      if (stopped) return Promise.resolve();
      const target = started + (inFlight ? 2 : 1);
      const p = new Promise((resolve) => waiters.push({ target, resolve }));
      read("fresh");
      return p;
    },
    /** Turn the silence fallback on (after the message is sent). */
    startFallback() { fallbackOn = true; armFallback(); },
    stopFallback() {
      fallbackOn = false;
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
    },
    lastRowAt: () => lastRowAt,
    /** Slower silence reads (late-reply window). */
    setSilenceBase(ms) { silenceBaseMs = ms; fallbackOn = true; armFallback(); },
    stop() {
      stopped = true;
      for (const w of waiters.splice(0)) w.resolve();
      fallbackOn = false;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      try { child?.kill(); } catch { /* already gone */ }
    },
  };
}
