// Safe subprocess wrapper around the community `muse-cli` binary.
// - No shell string interpolation on POSIX or for .exe binaries.
// - Windows .cmd/.bat shims go through cmd.exe with per-argument quoting.
// - Never reads, prints, or handles cookies/tokens; auth is muse-cli's job.
// Process handling lives in muse-process.js; the final send of a turn is
// the instant loop (turn-loop.js) by default, or the 0.9.2 blocking send
// (send-wait-legacy.js) with OPENCODE_MUSE_PLUGIN_SEND_MODE=wait.
import { chunkText, extractSessionId } from "./core.js";
import { MuseCliError, parseJsonOutput, runOnce } from "./muse-process.js";
import { sendFinalLegacy } from "./send-wait-legacy.js";
import { sendFinalInstant } from "./turn-loop.js";
import { confirmDelivered, undeliveredError, validateSendPayload }
  from "./send-ack.js";
import { readRawHistory } from "./turn-source.js";
import { historyBaseline } from "./progress.js";
import { logLine } from "./debug.js";

export { MuseCliError, quoteWindowsArg, spawnSpec } from "./muse-process.js";

export function resolveOptions(options = {}, env = process.env) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  const pick = (name) => env[`OPENCODE_MUSE_PLUGIN_${name}`] ?? env[`CHEMSEDDINE201_${name}`] ?? env[`ROMANOV_${name}`];
  const heartbeatSeconds = Number(options.heartbeatSeconds ?? pick("HEARTBEAT_SECONDS"));
  return {
    command: options.command ?? options.museCliPath ?? pick("MUSE_CLI") ?? "muse-cli",
    timeoutSeconds: num(options.timeoutSeconds ?? pick("TIMEOUT_SECONDS"), 1800),
    heartbeatMs: options.heartbeatMs
      ?? (Number.isFinite(heartbeatSeconds) && heartbeatSeconds >= 0
        ? heartbeatSeconds * 1000
        : 15_000),
    progressEnabled: options.progressEnabled
      ?? (pick("PROGRESS") !== "off"),
    progressStatusMinGapMs: options.progressStatusMinGapMs ?? 10_000,
    turnCollectEnabled: options.turnCollectEnabled
      ?? (pick("TURN_COLLECT") !== "off"),
    turnQuietMs: options.turnQuietMs
      ?? (pick("TURN_QUIET_SECONDS") !== undefined
        && Number.isFinite(Number(pick("TURN_QUIET_SECONDS")))
        && Number(pick("TURN_QUIET_SECONDS")) >= 0
        ? Number(pick("TURN_QUIET_SECONDS")) * 1000
        : 10_000),
    turnFinalQuietMs: options.turnFinalQuietMs ?? 10_000,
    turnUnknownQuietMs: options.turnUnknownQuietMs
      ?? num(pick("TURN_UNKNOWN_QUIET_SECONDS"), 120) * 1000,
    turnRunningRecheckMs: options.turnRunningRecheckMs ?? 30_000,
    // Instant loop (default). sendMode "wait" = 0.9.2 blocking send.
    sendMode: (options.sendMode ?? pick("SEND_MODE")) === "wait" ? "wait" : "instant",
    quietMs: Math.min(2_000, options.quietMs
      ?? (Number.isFinite(Number(pick("QUIET_FALLBACK_MS")))
        && Number(pick("QUIET_FALLBACK_MS")) >= 0
        && pick("QUIET_FALLBACK_MS") !== undefined
        ? Number(pick("QUIET_FALLBACK_MS")) : 1_500)),
    runningRecheckMs: options.runningRecheckMs ?? 15_000,
    // Dispatch ack wait for the instant loop and chunk sends. Never
    // 0: measured --wait 0 reports sent:true but never delivers
    // (send-ack.js). Minimum 1 s whatever is configured.
    dispatchWaitSeconds: Math.max(1, Math.floor(
      num(options.dispatchWaitSeconds ?? pick("DISPATCH_WAIT_SECONDS"), 1))),
    confirmDelaysMs: options.confirmDelaysMs, // test seam
    silenceReadMs: options.silenceReadMs ?? 2_000,
    lateWindowMs: options.lateWindowMs
      ?? (pick("LATE_WINDOW_SECONDS") !== undefined
        && Number.isFinite(Number(pick("LATE_WINDOW_SECONDS")))
        && Number(pick("LATE_WINDOW_SECONDS")) >= 0
        ? Number(pick("LATE_WINDOW_SECONDS")) * 1000 : 600_000),
    onLateReply: options.onLateReply,
    // Last user message text, for the panel timeline's user bubble.
    panelPrompt: options.panelPrompt,
    // One side chat per editor chat (conversations.js), unless a fixed
    // thread or the main chat is configured.
    chatPerConversation: options.chatPerConversation
      ?? (pick("CHAT_PER_CONVERSATION") !== "off"),
    // Remembered chats survive restarts only when a file is given (the
    // proxy passes one); otherwise the map lives in memory.
    conversationsFile: options.conversationsFile
      ?? (pick("CONVERSATIONS_FILE") && pick("CONVERSATIONS_FILE") !== "off"
        ? pick("CONVERSATIONS_FILE") : null),
    lateReadMs: options.lateReadMs ?? 30_000,
    chunkChars: num(options.chunkChars ?? pick("CHUNK_CHARS"), 10000),
    threadId: options.threadId ?? pick("THREAD_ID") ?? null,
    useMainChat: Boolean(options.useMainChat ?? (pick("USE_MAIN_CHAT") === "1")),
    toolCallsEnabled: options.toolCallsEnabled ?? (pick("TOOL_CALLS") !== "off"),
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

/** Create one new side chat; returns its id. */
export async function startSideChat(opts, abortSignal, title = "OpenCode Muse Desktop") {
  const res = await runOnce({
    command: opts.command,
    args: ["session-start", "--title", `${title} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`],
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
}

// One shared side chat per plugin process (used when no per-chat
// thread is given), created lazily.
let threadPromise = null;
export function _resetThreadCache() { threadPromise = null; }

async function ensureThread(opts, abortSignal) {
  if (opts.threadId) return opts.threadId;
  if (opts.useMainChat) return null;
  if (!threadPromise) {
    threadPromise = startSideChat(opts, abortSignal)
      .catch((e) => { threadPromise = null; throw e; });
  }
  return threadPromise;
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
    // Same dispatch ack as the final send: --wait 0 never delivers,
    // so chunks confirm in history too (one retry, else fail fast
    // instead of assembling a request with a missing part).
    const baseRaw = await readRawHistory(opts, threadId, abortSignal, null, 5);
    const baselineSeq = baseRaw ? historyBaseline(baseRaw) : null;
    const waits = [opts.dispatchWaitSeconds, 5];
    let deliveredSeq = null;
    for (let attempt = 0; attempt < waits.length && deliveredSeq == null; attempt++) {
      const res = await runOnce({
        command: opts.command,
        args: ["send", part, ...threadArgs, "--wait", String(waits[attempt])],
        timeoutMs: Math.min(remaining(), 120_000),
        abortSignal,
        env: opts.env,
        spawnImpl: opts._spawn,
      });
      validateSendPayload(parseJsonOutput(res, "send (chunk)"), "send (chunk)");
      deliveredSeq = await confirmDelivered({
        readHistory: () => readRawHistory(opts, threadId, abortSignal, null),
        message: part, baselineSeq,
        delaysMs: opts.confirmDelaysMs, abortSignal });
      logLine(`[muse-send] chunk=${i + 1}/${chunks.length} attempt=${attempt + 1} `
        + `wait=${waits[attempt]}s delivered=${deliveredSeq != null}`);
    }
    if (deliveredSeq == null) throw undeliveredError(threadId, waits.length);
  }

  const last = chunks.length > 1
    ? `[OpenCode request part ${chunks.length}/${chunks.length} — now act on the complete request assembled from all parts.]\n\n${chunks[chunks.length - 1]}`
    : chunks[0];
  const final = opts.sendMode === "wait" ? sendFinalLegacy : sendFinalInstant;
  return final({ opts, threadId, threadArgs, last, deadline, remaining,
    abortSignal, onProgress });
}
