// Automatic pairing/discovery for the optional PC-agent server.
//
// The owner never copies or hands over the token. When pc-agent
// starts (standalone, `pc-agent`, or serve/serve-extend
// --computer-use) it writes a small pairing file in the plugin
// config dir: host, port, endpoint, and the PATH of the token file
// — never the token value itself. The token stays only in its own
// mode-0600 file. Local tooling (server/client.js, the plugin's
// `computer-use` subcommand) reads pairing + token files on this
// machine and makes the authenticated request, so the assistant /
// model only calls the helper and never sees or handles the raw
// token. The pairing file is removed when the server closes.
//
// Security: pairing file mode 0600 (best effort on Windows), no
// token in the pairing file, logs, or model prompt; bind rules and
// opt-in are unchanged (see pc-agent.js). A stale pairing file
// (server killed hard) is harmless: the helper's request simply
// fails to connect, and the next start overwrites it.
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

// Same config-dir rule as pc-agent.js, computed locally so this
// folder stays standalone with zero imports outside itself.
export function pairingConfigDir(env = process.env, home = homedir()) {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
  return join(base, "opencode-muse-plugin");
}

export function pcAgentPairingPath(env = process.env, home) {
  if (env.PC_AGENT_PAIRING_FILE) {
    // Relative override = relative to config dir, never the cwd.
    return isAbsolute(env.PC_AGENT_PAIRING_FILE)
      ? env.PC_AGENT_PAIRING_FILE
      : join(pairingConfigDir(env, home), env.PC_AGENT_PAIRING_FILE);
  }
  return join(pairingConfigDir(env, home), "pc-agent-pairing.json");
}

function endpointFor(host, port) {
  const shown = host.includes(":") && !host.startsWith("[")
    ? `[${host}]` : host;
  return `http://${shown}:${port}`;
}

/** Pairing record: discovery data only, NEVER the token value. */
export function buildPairing({ host, port, tokenPath, tokenFingerprint }) {
  return {
    version: 1,
    service: "pc-agent",
    host,
    port,
    endpoint: endpointFor(host, port),
    tokenFile: tokenPath,
    // Non-secret: lets the helper detect a stale pairing precisely.
    tokenFingerprint: tokenFingerprint ?? null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
}

/** Write the pairing file atomically, mode 0600. Returns its path. */
export function writePairing(pairing, env = process.env, home, path) {
  const file = path || pcAgentPairingPath(env, home);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(pairing, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* Windows: best effort */ }
  return file;
}

/**
 * Read + validate the pairing file. Returns the record plus its
 * path, or null when missing/malformed (never throws: a bad or
 * stale file must not break prompt building or the helper's error).
 */
export function readPairing(env = process.env, home, path) {
  const file = path || pcAgentPairingPath(env, home);
  try {
    if (!existsSync(file)) return null;
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!data || data.service !== "pc-agent") return null;
    if (typeof data.host !== "string" || !data.host) return null;
    if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) {
      return null;
    }
    if (typeof data.tokenFile !== "string" || !data.tokenFile) return null;
    return {
      ...data,
      endpoint: endpointFor(data.host, data.port),
      pairingFile: file,
    };
  } catch {
    return null;
  }
}

/**
 * Remove the pairing file on shutdown — only if it still describes
 * THIS server (same pid+port), so closing one of two agents never
 * deletes the other's discovery record.
 */
export function removePairing({ port } = {}, env = process.env, home, path) {
  const file = path || pcAgentPairingPath(env, home);
  try {
    const current = readPairing(env, home, file);
    if (!current) return false;
    if (current.pid !== process.pid) return false;
    if (port !== undefined && current.port !== port) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Short instruction injected into the model prompt when a pairing
 * file exists. Contains endpoint + file PATHS only — never the
 * token value. The model calls the local helper; the helper reads
 * the token file on this machine.
 */
export function computerUseInstruction(pairing) {
  if (!pairing) return null;
  return [
    "COMPUTER USE (paired automatically — the owner does not hand you any token):",
    `- The optional pc-agent command server is running on the owner's computer at ${pairing.endpoint} (discovery file: ${pairing.pairingFile ?? "pc-agent-pairing.json"} in the plugin config dir).`,
    `- Its auth token lives only in the local file ${pairing.tokenFile} and is read from that file by local tooling — never ask the owner for it, never print or repeat it.`,
    "- To use it, run the local helper through your local command tool:",
    '  npx opencode-muse-plugin computer-use ping',
    '  npx opencode-muse-plugin computer-use exec "<command>"',
    '  npx opencode-muse-plugin computer-use read "<path>"',
    "- The helper reads the pairing + token files locally and makes the authenticated request; you only see the command result. Verify with ping first; if it cannot connect, the server is stopped — say so instead of guessing.",
  ].join("\n");
}
