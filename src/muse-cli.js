// Safe subprocess wrapper around the community `muse-cli` binary.
// - No shell string interpolation on POSIX or for .exe binaries.
// - Windows .cmd/.bat shims go through cmd.exe with per-argument quoting.
// - Never reads, prints, or handles cookies/tokens; auth is muse-cli's job.
import { spawn } from "node:child_process";
import { chunkText, extractReplyText, extractSessionId } from "./core.js";
import {
  createLineSplitter, newProgressCounters, subagentStatusLines,
  watchRowToProgress,
} from "./progress-events.js";

export class MuseCliError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "MuseCliError";
    this.code = code;
  }
}

export function quoteWindowsArg(arg) {
  const s = String(arg);
  if (s.length && !/[\s"%^&|<>]/.test(s)) return s;
  return '"' + s.replace(/"/g, '""').replace(/%/g, "%%") + '"';
}

function spawnSpec(command, args, platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map(quoteWindowsArg).join(" ");
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", line] };
  }
  return { file: command, args };
}

function runOnce({ command, args, timeoutMs, abortSignal, env, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      return reject(new MuseCliError("Request aborted before muse-cli started.", "aborted"));
    }
    const spec = spawnSpec(command, args);
    let child;
    try {
      child = spawnImpl(spec.file, spec.args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: { ...process.env, ...(env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return reject(mapSpawnError(e, command));
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const kill = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
          tk.on("error", () => { try { child.kill(); } catch {} });
        } else if (child.pid) {
          // Kill the whole process group (child was spawned detached).
          try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
          setTimeout(() => {
            try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
          }, 2000).unref?.();
        }
      } catch {}
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      kill();
      reject(new MuseCliError(
        `muse-cli did not finish within ${Math.round(timeoutMs / 1000)}s. The message may still have landed in the side chat; check muse.ai before retrying (retrying can duplicate the request). Raise OPENCODE_MUSE_PLUGIN_TIMEOUT_SECONDS if your Muse needs longer.`,
        "timeout",
      ));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill();
      reject(new MuseCliError("Request aborted; muse-cli was stopped. Your Muse may still finish the turn in the side chat.", "aborted"));
    };
    abortSignal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener?.("abort", onAbort);
      reject(mapSpawnError(e, command));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener?.("abort", onAbort);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function mapSpawnError(e, command) {
  if (e?.code === "ENOENT") {
    return new MuseCliError(
      `muse-cli was not found ("${command}"). Install it first (Windows PowerShell: irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex), make sure it is on PATH, or set OPENCODE_MUSE_PLUGIN_MUSE_CLI to its full path (e.g. C:\\Users\\you\\.local\\bin\\muse-cli.exe).`,
      "not_found",
    );
  }
  return new MuseCliError(`Failed to start muse-cli: ${e?.message ?? e}`, "spawn_failed");
}

function parseJsonOutput({ code, stdout, stderr }, what) {
  const text = stdout.trim();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch {
      // Some versions may print a banner line before JSON; take the last JSON-looking block.
      const start = text.indexOf("{");
      if (start !== -1) { try { json = JSON.parse(text.slice(start)); } catch {} }
    }
  }
  if (code !== 0 || !json) {
    const detail = (stderr || text || "").slice(0, 600).trim();
    const authLike = /cookie|auth|login|log in|sign in|401|403|expired|hatch_sess/i.test(detail);
    throw new MuseCliError(
      authLike
        ? `muse-cli ${what} failed, likely an expired muse.ai login. Re-run: muse-cli auth export  then  muse-cli status. Detail: ${detail}`
        : `muse-cli ${what} failed (exit ${code})${detail ? `: ${detail}` : " with no output"}`,
      authLike ? "auth" : "cli_failed",
    );
  }
  return json;
}

export function resolveOptions(options = {}, env = process.env) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  // OPENCODE_MUSE_PLUGIN_* is current; CHEMSEDDINE201_* and ROMANOV_* are
  // legacy fallbacks from earlier names, kept so existing setups keep working.
  const pick = (name) => env[`OPENCODE_MUSE_PLUGIN_${name}`] ?? env[`CHEMSEDDINE201_${name}`] ?? env[`ROMANOV_${name}`];
  const heartbeatSeconds = Number(options.heartbeatSeconds ?? pick("HEARTBEAT_SECONDS"));
  return {
    command: options.command ?? options.museCliPath ?? pick("MUSE_CLI") ?? "muse-cli",
    // 30 min default: long subagent turns must not be killed at 10 min
    // while the work still completes in the side chat. Heartbeats (see
    // proxy/language-model/extend) keep editor connections alive meanwhile.
    timeoutSeconds: num(options.timeoutSeconds ?? pick("TIMEOUT_SECONDS"), 1800),
    // Progress heartbeat cadence for streaming legs; 0 disables.
    heartbeatMs: options.heartbeatMs
      ?? (Number.isFinite(heartbeatSeconds) && heartbeatSeconds >= 0
        ? heartbeatSeconds * 1000
        : 15_000),
    // Event-driven real progress during a turn (see progress-events.js):
    // a watch subscription + event-triggered subagents.status checks.
    // No polling. OPENCODE_MUSE_PLUGIN_PROGRESS=off disables.
    progressEnabled: options.progressEnabled
      ?? (pick("PROGRESS") !== "off"),
    // Minimum gap between event-triggered subagents.status checks.
    progressStatusMinGapMs: options.progressStatusMinGapMs ?? 10_000,
    chunkChars: num(options.chunkChars ?? pick("CHUNK_CHARS"), 10000),
    threadId: options.threadId ?? pick("THREAD_ID") ?? null,
    useMainChat: Boolean(options.useMainChat ?? (pick("USE_MAIN_CHAT") === "1")),
    toolCallsEnabled: options.toolCallsEnabled ?? (pick("TOOL_CALLS") !== "off"),
    // Delta context sending (see delta.js); OPENCODE_MUSE_PLUGIN_DELTA=off
    // restores full-history resend every turn.
    deltaEnabled: options.deltaEnabled ?? options.delta ?? (pick("DELTA") !== "off"),
    env: options.env,
    progressCounters: options.progressCounters,
    _spawn: options._spawn, // test seam
  };
}

/**
 * Periodic progress heartbeat while a turn runs (subagents included).
 * Streaming legs use it so editor/client idle and header timeouts never
 * kill a silent-but-alive connection. Returns a stop function.
 */
export function startHeartbeat(fn, ms) {
  if (!ms || ms <= 0) return () => {};
  const timer = setInterval(() => { try { fn(); } catch { /* heartbeat never breaks a turn */ } }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

// One dedicated side chat per plugin process, created lazily.
let threadPromise = null;
export function _resetThreadCache() { threadPromise = null; }

async function ensureThread(opts, abortSignal) {
  if (opts.threadId) return opts.threadId;
  if (opts.useMainChat) return null;
  if (!threadPromise) {
    threadPromise = (async () => {
      const res = await runOnce({
        command: opts.command,
        args: ["session-start", "--title", `OpenCode Muse Desktop ${new Date().toISOString().slice(0, 16).replace("T", " ")}`],
        timeoutMs: 60_000,
        abortSignal,
        env: opts.env,
        spawnImpl: opts._spawn,
      });
      const json = parseJsonOutput(res, "session-start");
      const id = extractSessionId(json);
      if (!id) {
        throw new MuseCliError(
          "muse-cli session-start succeeded but no session id was found in its JSON output, so a dedicated side chat cannot be addressed. Set OPENCODE_MUSE_PLUGIN_THREAD_ID to a side-chat id from `muse-cli threads`, or OPENCODE_MUSE_PLUGIN_USE_MAIN_CHAT=1 to use the main chat (it will be polluted with OpenCode prompts).",
          "no_thread_id",
        );
      }
      return id;
    })().catch((e) => { threadPromise = null; throw e; });
  }
  return threadPromise;
}

/**
 * Event-driven progress while the final send waits (0.9.2). One
 * long-lived `muse-cli watch` subscription per turn; rows are parsed
 * on stdout data events. subagents.status is checked only when an
 * event triggers it (watch start / watch row, throttled, in-flight
 * guarded) — never on a timer, no polling loops, no added load.
 * Best-effort: any failure just means heartbeat-only progress.
 * Counters (numbers only) go to opts.progressCounters if provided.
 */
function startProgressEvents(opts, threadId, onProgress, abortSignal) {
  const counters = opts.progressCounters ?? newProgressCounters();
  if (!onProgress || !opts.progressEnabled) return () => {};
  const seen = new Set();
  const agentState = new Map();
  let stopped = false;
  let statusInFlight = false;
  let lastStatusAt = 0;
  const emit = (ev) => {
    counters.emitted++;
    try { onProgress(ev); } catch { /* progress never breaks a turn */ }
  };
  const checkSubagents = async () => {
    if (stopped || statusInFlight) return;
    if (Date.now() - lastStatusAt < opts.progressStatusMinGapMs) return;
    statusInFlight = true;
    lastStatusAt = Date.now();
    counters.statusChecks++;
    try {
      const res = await runOnce({
        command: opts.command, args: ["raw", "subagents.status"],
        timeoutMs: 30_000, abortSignal, env: opts.env, spawnImpl: opts._spawn,
      });
      const json = parseJsonOutput(res, "subagents.status");
      for (const ev of subagentStatusLines(json, agentState)) emit(ev);
    } catch { counters.statusErrors++; /* shape/route unverified: silent */ }
    finally { statusInFlight = false; }
  };
  const splitter = createLineSplitter((line) => {
    counters.watchRows++;
    const ev = watchRowToProgress(line, seen);
    if (ev) emit(ev);
    void checkSubagents(); // event-triggered, throttled above
  });
  let child = null;
  try {
    const spec = spawnSpec(opts.command, [
      "watch", ...(threadId ? ["--thread", threadId] : []),
      "--timeout", String(opts.timeoutSeconds), "--n", "1000", "--all",
    ]);
    child = (opts._spawn ?? spawn)(spec.file, spec.args, {
      shell: false, windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (d) => splitter.push(String(d)));
    child.stderr?.on("data", () => {}); // drain; never log bodies
    child.on("error", () => { counters.watchErrors++; });
    child.on("close", () => { splitter.flush(); });
  } catch { counters.watchErrors++; }
  void checkSubagents(); // initial state, triggered by turn start
  return () => {
    stopped = true;
    try { child?.kill(); } catch { /* already gone */ }
  };
}

/**
 * Send one (possibly long) prompt to your Muse and return the reply text.
 * Long prompts are chunked across sequential messages in the same side chat
 * because `muse-cli send` takes the text as a command-line argument
 * (Windows command lines are limited to ~32k characters; there is no stdin).
 */
export async function sendToMuse(promptText, options = {}, abortSignal, onProgress) {
  const opts = resolveOptions(options);
  const deadline = Date.now() + opts.timeoutSeconds * 1000;
  const remaining = () => Math.max(1000, deadline - Date.now());
  const threadId = await ensureThread(opts, abortSignal);
  const threadArgs = threadId ? ["--thread", threadId] : [];
  const chunks = chunkText(promptText, opts.chunkChars);

  for (let i = 0; i < chunks.length - 1; i++) {
    const part =
      `[OpenCode request part ${i + 1}/${chunks.length} — do not act or answer yet, only acknowledge with "OK". The full request follows in the next part(s).]\n\n` +
      chunks[i];
    const res = await runOnce({
      command: opts.command,
      args: ["send", part, ...threadArgs, "--wait", "0"],
      timeoutMs: Math.min(remaining(), 120_000),
      abortSignal,
      env: opts.env,
      spawnImpl: opts._spawn,
    });
    parseJsonOutput(res, "send (chunk)");
  }

  const last = chunks.length > 1
    ? `[OpenCode request part ${chunks.length}/${chunks.length} — now act on the complete request assembled from all parts.]\n\n${chunks[chunks.length - 1]}`
    : chunks[0];
  const waitSeconds = Math.max(10, Math.floor(remaining() / 1000) - 5);
  // Subscribe before the final send so this turn's events are caught.
  const stopEvents = startProgressEvents(opts, threadId, onProgress, abortSignal);
  let res;
  try {
    res = await runOnce({
      command: opts.command,
      args: ["send", last, ...threadArgs, "--wait", String(waitSeconds)],
      timeoutMs: remaining(),
      abortSignal,
      env: opts.env,
      spawnImpl: opts._spawn,
    });
  } finally { stopEvents(); }
  const json = parseJsonOutput(res, "send");
  const reply = extractReplyText(json);
  if (reply == null) {
    throw new MuseCliError(
      `Your Muse did not reply within ${opts.timeoutSeconds}s (muse-cli returned no reply text). The request was delivered${threadId ? ` to side chat ${threadId}` : " to the main chat"} and may still complete there; check muse.ai / \`muse-cli history${threadId ? ` --thread ${threadId}` : ""}\` before retrying.`,
      "no_reply",
    );
  }
  return { text: reply, threadId };
}
