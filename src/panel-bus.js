// Panel event bus (panel 0.1.0): append-only NDJSON in the per-user
// config dir. The serve process (OpenCode / Antigravity extend / proxy
// legs all funnel through sendToMuse) appends one small line per
// progress event; the editor extension watches the file with
// fs.watch — event-driven on both sides, no polling, no sockets, no
// extra process. Best-effort: a bus failure never breaks a turn.
// Disable with OPENCODE_MUSE_PLUGIN_PANEL=off. Override the file with
// OPENCODE_MUSE_PLUGIN_PANEL_FILE (tests).

import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appConfigDir } from "./local-config.js";
import { createPanelMapper } from "./panel-events.js";
import { hubPublish } from "./event-hub.js";
import { createHash } from "node:crypto";

const MAX_BUS_BYTES = 1_000_000; // own log rotation, checked per turn

export function panelFilePath(env = process.env) {
  if (env.OPENCODE_MUSE_PLUGIN_PANEL_FILE) {
    return env.OPENCODE_MUSE_PLUGIN_PANEL_FILE;
  }
  return join(appConfigDir(env), "panel-events.ndjson");
}

export function panelEnabled(env = process.env) {
  return env.OPENCODE_MUSE_PLUGIN_PANEL !== "off"
    && env.OPENCODE_MUSE_PLUGIN_PROGRESS !== "off";
}

function publish(file, events) {
  if (!events.length) return;
  // Live copy first (SSE in the standalone server), then the file.
  try { hubPublish(events); } catch { /* panel is display only */ }
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file,
      events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  } catch { /* panel is display only */ }
}

function rotateIfHuge(file) {
  try {
    if (statSync(file).size > MAX_BUS_BYTES) writeFileSync(file, "");
  } catch { /* missing file is fine */ }
}

/** Where a progress event came from, only fields it really has. */
export function originOf(ev) {
  if (!ev || typeof ev !== "object") return { src: "progress" };
  const o = { src: ev.src ?? ev.kind ?? "progress" };
  if (ev.event) o.event = String(ev.event);
  if (ev.seq) o.seq = ev.seq;
  if (ev.at) o.at = ev.at;
  if (ev.agent) o.agent = String(ev.agent);
  if (ev.parentAgent) o.parentAgent = String(ev.parentAgent);
  return o;
}

/**
 * One panel turn: wrap(onProgress) taps the existing progress stream
 * (the consumer still receives every event unchanged), finish(text)
 * closes stages and adds the final-report row, close() is the
 * safety net for error paths. All no-ops when disabled.
 */
/**
 * Group id of a chat: every turn of the same editor chat (the
 * first message, its tool-result continuations, and later
 * "continue" messages alike) belongs to ONE main task in the
 * panel. Derived from the side-chat thread id, hashed so the
 * raw id never lands in the panel file.
 */
export function groupIdFor(options = {}) {
  const chat = options.threadId ?? options.chatId
    ?? (options.useMainChat ? "main" : null);
  if (!chat) return null;
  return "grp-" + createHash("sha256").update(String(chat))
    .digest("hex").slice(0, 16);
}

export function createPanelTurn(options = {}) {
  const env = options.env ?? process.env;
  const turnId = `turn-${Date.now().toString(36)}-`
    + Math.random().toString(36).slice(2, 8);
  const groupId = groupIdFor(options) ?? turnId;
  if (!panelEnabled(env)) {
    return { turnId, groupId, wrap: (fn) => fn,
      finish() {}, close() {}, late() {} };
  }
  const file = panelFilePath(env);
  const mapper = createPanelMapper({ turnId });
  let closed = false;
  let n = 0;
  // Full copy: every event carries a unique id and its publish time;
  // rows and stages also carry where they came from (source, event
  // name, seq, time), exactly as the source gave it, nothing added.
  const stamp = (events, ev) => events.map((e) => ({
    ...e, groupId, eid: `${turnId}:${++n}`, at: Date.now(),
    ...(ev && (e.kind === "row" || e.kind === "stage") ? { origin: originOf(ev) } : {}),
  }));
  rotateIfHuge(file);
  publish(file, stamp(mapper.turnStart(options.panelPrompt ?? "")));
  return {
    turnId, groupId,
    wrap(onProgress) {
      return (ev) => {
        publish(file, stamp(mapper.push(ev), ev));
        if (onProgress) onProgress(ev);
      };
    },
    finish(text) {
      if (closed) return;
      closed = true;
      publish(file, stamp(mapper.finish(text)));
    },
    late(text) {
      publish(file, stamp(mapper.late(text)));
    },
    close(error) {
      if (closed) return;
      closed = true;
      // finish() runs on every success return, so reaching close()
      // unfinished means the turn threw or was interrupted. A
      // cancel (panel button or editor abort) is its own status,
      // never dressed up as a failure.
      const canceled = error?.code === "canceled"
        || error?.code === "aborted" || error?.name === "AbortError";
      publish(file, stamp(canceled
        ? mapper.cancel(String(error?.message ?? "Canceled"))
        : mapper.fail(error
          ? String(error?.message ?? error)
          : "Turn ended without a final report")));
    },
  };
}
