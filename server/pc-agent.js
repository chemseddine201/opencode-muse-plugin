// Optional PC-agent server (unreleased branch) — OPT-IN ONLY.
// Standalone: this folder can be downloaded on its own and run with
// `node index.js` (Node >= 18, zero dependencies). The plugin CLI
// `opencode-muse-plugin pc-agent` re-exports this same module.
//
// Security: token = full RCE as your user. Host/port automatic
// (Tailscale else loopback, 8790+); explicit --host is private-only,
// never 0.0.0.0/public. Never port-forward; Tailscale/VPN/LAN only.
// - Token: 32 random bytes generated per install, stored mode 0600
//   in the plugin config dir, compared timing-safe (SHA-256 digests).
//   Only a short fingerprint is ever printed. Rotate with
//   --rotate-token or POST /rotate if it may have leaked.
// - Every command is logged visibly in this terminal (timestamp,
//   remote address, command). Ctrl+C stops the server immediately.
// - Body/output/timeout/concurrency caps; auth failures are
//   rate-limited; no CORS headers; JSON only.
// This is a generic refactor of the authors' private muse-server.js:
// no personal token, paths, IPs, or hostnames are baked in.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPairing, removePairing, writePairing } from "./pairing.js";

export {
  buildPairing, computerUseInstruction, pcAgentPairingPath, readPairing,
  removePairing, writePairing,
} from "./pairing.js";

export const PC_AGENT_DEFAULT_PORT = 8790;
export const PC_AGENT_PORT_ATTEMPTS = 10; // 8790..8799 when automatic
const MAX_BODY_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CONCURRENT = 4;
const AUTH_FAIL_LIMIT = 10;
const AUTH_FAIL_WINDOW_MS = 60_000;

// Same location the plugin has always used, computed locally so this
// folder has no imports outside itself. Override with the
// PC_AGENT_TOKEN_FILE env var or the --token-file CLI flag.
export function appConfigDir(env = process.env, home = homedir()) {
  // Path-independent: a relative XDG_CONFIG_HOME is ignored (per XDG
  // spec) so the token location never depends on the startup cwd.
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
  return join(base, "opencode-muse-plugin");
}

// Relative overrides resolve against the per-user config dir, never
// the cwd: starting from any folder finds the same token/pairing.
export function resolveConfigPath(path, env = process.env, home) {
  return isAbsolute(path) ? path : join(appConfigDir(env, home), path);
}

export function pcAgentTokenPath(env = process.env, home) {
  if (env.PC_AGENT_TOKEN_FILE) {
    return resolveConfigPath(env.PC_AGENT_TOKEN_FILE, env, home);
  }
  return join(appConfigDir(env, home), "pc-agent-token");
}

function writeTokenAtomic(path, token) {
  try {
    // dirname, not join(path, ".."): correct for bare/relative token
    // paths and Windows drive paths alike.
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, token + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    throw new Error(
      `Cannot write pc-agent token file "${path}": ${e?.message ?? e}. `
      + "Check the folder exists and is writable, or pass --token-file <path>.",
    );
  }
  try { chmodSync(path, 0o600); } catch { /* Windows: best effort */ }
}

function readTokenFile(path) {
  try {
    const value = readFileSync(path, "utf8").trim();
    return value.length >= 32 ? value : null;
  } catch { return null; }
}

// Legacy token locations (pre-pairing muse-server kept
// `.pc-agent-token` beside itself / in the config dir). Reused,
// never silently rotated, so old clients keep working.
export function legacyTokenPaths(env = process.env, home = homedir()) {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return [
    join(appConfigDir(env, home), ".pc-agent-token"),
    join(home, ".pc-agent-token"),
    join(moduleDir, ".pc-agent-token"),
    join(moduleDir, "..", ".pc-agent-token"),
  ];
}

/** Existing (or legacy) token, else generate+store a fresh one. */
export function ensurePcAgentToken(env = process.env, home, tokenPath) {
  const path = tokenPath
    ? resolveConfigPath(tokenPath, env, home)
    : pcAgentTokenPath(env, home);
  const existing = readTokenFile(path);
  if (existing) return { token: existing, path, created: false };
  for (const legacy of legacyTokenPaths(env, home)) {
    if (legacy === path) continue;
    const value = readTokenFile(legacy);
    if (value) {
      writeTokenAtomic(path, value); // migrate: same token, new home
      return { token: value, path, created: false, migratedFrom: legacy };
    }
  }
  const token = randomBytes(32).toString("hex");
  writeTokenAtomic(path, token);
  return { token, path, created: true };
}

export function rotatePcAgentToken(env = process.env, home, tokenPath) {
  const path = tokenPath
    ? resolveConfigPath(tokenPath, env, home)
    : pcAgentTokenPath(env, home);
  const token = randomBytes(32).toString("hex");
  writeTokenAtomic(path, token);
  return { token, path, created: true };
}

/** Short non-secret fingerprint for display (never the token). */
export function tokenFingerprint(token) {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 12);
}

function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || !provided) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Only loopback / RFC1918 / link-local / Tailscale CGNAT binds.
 * 0.0.0.0, ::, public IPs and arbitrary hostnames are refused so
 * the server cannot be exposed to the internet by a typo.
 */
export function isPrivateBindHost(host) {
  if (host === "localhost" || host === "::1") return true;
  const version = isIP(host);
  if (!version) return false;
  if (version === 6) {
    const h = host.toLowerCase();
    return h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd");
  }
  const [a, b] = host.split(".").map(Number);
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
  return false;
}

/**
 * Automatic bind host for plain `node index.js`: prefer a Tailscale
 * CGNAT address (100.64.0.0/10) so the Muse on your private network
 * can reach it with zero flags; otherwise loopback. Public and LAN
 * addresses are never auto-selected. Explicit --host still overrides.
 */
export function detectPcAgentHost(interfaces = networkInterfaces()) {
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      const [a, b] = String(entry.address).split(".").map(Number);
      if (a === 100 && b >= 64 && b <= 127) return entry.address;
    }
  }
  return "127.0.0.1";
}

function shellSpec(cmd, platform = process.platform) {
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", cmd],
    };
  }
  return { file: "/bin/sh", args: ["-c", cmd] };
}

function runCommand(cmd, timeoutMs, spawnImpl = spawn) {
  return new Promise((resolve) => {
    const spec = shellSpec(cmd);
    let child;
    try {
      child = spawnImpl(spec.file, spec.args, {
        shell: false, windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ code: 1, stdout: "", stderr: String(e?.message ?? e) });
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const append = (current, chunk) =>
      (current + chunk).slice(0, MAX_OUTPUT_BYTES);
    const killTree = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"],
            { shell: false, windowsHide: true, stdio: "ignore" });
          tk.on("error", () => { try { child.kill(); } catch {} });
        } else if (child.pid) {
          try { process.kill(-child.pid, "SIGTERM"); }
          catch { try { child.kill("SIGTERM"); } catch {} }
          setTimeout(() => {
            try { process.kill(-child.pid, "SIGKILL"); }
            catch { try { child.kill("SIGKILL"); } catch {} }
          }, 2000).unref?.();
        }
      } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree();
      resolve({ code: 124, stdout, stderr: stderr + "\n[pc-agent: timed out]" });
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout = append(stdout, d); });
    child.stderr?.on("data", (d) => { stderr = append(stderr, d); });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + String(e?.message ?? e) });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Start the optional PC-agent server.
 * options: { host, port, env, home, log, _spawn, _interfaces }.
 * Host/port are automatic when omitted: host auto-detects Tailscale
 * else loopback (detectPcAgentHost), port starts at 8790 and falls
 * forward to the next free port. Explicit host/port are exact and
 * host must pass isPrivateBindHost. Returns { server, host, port,
 * hostAuto, portAuto, tokenPath, fingerprint, close }.
 */
export async function startPcAgent(options = {}) {
  const hostAuto = options.host === undefined;
  const host = options.host ?? detectPcAgentHost(options._interfaces);
  if (!isPrivateBindHost(host)) {
    throw new Error(
      `Refusing to bind pc-agent to "${host}": only loopback, private LAN, `
      + "or Tailscale addresses are allowed (never 0.0.0.0 or a public IP). "
      + "Omit --host for automatic Tailscale/loopback, or pass a private IP.",
    );
  }
  const portAuto = options.port === undefined;
  const firstPort = options.port
    ?? options._autoPortStart ?? PC_AGENT_DEFAULT_PORT;
  const log = options.log ?? ((line) => console.log(line));
  let { token, path: tokenPath } = options.rotateToken
    ? rotatePcAgentToken(options.env, options.home, options.tokenPath)
    : ensurePcAgentToken(options.env, options.home, options.tokenPath);
  let running = 0;
  const authFails = new Map(); // remote -> [timestamps]

  const handler = async (req, res) => {
    const remote = req.socket?.remoteAddress ?? "?";
    const stamp = new Date().toISOString();
    try {
      const now = Date.now();
      const fails = (authFails.get(remote) ?? [])
        .filter((t) => now - t < AUTH_FAIL_WINDOW_MS);
      authFails.set(remote, fails);
      if (fails.length >= AUTH_FAIL_LIMIT) {
        log(`[pc-agent] ${stamp} ${remote} rate-limited`);
        return sendJson(res, 429, { error: "too_many_auth_failures" });
      }
      if (!tokenMatches(req.headers["x-token"], token)) {
        // Self-heal: if the token file changed since startup (another
        // start/rotation wrote it), adopt the file — it is the source
        // of truth local tooling reads — and re-check once. This kills
        // the stale in-memory-token 403 without owner intervention.
        const fromFile = readTokenFile(tokenPath);
        if (fromFile && fromFile !== token) {
          token = fromFile;
          log(`[pc-agent] ${stamp} token reloaded from file `
            + `(fingerprint ${tokenFingerprint(token)})`);
        }
      }
      if (!tokenMatches(req.headers["x-token"], token)) {
        fails.push(now);
        log(`[pc-agent] ${stamp} ${remote} auth failed ${req.method} ${req.url}`);
        return sendJson(res, 403, { error: "forbidden" });
      }
      if (req.method === "GET" && req.url === "/ping") {
        return sendJson(res, 200, { ok: true, service: "pc-agent" });
      }
      if (req.method === "POST" && req.url === "/rotate") {
        const rotated = rotatePcAgentToken(
          options.env, options.home, options.tokenPath);
        token = rotated.token;
        tokenPath = rotated.path;
        log(`[pc-agent] ${stamp} ${remote} token rotated `
          + `(fingerprint ${tokenFingerprint(token)})`);
        // New token returns ONLY over this authenticated channel.
        return sendJson(res, 200, { ok: true, token });
      }
      if (req.method === "POST" && req.url === "/read") {
        if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
          return sendJson(res, 415, { error: "content_type_must_be_application_json" });
        }
        const body = JSON.parse(await readBody(req) || "{}");
        const path = typeof body.path === "string" ? body.path.trim() : "";
        if (!path) return sendJson(res, 400, { error: "path_required" });
        // Visible logging, same as /exec: the owner sees every read.
        log(`[pc-agent] ${stamp} ${remote} read: ${path}`);
        let stat;
        try { stat = statSync(path); } catch {
          return sendJson(res, 404, { error: "not_found" });
        }
        if (!stat.isFile()) return sendJson(res, 400, { error: "not_a_file" });
        if (stat.size > MAX_OUTPUT_BYTES) {
          return sendJson(res, 413, { error: "file_too_large", size: stat.size });
        }
        return sendJson(res, 200, {
          path, size: stat.size, content: readFileSync(path, "utf8"),
        });
      }
      if (req.method === "POST" && req.url === "/exec") {
        if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
          return sendJson(res, 415, { error: "content_type_must_be_application_json" });
        }
        if (running >= MAX_CONCURRENT) {
          return sendJson(res, 429, { error: "too_many_concurrent_commands" });
        }
        const body = JSON.parse(await readBody(req) || "{}");
        const cmd = typeof body.cmd === "string" ? body.cmd.trim() : "";
        if (!cmd) return sendJson(res, 400, { error: "cmd_required" });
        const timeoutMs = Math.min(
          MAX_TIMEOUT_MS,
          Math.max(1_000, Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS),
        );
        // Visible logging: the owner sees every command run.
        log(`[pc-agent] ${stamp} ${remote} exec: ${cmd}`);
        running++;
        try {
          const result = await runCommand(cmd, timeoutMs, options._spawn);
          log(`[pc-agent] ${stamp} ${remote} exec done code=${result.code}`);
          return sendJson(res, 200, result);
        } finally { running--; }
      }
      return sendJson(res, 404, { error: "not_found" });
    } catch (e) {
      if (e?.message === "body_too_large") {
        return sendJson(res, 413, { error: "body_too_large" });
      }
      log(`[pc-agent] ${stamp} ${remote} error: ${e?.message ?? e}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
    }
  };
  // Automatic port: 8790, then 8791... if busy. An explicit --port
  // (including 0 = ephemeral) is exact: one attempt, error surfaces.
  const attempts = portAuto ? PC_AGENT_PORT_ATTEMPTS : 1;
  let server;
  let lastError;
  for (let i = 0; i < attempts; i++) {
    server = createServer(handler);
    server.requestTimeout = MAX_TIMEOUT_MS + 30_000;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(firstPort + i, host, resolve);
      });
      lastError = undefined;
      break;
    } catch (e) {
      lastError = e;
      if (!portAuto || e?.code !== "EADDRINUSE") throw e;
      if (i + 1 < attempts) {
        log(`[pc-agent] port ${firstPort + i} busy, trying ${firstPort + i + 1}`);
      }
    }
  }
  if (lastError) throw lastError;
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : firstPort;
  // Automatic pairing: discovery file (host/port/token-file PATH,
  // never the token) so local tooling and the model prompt find
  // this server without the owner handing over the token. Removed
  // on close — via the server "close" event, so every shutdown
  // path (agent.close, closeServers, Ctrl+C) cleans it up.
  const pairing = buildPairing({
    host, port, tokenPath, tokenFingerprint: tokenFingerprint(token),
  });
  const pairingPath = writePairing(
    pairing, options.env, options.home, options.pairingPath);
  server.once("close", () => {
    removePairing({ port }, options.env, options.home, options.pairingPath);
  });
  return {
    server,
    host,
    hostAuto,
    portAuto,
    port,
    tokenPath,
    pairing,
    pairingPath,
    fingerprint: tokenFingerprint(token),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export const PC_AGENT_HELP = `Usage: node index.js [--host <ip>] [--port <n>] [--rotate-token] [--token-file <path>]

Optional, opt-in PC-agent server. Just run it: host and port are
automatic (Tailscale address if present, else 127.0.0.1; port 8790
or the next free one) and it prints where it listens. Explicit
--host accepts only loopback / private LAN / Tailscale addresses.
The token is generated on first run (see server/README.md).
WARNING: the token is full remote code execution as your user.
Ctrl+C stops the server.`;

export function parsePcAgentArgs(argv = []) {
  const opts = { host: undefined, port: undefined, rotateToken: false,
    tokenPath: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--rotate-token") opts.rotateToken = true;
    else if (arg === "--host") opts.host = argv[++i];
    else if (arg === "--token-file") opts.tokenPath = argv[++i];
    else if (arg === "--port") {
      opts.port = Number(argv[++i]);
      if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
        throw new Error("--port must be an integer between 0 and 65535");
      }
    } else throw new Error(`Unknown option: ${arg} (try --help)`);
    if ((arg === "--host" || arg === "--token-file") && !argv[i]) {
      throw new Error(`${arg} requires a value`);
    }
  }
  return opts;
}
