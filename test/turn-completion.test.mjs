// Turn-completion collection (unreleased branch): intermediate message +
// background subagents + final report must all reach the editor.
// Incident timeline (2026-12-27): intermediate 22:44:07, ~60s
// silence, final report 22:45:31 — scaled down here, same shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import {
  collectTurnReplies, extractAssistantReplies, subagentRunningState,
} from "../src/turn-completion.js";
import { sendToMuse, _resetThreadCache } from "../src/muse-cli.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("extract: non-commentary replies incl. push-classified, baseline+seen respected", () => {
  const raw = { chat_events: [
    { seq: 10, event_name: "message.assistant", payload: { display_text: "old", status: "completed" } },
    { seq: 11, event_name: "message.assistant", payload: { display_text: "working", metadata: { message_kind: "commentary" } } },
    { seq: 12, event_name: "message.assistant", payload: { display_text: "intermediate", status: "completed" } },
    { seq: 13, event_name: "message.assistant", payload: {
      display_text: "final report", status: "completed",
      reply_to_message_id: 13, metadata: { message_kind: "push" } } },
    { seq: 14, event_name: "message.user", payload: { display_text: "hi" } },
    null,
  ]};
  const seen = new Set();
  assert.deepEqual(
    extractAssistantReplies(raw, 10, seen).map((r) => r.text),
    ["intermediate", "final report"]);
  assert.deepEqual(extractAssistantReplies(raw, 10, seen), []);
});

test("subagentRunningState: count, array, empty, unknown shapes", () => {
  assert.deepEqual(subagentRunningState({ running: 2 }), { known: true, running: 2 });
  assert.deepEqual(subagentRunningState({ running: 0 }), { known: true, running: 0 });
  assert.deepEqual(
    subagentRunningState({ agents: [{ status: "running" }, { status: "completed" }] }),
    { known: true, running: 1 });
  assert.deepEqual(subagentRunningState({ agents: [] }), { known: true, running: 0 });
  assert.deepEqual(subagentRunningState({ whatever: 1 }), { known: false, running: 0 });
  assert.deepEqual(subagentRunningState(null), { known: false, running: 0 });
  assert.deepEqual(subagentRunningState({ agents: [{ foo: 1 }] }),
    { known: false, running: 0 });
});

test("subagentRunningState scoped to a side-chat root ignores other chats", () => {
  const list = { ok: true, result: { active_count: 3, active: [
    { agent_id: "mine", parent_agent_id: "root-a", status: "running" },
    { agent_id: "grandchild", parent_agent_id: "mine", status: "running" },
    { agent_id: "theirs", parent_agent_id: "root-b", status: "running" },
  ], recent: [
    { agent_id: "done-mine", parent_agent_id: "root-a", status: "completed" },
  ] } };
  assert.deepEqual(subagentRunningState(list, "root-a"), { known: true, running: 2 });
  assert.deepEqual(subagentRunningState(list, "root-c"), { known: true, running: 0 });
  // A bare global count proves nothing about this chat.
  assert.deepEqual(subagentRunningState({ running: 2 }, "root-a"),
    { known: false, running: 0 });
});

test("collector: intermediate + long silence + running agents + final report", async () => {
  const started = Date.now();
  let finalWritten = false;
  setTimeout(() => { finalWritten = true; }, 900);
  const history = () => ({ chat_events: [
    { seq: 12, event_name: "message.assistant", payload: {
      display_text: "Two agents are running in parallel now.", status: "completed" } },
    ...(finalWritten ? [{ seq: 13, event_name: "message.assistant", payload: {
      display_text: "Final report: both searches done.", status: "completed",
      reply_to_message_id: 13, metadata: { message_kind: "push" } } }] : []),
  ]});
  const result = await collectTurnReplies({
    firstReply: "Two agents are running in parallel now.",
    baselineSeq: 10,
    fetchHistory: async () => history(),
    checkSubagents: async () => finalWritten
      ? { known: true, running: 0 }
      : { known: true, running: 2 },
    backgroundEvidence: true,
    quietMs: 100, finalQuietMs: 100, unknownQuietMs: 5_000,
    runningRecheckMs: 150,
    deadlineMs: Date.now() + 10_000,
  });
  assert.equal(result.replies.length, 2);
  assert.match(result.text, /Two agents are running/);
  assert.match(result.text, /Final report: both searches done\./);
  assert.equal(result.closedBy, "empty");
  // It waited through the silence instead of closing on intermediate.
  assert.ok(Date.now() - started >= 900);
});

test("collector: known-empty without background evidence closes immediately", async () => {
  const started = Date.now();
  const result = await collectTurnReplies({
    firstReply: "done",
    baselineSeq: 10,
    fetchHistory: async () => ({ chat_events: [] }),
    checkSubagents: async () => ({ known: true, running: 0 }),
    backgroundEvidence: false,
    quietMs: 10_000, finalQuietMs: 10_000,
    deadlineMs: Date.now() + 60_000,
  });
  assert.equal(result.text, "done");
  assert.equal(result.closedBy, "empty-fast");
  assert.ok(Date.now() - started < 1_000);
});

test("collector: unknown status shape waits quiet, then closes (no hang)", async () => {
  const started = Date.now();
  const result = await collectTurnReplies({
    firstReply: "done",
    baselineSeq: 10,
    fetchHistory: async () => ({ chat_events: [] }),
    checkSubagents: async () => ({ known: false, running: 0 }),
    backgroundEvidence: false,
    quietMs: 200, finalQuietMs: 200, unknownQuietMs: 5_000,
    deadlineMs: Date.now() + 10_000,
  });
  assert.equal(result.closedBy, "quiet");
  assert.ok(Date.now() - started >= 200);
  assert.ok(Date.now() - started < 2_000);
});

test("collector: absolute cap ends collection with what was collected", async () => {
  const result = await collectTurnReplies({
    firstReply: "intermediate",
    baselineSeq: 10,
    fetchHistory: async () => ({ chat_events: [] }),
    checkSubagents: async () => ({ known: true, running: 1 }),
    backgroundEvidence: true,
    quietMs: 100, finalQuietMs: 100, runningRecheckMs: 100,
    deadlineMs: Date.now() + 400,
  });
  assert.equal(result.closedBy, "cap");
  assert.equal(result.text, "intermediate");
});

test("sendToMuse integration: intermediate + push final both delivered", async () => {
  _resetThreadCache();
  const counters = { watchRows: 0, emitted: 0, statusChecks: 0,
    statusErrors: 0, watchErrors: 0, collectedReplies: 0 };
  const { text } = await sendToMuse("search both engines", {
    command: fake, threadId: "fake-thread-123", timeoutSeconds: 30,
    progressCounters: counters, progressStatusMinGapMs: 0,
    turnQuietMs: 100, turnFinalQuietMs: 100, turnRunningRecheckMs: 150,
    env: { FAKE_MUSE_MODE: "intermediate", FAKE_MUSE_DELAY_MS: "3000",
      FAKE_MUSE_STATE: join(tmpdir(), `fake-muse-turn-${process.pid}-${Date.now()}.json`) },
  }, undefined, () => {});
  assert.match(text, /Two agents are running in parallel now\./);
  assert.match(text, /Final report: both searches done\./);
  assert.equal(counters.collectedReplies, 2);
});

test("sendToMuse: TURN_COLLECT=off restores first-reply-only", async () => {
  _resetThreadCache();
  const { text } = await sendToMuse("search both engines", {
    command: fake, threadId: "fake-thread-123", timeoutSeconds: 30,
    turnCollectEnabled: false,
    env: { FAKE_MUSE_MODE: "intermediate", FAKE_MUSE_DELAY_MS: "3000",
      FAKE_MUSE_STATE: join(tmpdir(), `fake-muse-turn-off-${process.pid}-${Date.now()}.json`) },
  }, undefined, () => {});
  assert.equal(text, "Two agents are running in parallel now.");
  await sleep(950); // let fake phase expire for later tests
});
