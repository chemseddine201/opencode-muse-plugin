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

/**
 * One panel turn: wrap(onProgress) taps the existing progress stream
 * (the consumer still receives every event unchanged), finish(text)
 * closes stages and adds the final-report row, close() is the
 * safety net for error paths. All no-ops when disabled.
 */
export function createPanelTurn(options = {}) {
  const env = options.env ?? process.env;
  if (!panelEnabled(env)) {
    return { wrap: (fn) => fn, finish() {}, close() {}, late() {} };
  }
  const file = panelFilePath(env);
  const turnId = `turn-${Date.now().toString(36)}-`
    + Math.random().toString(36).slice(2, 8);
  const mapper = createPanelMapper({ turnId });
  let closed = false;
  rotateIfHuge(file);
  publish(file, mapper.turnStart());
  return {
    wrap(onProgress) {
      return (ev) => {
        publish(file, mapper.push(ev));
        if (onProgress) onProgress(ev);
      };
    },
    finish(text) {
      if (closed) return;
      closed = true;
      publish(file, mapper.finish(text));
    },
    late(text) {
      publish(file, mapper.late(text));
    },
    close(error) {
      if (closed) return;
      closed = true;
      // finish() runs on every success return, so reaching close()
      // unfinished means the turn threw or was interrupted.
      publish(file, mapper.fail(error
        ? String(error?.message ?? error)
        : "Turn ended without a final report"));
    },
  };
}
