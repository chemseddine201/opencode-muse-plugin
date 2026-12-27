// Delta context sending: the dedicated muse.ai side-chat thread already
// retains every earlier turn, so resending the full conversation snapshot
// plus tool schemas each turn is pure latency (and quota) as context grows.
//
// Safety rules (correctness/context retention outrank speed):
// - Delta is used ONLY when the previous prompt's messages are an exact
//   prefix (per-message SHA-256 fingerprint) of the new prompt and there
//   is at least one new message. The old messages stay in the thread;
//   nothing is trimmed or dropped.
// - Tool schemas are resent only when their fingerprint changes; otherwise
//   only the tool names + a reminder are sent.
// - Any doubt — changed/compacted/reordered history, equal or shorter
//   prompt, new session, delta disabled — falls back to the full snapshot
//   exactly as before.
// - State is committed only after a successful reply. If a send fails or
//   times out (the message may still have landed), the next turn re-sends
//   from the last committed point: possible duplication in the thread,
//   never context loss.
// - Sends for the same thread are serialized, so concurrent turns cannot
//   interleave delta state.
import { createHash } from "node:crypto";
import { buildPrompt, serializePrompt, serializeTools } from "./core.js";
import { sendToMuse, resolveOptions } from "./muse-cli.js";
import { computerUseInstruction, readPairing } from "../server/pairing.js";

/**
 * Computer-use instruction for this turn, or null. Present only
 * when the opt-in pc-agent pairing file exists (serve
 * --computer-use running); contains endpoint + token-file path,
 * never the token. Disable with
 * OPENCODE_MUSE_PLUGIN_COMPUTER_USE=off. Never throws.
 */
export function computerUseForPrompt(providerOptions = {}) {
  try {
    const env = providerOptions.env ?? process.env;
    if (env.OPENCODE_MUSE_PLUGIN_COMPUTER_USE === "off") return null;
    if (providerOptions.computerUse === false) return null;
    const pairing = providerOptions.computerUsePairing
      ?? readPairing(env, providerOptions.home);
    return computerUseInstruction(pairing);
  } catch {
    return null;
  }
}

const hash = (text) => createHash("sha256").update(text).digest("hex");

export function fingerprintMessages(prompt) {
  const messages = Array.isArray(prompt) ? prompt : [];
  return messages.map((m) => hash(serializePrompt([m])));
}

export function fingerprintTools(tools, toolCallsEnabled = true) {
  return hash(JSON.stringify(toolCallsEnabled ? serializeTools(tools) : []));
}

// One committed state per thread key. Interleaved conversations on the same
// thread simply fail the prefix check and resync with a full snapshot.
const states = new Map();
const queues = new Map();

export function _resetDeltaState() {
  states.clear();
  queues.clear();
}

export function deltaKey(opts) {
  const thread = opts.threadId ?? (opts.useMainChat ? "main" : "auto");
  return `${opts.command}|${thread}`;
}

/**
 * Decide full vs delta for this turn. Returns the messages to serialize,
 * whether tool schemas must be included, and commit() to call ONLY after
 * a successful reply.
 */
export function planDelta({ key, prompt, tools, toolCallsEnabled = true, enabled = true }) {
  const messages = Array.isArray(prompt) ? prompt : [];
  const hashes = fingerprintMessages(messages);
  const toolsHash = fingerprintTools(tools, toolCallsEnabled);
  const prev = enabled ? states.get(key) : null;
  const isExactPrefix =
    prev != null &&
    messages.length > prev.hashes.length &&
    prev.hashes.every((h, i) => h === hashes[i]);

  const plan = isExactPrefix
    ? {
        mode: "delta",
        messages: messages.slice(prev.hashes.length),
        includeToolSchemas: toolsHash !== prev.toolsHash,
        priorCount: prev.hashes.length,
      }
    : {
        mode: "full",
        messages,
        includeToolSchemas: true,
        priorCount: 0,
      };

  plan.commit = () => {
    if (enabled) states.set(key, { hashes, toolsHash });
    else states.delete(key);
  };
  return plan;
}

/** Serialize sends per thread key; a queued turn still honors its abort. */
export function runExclusive(key, fn) {
  const prior = queues.get(key) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

/**
 * Build the prompt (full or delta), send it through muse-cli, and commit
 * delta state only on success. Returns { text, promptText, mode }.
 */
export async function sendWithDelta({
  providerOptions = {},
  prompt,
  tools,
  toolChoice,
  modelId,
  abortSignal,
  onProgress,
}) {
  const opts = resolveOptions(providerOptions);
  const key = deltaKey(opts);
  return runExclusive(key, async () => {
    const plan = planDelta({
      key,
      prompt,
      tools,
      toolCallsEnabled: opts.toolCallsEnabled,
      enabled: opts.deltaEnabled,
    });
    const promptText = buildPrompt({
      prompt: plan.messages,
      tools,
      toolChoice,
      toolCallsEnabled: opts.toolCallsEnabled,
      modelId,
      env: providerOptions.env,
      delta: plan.mode === "delta",
      priorCount: plan.priorCount,
      includeToolSchemas: plan.includeToolSchemas,
      computerUse: computerUseForPrompt(providerOptions),
    });
    const { text } = await sendToMuse(promptText, providerOptions, abortSignal, onProgress);
    plan.commit();
    return { text, promptText, mode: plan.mode };
  });
}
