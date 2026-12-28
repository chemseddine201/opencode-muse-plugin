// Dispatch acknowledgement: --wait 0 claims sent:true but never
// delivers (measured on the owner's PC, 2026-12-28, new and existing
// side chats); --wait 1 delivers. The plugin must validate the send
// payload, prove delivery in history, retry once, fail fast with
// the real reason, and pass that reason to the panel.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sendToMuse, resolveOptions, _resetThreadCache } from "../src/muse-cli.js";
import {
  confirmDelivered, findUserMessageSeq, validateSendPayload,
} from "../src/send-ack.js";
import { _resetAgentActivity } from "../src/agent-activity.js";
import { _resetLateReplies } from "../src/late-replies.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");

beforeEach(() => {
  _resetThreadCache();
  _resetAgentActivity();
  _resetLateReplies();
});

function env(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "send-ack-"));
  return {
    dir,
    env: { FAKE_MUSE_STATE: join(dir, "state.json"),
      FAKE_MUSE_LOG: join(dir, "log.jsonl"),
      OPENCODE_MUSE_PLUGIN_PANEL_FILE: join(dir, "panel.ndjson"), ...extra },
  };
}
const calls = (dir) => readFileSync(join(dir, "log.jsonl"), "utf8").trim()
  .split("\n").map((l) => JSON.parse(l));
const sends = (dir) => calls(dir).filter((a) => a[0] === "send");
const fast = { confirmDelaysMs: [0, 10, 10], lateWindowMs: 0 };

test("payload validation: real shapes pass, explicit failure throws", () => {
  assert.equal(validateSendPayload(
    { sent: true, stream: 2, note: "fire-and-forget" }).sent, true);
  assert.equal(validateSendPayload(
    { sent: true, stream: 2, reply: { text: "hi" } }).hasReply, true);
  assert.throws(() => validateSendPayload({ sent: false }), /send_rejected|not accepted/);
  assert.throws(() => validateSendPayload({ ok: false, error: "nope" }), /not accepted/);
  assert.throws(() => validateSendPayload(null), /not accepted/);
});

test("findUserMessageSeq: baseline excludes an identical older message", () => {
  const raw = { chat_events: [
    { seq: 5, event_name: "message.user", payload: { content: "hello there" } },
    { seq: 9, event_name: "message.assistant", payload: { content: "hello there" } },
  ] };
  assert.equal(findUserMessageSeq(raw, "hello there", 10), null);
  assert.equal(findUserMessageSeq(raw, "hello there", 4), 5);
  assert.equal(findUserMessageSeq(raw, "different", null), null);
  assert.equal(findUserMessageSeq(null, "hello there", null), null);
});

test("confirmDelivered: polls until the message appears, then stops", async () => {
  let reads = 0;
  const seq = await confirmDelivered({
    message: "probe text", baselineSeq: 10, delaysMs: [0, 1, 1],
    readHistory: async () => (++reads < 3
      ? { chat_events: [] }
      : { chat_events: [{ seq: 11, event_name: "message.user",
          payload: { display_text: "probe text" } }] }),
  });
  assert.equal(seq, 11);
  assert.equal(reads, 3);
  const none = await confirmDelivered({
    message: "probe text", baselineSeq: 10, delaysMs: [0, 1],
    readHistory: async () => ({ chat_events: [] }),
  });
  assert.equal(none, null);
});

test("dispatch wait is never 0, whatever is configured", () => {
  assert.equal(resolveOptions({}, {}).dispatchWaitSeconds, 1);
  assert.equal(resolveOptions({ dispatchWaitSeconds: 0 }, {}).dispatchWaitSeconds, 1);
  assert.equal(resolveOptions({}, { OPENCODE_MUSE_PLUGIN_DISPATCH_WAIT_SECONDS: "3" })
    .dispatchWaitSeconds, 3);
});

test("first dispatch lost: one retry with a longer wait delivers", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "dropfirst" });
  const frames = [];
  const { text } = await sendToMuse("hello retry", { command: fake,
    threadId: "t-drop1", timeoutSeconds: 30, env: e, ...fast },
  undefined, (ev) => frames.push(ev.text));
  assert.equal(text, "Hello from Muse (fake)");
  const s = sends(dir);
  assert.equal(s.length, 2, "exactly one retry");
  assert.deepEqual(s[0].slice(-2), ["--wait", "1"]);
  assert.deepEqual(s[1].slice(-2), ["--wait", "5"]);
  assert.ok(frames.some((t) => /not confirmed yet/.test(t)));
  assert.ok(frames.some((t) => t === "Muse received the request"));
});

test("never delivered: fails fast, panel gets the real reason", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "dropall" });
  const t0 = Date.now();
  await assert.rejects(() => sendToMuse("hello lost", { command: fake,
    threadId: "t-dropall", timeoutSeconds: 60, env: e, ...fast },
  undefined, () => {}), /never appeared in side chat t-dropall/);
  assert.ok(Date.now() - t0 < 10_000, "no waiting for a reply that cannot come");
  assert.equal(sends(dir).length, 2);
  const panel = readFileSync(join(dir, "panel.ndjson"), "utf8");
  assert.match(panel, /never appeared in side chat t-dropall/);
  assert.doesNotMatch(panel, /Turn ended without a final report/);
});

test("sent:false payload: rejected at once, no retry, panel reason", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "sentfalse" });
  await assert.rejects(() => sendToMuse("hello", { command: fake,
    threadId: "t-false", timeoutSeconds: 30, env: e, ...fast },
  undefined, () => {}), /not accepted/);
  assert.equal(sends(dir).length, 1);
  const panel = readFileSync(join(dir, "panel.ndjson"), "utf8");
  assert.match(panel, /not accepted/);
  assert.doesNotMatch(panel, /Turn ended without a final report/);
});

test("abort mid-turn: panel close carries the abort reason", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "noreply" });
  const ac = new AbortController();
  const p = sendToMuse("hello abort", { command: fake,
    threadId: "t-abort", timeoutSeconds: 60, env: e, ...fast },
  ac.signal, () => {});
  setTimeout(() => ac.abort(), 400);
  await assert.rejects(p, /aborted/);
  const panel = readFileSync(join(dir, "panel.ndjson"), "utf8");
  assert.match(panel, /Request aborted/);
  assert.doesNotMatch(panel, /Turn ended without a final report/);
});

test("chunked prompt: every chunk dispatch-acked, never --wait 0", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "text" });
  const { text } = await sendToMuse("x".repeat(1600), { command: fake,
    threadId: "t-chunk", timeoutSeconds: 30, env: e, chunkChars: 500, ...fast },
  undefined, () => {});
  assert.equal(text, "Hello from Muse (fake)");
  const s = sends(dir);
  assert.ok(s.length >= 3, `chunks + final = ${s.length} sends`);
  for (const a of s) assert.notEqual(a.at(-1), "0", "no --wait 0 anywhere");
});

test("unrelated running agents neither block the turn nor reach the panel", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "text",
    FAKE_MUSE_UNRELATED_RUNNING: "1" });
  const t0 = Date.now();
  const { text, closedBy } = await sendToMuse("hello scoped", { command: fake,
    threadId: "t-scoped", timeoutSeconds: 30, env: e, ...fast },
  undefined, () => {});
  assert.equal(text, "Hello from Muse (fake)");
  assert.ok(["idle", "quiet"].includes(closedBy), `closedBy=${closedBy}`);
  assert.ok(Date.now() - t0 < 15_000, "global subagents.list must not hold the turn");
  const panel = readFileSync(join(dir, "panel.ndjson"), "utf8");
  assert.doesNotMatch(panel, /UNRELATED-SECRET-TASK/);
});
