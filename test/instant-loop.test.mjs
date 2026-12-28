// Instant event loop (default send mode): dispatch-acked send
// (short --wait + delivery proven in history; --wait 0 never
// delivers on real muse-cli, see send-ack.test.mjs), watch-first
// events, explicit close, quiet fallback <= 2 s, late replies.
// Everything runs against test/fake-muse-cli.mjs. Timings here are
// the fake's, not the owner's real scenario.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { sendToMuse, resolveOptions, _resetThreadCache } from "../src/muse-cli.js";
import { scanTurnHistory, anchorKey } from "../src/turn-replies.js";
import {
  agentStatusConfig, backgroundHint, structuredLifecycle, _resetAgentActivity,
} from "../src/agent-activity.js";
import { _resetLateReplies } from "../src/late-replies.js";
import { silenceDelay } from "../src/turn-source.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "instant-loop-"));

beforeEach(() => {
  _resetThreadCache();
  _resetAgentActivity();
  _resetLateReplies();
});

function env(extra = {}) {
  const dir = tmp();
  return {
    dir,
    env: { FAKE_MUSE_STATE: join(dir, "state.json"),
      FAKE_MUSE_LOG: join(dir, "log.jsonl"),
      OPENCODE_MUSE_PLUGIN_PANEL_FILE: join(dir, "panel.ndjson"), ...extra },
  };
}
const calls = (dir) => readFileSync(join(dir, "log.jsonl"), "utf8").trim()
  .split("\n").map((l) => JSON.parse(l));
const counters = () => ({ watchSpawns: 0, watchRows: 0, emitted: 0,
  statusChecks: 0, statusErrors: 0, watchErrors: 0, watchEndedEarly: 0 });

test("scan: only finished, non-commentary replies after the anchor count", () => {
  const state = { baselineSeq: 10, anchorSeq: null,
    anchorKey: anchorKey("my request text"), seen: new Set(), writingSeqs: new Set() };
  const raw = { chat_events: [
    { seq: 11, event_name: "message.assistant", payload: { display_text: "OK", status: "completed" } },
    { seq: 12, event_name: "message.user", payload: { display_text: "my request text and more" } },
    { seq: 13, event_name: "message.assistant", payload: { display_text: "Let me look",
      status: "completed", metadata: { message_kind: "commentary" } } },
    { seq: 14, event_name: "message.assistant", payload: { display_text: "partial ans" } },
    { seq: 15, event_name: "message.assistant", payload: { display_text: "pushed final",
      status: "completed", reply_to_message_id: "m15", message_id: "m15" } },
  ] };
  const scan = scanTurnHistory(raw, state);
  assert.equal(state.anchorSeq, 12, "anchored on this turn's own user message");
  assert.deepEqual(scan.replies.map((r) => r.seq), [15],
    "late OK before the anchor, commentary and the unfinished reply are not replies");
  assert.equal(scan.writing, true);
  assert.deepEqual(scanTurnHistory(raw, state).replies, [], "seen once");
  const none = { baselineSeq: null, anchorSeq: null, anchorKey: "",
    seen: new Set(), writingSeqs: new Set() };
  assert.deepEqual(scanTurnHistory(raw, none).replies, [],
    "no baseline and no anchor: nothing can be proven to be this turn's");
});

test("agent activity layer: settings, structured fields only, weak hints", () => {
  assert.equal(agentStatusConfig({ OPENCODE_MUSE_PLUGIN_AGENT_STATUS: "off" }), null);
  assert.deepEqual(agentStatusConfig({}, "t1").args, ["raw", "subagents.list"]);
  assert.deepEqual(agentStatusConfig({
    OPENCODE_MUSE_PLUGIN_AGENT_STATUS_ROUTE: "subagents.list",
    OPENCODE_MUSE_PLUGIN_AGENT_STATUS_QUERY: "session_id={thread}" }, "t1").args,
  ["raw", "subagents.list", "--query", "session_id=t1"]);
  assert.deepEqual(structuredLifecycle({ event: "subagent.updated",
    payload: { agent_id: "a1", status: "running" } }), { id: "a1", running: true });
  assert.equal(structuredLifecycle({ event: "agent.status",
    activity_text: "Started 2 subagents" }), null, "text never becomes a known state");
  assert.equal(backgroundHint({ event: "agent.status", activity_text: "Started 2 subagents" }), true);
  assert.equal(backgroundHint({ event: "delta.text_append", text: "hello" }), false);
  assert.equal(silenceDelay(1_000), 2_000);
  assert.equal(silenceDelay(60_000), 5_000);
  assert.equal(silenceDelay(300_000), 10_000);
});

test("quiet fallback is capped at 2 s; 120 s unknown wait is gone from the default", () => {
  const o = resolveOptions({}, { OPENCODE_MUSE_PLUGIN_QUIET_FALLBACK_MS: "10000" });
  assert.equal(o.quietMs, 2_000);
  assert.equal(resolveOptions({}, {}).sendMode, "instant");
  assert.equal(resolveOptions({}, { OPENCODE_MUSE_PLUGIN_SEND_MODE: "wait" }).sendMode, "wait");
});

test("dispatch-acked send, first frame before any muse-cli process returns", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "text" });
  const c = counters();
  const frames = [];
  const t0 = Date.now();
  const { text, closedBy } = await sendToMuse("hello", { command: fake,
    threadId: "t-a", timeoutSeconds: 30, progressCounters: c, env: e },
  undefined, (ev) => frames.push({ ms: Date.now() - t0, text: ev.text, src: ev.src }));
  assert.equal(text, "Hello from Muse (fake)");
  assert.equal(frames[0].text, "Sending your request to Muse");
  assert.ok(frames[0].ms < 50, `first frame at ${frames[0].ms} ms`);
  assert.ok(frames.some((f) => f.text === "Muse received the request"));
  const sends = calls(dir).filter((a) => a[0] === "send");
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].slice(-2), ["--wait", "1"],
    "short dispatch-ack wait, never --wait 0 (undelivered) nor a blocking wait");
  assert.ok(["idle", "quiet"].includes(closedBy));
});

test("unknown agent state closes on <= 2 s of quiet after the reply", async () => {
  const { env: e } = env({ FAKE_MUSE_MODE: "text", FAKE_MUSE_STATUS: "fail" });
  const c = counters();
  const { closedBy } = await sendToMuse("hello", { command: fake,
    threadId: "t-b", timeoutSeconds: 30, progressCounters: c, env: e,
    lateWindowMs: 0 }, undefined, () => {});
  assert.equal(closedBy, "quiet");
  const afterReply = c.collectMs - c.firstReplyMs;
  assert.ok(afterReply <= 2_600, `closed ${afterReply} ms after the reply was seen`);
});

test("broken status route: circuit breaker stops calling it after 3 failures", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "text", FAKE_MUSE_STATUS: "fail" });
  for (let i = 0; i < 3; i++) {
    await sendToMuse(`hello ${i}`, { command: fake, threadId: "t-c",
      timeoutSeconds: 30, env: e, lateWindowMs: 0 }, undefined, () => {});
  }
  const statusCalls = calls(dir).filter((a) => a[0] === "raw").length;
  assert.ok(statusCalls <= 3, `status route called ${statusCalls} times across 3 turns`);
});

test("agents known running keep the turn open; final report collected", async () => {
  const { env: e } = env({ FAKE_MUSE_MODE: "intermediate", FAKE_MUSE_DELAY_MS: "2500" });
  const c = counters();
  const { text, closedBy } = await sendToMuse("search both engines", { command: fake,
    threadId: "t-d", timeoutSeconds: 30, progressCounters: c, env: e,
    runningRecheckMs: 500 }, undefined, () => {});
  assert.match(text, /Two agents are running in parallel now\./);
  assert.match(text, /Final report: both searches done\./);
  assert.equal(closedBy, "idle");
});

test("late report after a quiet close reaches the panel and the next turn", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "intermediate",
    FAKE_MUSE_DELAY_MS: "1500", OPENCODE_MUSE_PLUGIN_AGENT_STATUS: "off" });
  const first = await sendToMuse("search both engines", { command: fake,
    threadId: "t-e", timeoutSeconds: 30, env: e, quietMs: 300,
    lateReadMs: 200, lateWindowMs: 10_000 }, undefined, () => {});
  assert.equal(first.closedBy, "quiet");
  assert.equal(first.text, "Two agents are running in parallel now.");
  await new Promise((r) => setTimeout(r, 2_500));
  const panel = readFileSync(join(dir, "panel.ndjson"), "utf8");
  assert.match(panel, /Later report from Muse/);
  assert.match(panel, /Final report: both searches done\./);
  const frames = [];
  await sendToMuse("next", { command: fake, threadId: "t-e", timeoutSeconds: 30,
    env: { ...e, FAKE_MUSE_MODE: "text" }, lateWindowMs: 0 },
  undefined, (ev) => frames.push(ev.text));
  assert.ok(frames.some((t) => /after the previous reply had closed: Final report/.test(t)),
    "the next turn shows the late report as a frame, said plainly");
});

test("no reply by the cap: the same 'did not reply' error, promptly", async () => {
  const { env: e } = env({ FAKE_MUSE_MODE: "noreply" });
  const t0 = Date.now();
  await assert.rejects(() => sendToMuse("hello", { command: fake, threadId: "t-f",
    timeoutSeconds: 2, env: e }, undefined, () => {}), /did not reply/);
  assert.ok(Date.now() - t0 < 4_000);
});

test("legacy send mode still available and blocks in send --wait N", async () => {
  const { dir, env: e } = env({ FAKE_MUSE_MODE: "text" });
  const { text } = await sendToMuse("hello", { command: fake, threadId: "t-g",
    timeoutSeconds: 30, env: e, sendMode: "wait", turnCollectEnabled: false }, undefined, () => {});
  assert.equal(text, "Hello from Muse (fake)");
  const send = calls(dir).find((a) => a[0] === "send");
  assert.notEqual(send.at(-1), "0");
});
