// Muse Panel live channel (0.7.0): SSE from the standalone server.
//
// The plugin server (run outside the editor, never started or stopped
// by this extension) serves the panel events it publishes at
//   GET http://127.0.0.1:<port>/v1/muse/events
// with the same bearer token it already uses for /v1 (read from the
// user's config dir). Each event arrives the moment it is published.
// No timers and no polling: a dropped or refused connection is retried
// only when the events file changes (a turn is running), which the
// extension already watches. The file stays the durable record; this
// is only the fast path, and the panel works without it.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function configDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode-muse-plugin");
}

/** The proxy bearer token, or null (env first, then the token file). */
function readToken(env = process.env) {
  if (env.OPENCODE_MUSE_PLUGIN_TOKEN) return env.OPENCODE_MUSE_PLUGIN_TOKEN;
  try {
    const t = fs.readFileSync(path.join(configDir(env), "token"), "utf8").trim();
    return t || null;
  } catch { return null; }
}

/** Port the running server announced (server.json), env, or default. */
function serverPort(env = process.env, fallback = 8787) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(configDir(env), "server.json"), "utf8"));
    if (Number.isInteger(info?.port) && info.port > 0) return info.port;
  } catch { /* not running yet, or an older plugin */ }
  const n = Number(env.OPENCODE_MUSE_PLUGIN_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/**
 * createLiveClient({ port, onEvent, onState, env, request }) ->
 * { connect(), poke(), close(), state() }. onEvent gets parsed events.
 * state: "idle" | "connecting" | "live" | "down".
 */
function createLiveClient({ port = null, onEvent, onState = () => {},
  env = process.env, request = http.request } = {}) {
  let req = null;
  let status = "idle";
  let lastEid = null;
  let closed = false;
  const set = (s) => { if (status !== s) { status = s; try { onState(s); } catch {} } };

  const connect = () => {
    if (closed || status === "connecting" || status === "live") return;
    const token = readToken(env);
    if (!token) { set("down"); return; }
    set("connecting");
    try {
      req = request({ host: "127.0.0.1", port: port ?? serverPort(env),
        path: "/v1/muse/events",
        method: "GET", headers: { authorization: `Bearer ${token}`,
          accept: "text/event-stream",
          ...(lastEid ? { "last-event-id": lastEid } : {}) } }, (res) => {
        if (res.statusCode !== 200) { res.resume(); set("down"); return; }
        set("live");
        res.setEncoding("utf8");
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let data = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("data:")) data += line.slice(5).trim();
              else if (line.startsWith("id:")) lastEid = line.slice(3).trim();
            }
            if (!data) continue;
            try { onEvent(JSON.parse(data)); } catch { /* one bad frame only */ }
          }
        });
        res.on("end", () => set("down"));
        res.on("close", () => set("down"));
      });
      req.on("error", () => set("down"));
      req.end();
    } catch { set("down"); }
  };

  /** POST /v1/muse/cancel: abort the real running turn.
   * Resolves the number of turns the server aborted (0 = none
   * running there, or server unreachable -- never faked). */
  const cancel = (id) => new Promise((resolve) => {
    const token = readToken(env);
    if (!token || !id) return resolve(0);
    try {
      const body = JSON.stringify({ id });
      const r = request({ host: "127.0.0.1",
        port: port ?? serverPort(env), path: "/v1/muse/cancel",
        method: "POST",
        headers: { authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body) } }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => {
          try { resolve(JSON.parse(data).canceled ?? 0); }
          catch { resolve(0); }
        });
      });
      r.on("error", () => resolve(0));
      r.end(body);
    } catch { resolve(0); }
  });

  return {
    connect,
    cancel,
    /** Something happened (file changed): reconnect if not live. */
    poke() { if (status === "down" || status === "idle") connect(); },
    close() { closed = true; try { req?.destroy(); } catch {} set("idle"); },
    state: () => status,
  };
}

module.exports = { createLiveClient, readToken, configDir, serverPort };
