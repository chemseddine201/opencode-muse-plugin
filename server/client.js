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
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isPrivateBindHost } from "./pc-agent.js";
import { pcAgentPairingPath, readPairing } from "./pairing.js";

export const COMPUTER_USE_HELP = `Usage: computer-use <ping|exec|read> [args]

Local helper for the paired pc-agent server (opt-in, see
server/README.md). Reads the pairing + token files from the plugin
config dir on this machine; the token is never printed and the
owner never has to hand it to the assistant.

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
  if (!["ping", "exec", "read"].includes(command)) {
    err(`Unknown computer-use command: ${command} (try --help)`);
    return 2;
  }
  const arg = rest.join(" ").trim();
  if ((command === "exec" || command === "read") && !arg) {
    err(`computer-use ${command} requires ${command === "exec" ? "a command" : "a path"}`);
    return 2;
  }
  const pairing = readPairing(env, overrides.home, overrides.pairingPath);
  if (!pairing) {
    err("No pc-agent pairing file found at "
      + `${overrides.pairingPath || pcAgentPairingPath(env, overrides.home)}. `
      + "Start it first: npx opencode-muse-plugin serve-extend --computer-use");
    return 2;
  }
  if (!isPrivateBindHost(pairing.host)) {
    err(`Refusing pairing endpoint ${pairing.endpoint}: host is not `
      + "loopback/private/Tailscale. Restart pc-agent to rewrite pairing.");
    return 2;
  }
  let token;
  try {
    token = readFileSync(pairing.tokenFile, "utf8").trim();
  } catch {
    err(`Cannot read token file ${pairing.tokenFile}. `
      + "Restart pc-agent so pairing and token are written together.");
    return 2;
  }
  if (!token) {
    err(`Token file ${pairing.tokenFile} is empty. Restart pc-agent.`);
    return 2;
  }
  const fetchImpl = overrides.fetchImpl ?? fetch;
  let result;
  try {
    result = command === "ping"
      ? await request(pairing, token, "/ping", undefined, fetchImpl)
      : command === "exec"
        ? await request(pairing, token, "/exec", { cmd: arg }, fetchImpl)
        : await request(pairing, token, "/read", { path: arg }, fetchImpl);
  } catch (e) {
    err(`Cannot reach pc-agent at ${pairing.endpoint} (${e?.message ?? e}). `
      + "Is serve --computer-use still running?");
    return 1;
  }
  if (result.status !== 200) {
    err(`pc-agent ${command} failed: HTTP ${result.status} `
      + `${JSON.stringify(result.json ?? {})}`);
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
