#!/usr/bin/env node
// Local computer-use client helper for the optional PC-agent server.
//
// The assistant/model calls THIS helper; it never sees the token.
// The helper runs on the owner's machine (or a private-network host
// with the same config dir), reads the pairing file written at
// pc-agent startup plus the token file it points to, and makes the
// authenticated /ping, /exec, or /read request. The token is used
// only as the x-token header and is never printed.
//
// Usage:
//   node client.js ping
//   node client.js exec "<command>"
//   node client.js read "<path>"
// Same through the plugin: npx opencode-muse-plugin computer-use ...
// Exit codes: 0 ok, 1 request/command failed, 2 usage/no pairing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isPrivateBindHost, pcAgentTokenPath } from "./pc-agent.js";
import { pcAgentPairingPath, readPairing } from "./pairing.js";

/**
 * Canonical cached locations (Node/JS only — no Python anywhere in
 * the user path). Token always lives at ONE fixed per-user path,
 * pairing next to it; status works even while the server is stopped
 * so nobody ever searches for the token. Fingerprint only, never
 * the token value.
 */
export function computerUseStatus(env = process.env, home, overrides = {}) {
  const tokenPath = overrides.tokenPath || pcAgentTokenPath(env, home);
  const pairingPath = overrides.pairingPath
    || pcAgentPairingPath(env, home);
  let fingerprint = null;
  try {
    const token = readFileSync(tokenPath, "utf8").trim();
    if (token) {
      fingerprint = createHash("sha256").update(token)
        .digest("hex").slice(0, 12);
    }
  } catch { /* not generated yet */ }
  const pairing = readPairing(env, home, pairingPath);
  return {
    tokenPath,
    tokenExists: fingerprint !== null,
    tokenFingerprint: fingerprint,
    pairingPath,
    pairing: pairing ? {
      endpoint: pairing.endpoint,
      host: pairing.host,
      port: pairing.port,
      pid: pairing.pid ?? null,
      startedAt: pairing.startedAt ?? null,
      tokenFile: pairing.tokenFile,
      fingerprintMatches: pairing.tokenFingerprint
        ? pairing.tokenFingerprint === fingerprint : null,
    } : null,
  };
}

export const COMPUTER_USE_HELP = `Usage: computer-use <status|token-path|ping|exec|read> [args]

Local helper for the paired pc-agent server (opt-in, see
server/README.md). Reads the pairing + token files from the plugin
config dir on this machine; the token is never printed and the
owner never has to hand it to the assistant.

  computer-use status          Canonical token/pairing paths +
                               fingerprint (never the token value);
                               works while the server is stopped.
  computer-use token-path      Print only the fixed token file path.
  computer-use ping            Check the paired server answers.
  computer-use exec "<cmd>"    Run a command on the paired computer.
  computer-use read "<path>"   Read a UTF-8 file from it.

Start the server first, e.g.:
  npx opencode-muse-plugin serve-extend --computer-use`;

async function request(pairing, token, path, body, fetchImpl) {
  const res = await fetchImpl(`${pairing.endpoint}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "x-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * Run one helper command. Returns an exit code; prints only the
 * result (never the token). Injectable env/home/fetch/stdout for
 * tests.
 */
export async function runComputerUse(argv = [], overrides = {}) {
  const env = overrides.env ?? process.env;
  const out = overrides.stdout ?? ((line) => console.log(line));
  const err = overrides.stderr ?? ((line) => console.error(line));
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    out(COMPUTER_USE_HELP);
    return command ? 0 : 2;
  }
  if (command === "status" || command === "token-path") {
    const status = computerUseStatus(env, overrides.home, overrides);
    out(command === "token-path"
      ? status.tokenPath : JSON.stringify(status, null, 2));
    return 0;
  }
  if (!["ping", "exec", "read"].includes(command)) {
    err(`Unknown computer-use command: ${command} (try --help)`);
    return 2;
  }
  const arg = rest.join(" ").trim();
  if ((command === "exec" || command === "read") && !arg) {
    err(`computer-use ${command} requires ${command === "exec" ? "a command" : "a path"}`);
    return 2;
  }
  const fetchImpl = overrides.fetchImpl ?? fetch;
  // One attempt = fresh pairing + token read. On 403 we re-read both
  // and retry once automatically: a restarted/rotated server writes
  // new files, so the owner never has to hand over a token.
  const attempt = async () => {
    const pairing = readPairing(env, overrides.home, overrides.pairingPath);
    if (!pairing) return { error: "no-pairing" };
    if (!isPrivateBindHost(pairing.host)) return { error: "bad-host", pairing };
    let token;
    try { token = readFileSync(pairing.tokenFile, "utf8").trim(); }
    catch { return { error: "no-token-file", pairing }; }
    if (!token) return { error: "empty-token", pairing };
    const fingerprint = createHash("sha256").update(token)
      .digest("hex").slice(0, 12);
    const stalePairing = pairing.tokenFingerprint
      && pairing.tokenFingerprint !== fingerprint;
    try {
      const result = command === "ping"
        ? await request(pairing, token, "/ping", undefined, fetchImpl)
        : command === "exec"
          ? await request(pairing, token, "/exec", { cmd: arg }, fetchImpl)
          : await request(pairing, token, "/read", { path: arg }, fetchImpl);
      return { pairing, stalePairing, ...result };
    } catch (e) {
      return { error: "unreachable", pairing, cause: e };
    }
  };
  let result = await attempt();
  if (result.status === 403) result = await attempt(); // fresh files, once
  if (result.error === "no-pairing") {
    err("No pc-agent pairing file found at "
      + `${overrides.pairingPath || pcAgentPairingPath(env, overrides.home)}. `
      + "Start it first: npx opencode-muse-plugin serve-extend --computer-use");
    return 2;
  }
  if (result.error === "bad-host") {
    err(`Refusing pairing endpoint ${result.pairing.endpoint}: host is not `
      + "loopback/private/Tailscale. Restart pc-agent to rewrite pairing.");
    return 2;
  }
  if (result.error === "no-token-file" || result.error === "empty-token") {
    err(`Token file ${result.pairing.tokenFile} `
      + (result.error === "empty-token" ? "is empty" : "cannot be read")
      + ". Restart pc-agent so pairing and token are written together.");
    return 2;
  }
  if (result.error === "unreachable") {
    err(`Pairing points to ${result.pairing.endpoint} `
      + `(pid ${result.pairing.pid ?? "?"}, started `
      + `${result.pairing.startedAt ?? "?"}) but nothing answers there `
      + `(${result.cause?.message ?? result.cause}): stale pairing / `
      + "server stopped. Restart serve --computer-use; pairing rewrites itself.");
    return 1;
  }
  const pairing = result.pairing;
  if (result.status !== 200) {
    err(`pc-agent ${command} failed: HTTP ${result.status} `
      + `${JSON.stringify(result.json ?? {})}`
      + (result.status === 403
        ? (result.stalePairing
          ? " — pairing fingerprint does not match the token file: a "
            + "different/older pc-agent is answering on that port. Stop it "
            + "or restart serve --computer-use (no token to copy)."
          : " — token file and server still disagree after a fresh "
            + "re-read; restart serve --computer-use (no token to copy).")
        : ""));
    return 1;
  }
  if (command === "ping") {
    out(JSON.stringify({ ok: true, endpoint: pairing.endpoint }));
    return 0;
  }
  if (command === "read") {
    out(result.json.content ?? "");
    return 0;
  }
  // exec: pass stdout/stderr through, exit with the command's code.
  if (result.json.stdout) out(String(result.json.stdout).replace(/\n$/, ""));
  if (result.json.stderr) err(String(result.json.stderr).replace(/\n$/, ""));
  return Number.isInteger(result.json.code) ? result.json.code : 1;
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = await runComputerUse(process.argv.slice(2));
}
