// Event-driven progress parsers (0.9.2): watch rows + defensive
// subagents.status shapes. No event, no line; reply never leaks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLineSplitter, createProgressRenderer, subagentStatusLines,
  watchRowToProgress,
} from "../src/progress-events.js";
import { geminiProgressFrame } from "../src/antigravity-translation.js";

test("watch rows: activity emitted once, reply events never leak", () => {
  const seen = new Set();
  const row = JSON.stringify({ event: "agent.status", seq: 1,
    activity_text: "Running tests" });
  assert.equal(watchRowToProgress(row, seen).text, "Running tests");
  assert.equal(watchRowToProgress(row, seen), null); // deduped
  for (const event of ["delta.text_append", "message.assistant",
    "sessions.updated"]) {
    assert.equal(watchRowToProgress(
      JSON.stringify({ event, seq: 2, text: "reply" }), seen), null);
  }
  assert.equal(watchRowToProgress("not json", seen), null);
  assert.equal(watchRowToProgress(
    JSON.stringify({ event: "agent.status", seq: 3 }), seen), null);
});

test("line splitter: partial chunks reassembled", () => {
  const lines = [];
  const s = createLineSplitter((l) => lines.push(l));
  s.push('{"a":1}\n{"b"');
  s.push(':2}\n');
  s.flush();
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test("subagents.status: defensive shapes, changes only", () => {
  const state = new Map();
  assert.deepEqual(subagentStatusLines({ running: 2 }, state)
    .map((e) => e.text), ["2 subagents running"]);
  assert.deepEqual(subagentStatusLines({ running: 2 }, state), []);
  assert.deepEqual(subagentStatusLines({ running: 1 }, state)
    .map((e) => e.text), ["1 subagent running"]);

  const agents = new Map();
  const shape = { agents: [{ id: "a1", name: "worker-1", status: "running" }] };
  assert.deepEqual(subagentStatusLines(shape, agents).map((e) => e.text),
    ["worker-1: running"]);
  assert.deepEqual(subagentStatusLines(shape, agents), []);
  shape.agents[0].status = "completed";
  assert.deepEqual(subagentStatusLines(shape, agents).map((e) => e.text),
    ["worker-1: completed"]);

  // Proven subagents.list shape: result.active/recent, prompt label.
  const listState = new Map();
  const list = { ok: true, result: { active_count: 1, recent_count: 1,
    active: [{ agent_id: "a9", parent_agent_id: "root", status: "running",
      prompt: "Fix the panel details\nmore" }],
    recent: [{ agent_id: "a8", status: "completed", prompt: "Old task" }] } };
  assert.deepEqual(subagentStatusLines(list, listState).map((e) => e.text),
    ["Fix the panel details: running", "Old task: completed"]);
  assert.deepEqual(subagentStatusLines(list, listState), []);

  // Unknown/malformed shapes: no invented lines.
  for (const bad of [null, 42, "x", {}, { agents: "no" },
    { agents: [null, {}] }]) {
    assert.deepEqual(subagentStatusLines(bad, new Map()), []);
  }
});

test("gemini progress frame: visible text, no finishReason", () => {
  const frame = geminiProgressFrame("hello\n");
  const candidate = frame.response.candidates[0];
  assert.equal(candidate.finishReason, undefined);
  assert.deepEqual(candidate.content.parts, [{ text: "hello\n" }]);
});

test("renderer: list lines, identical progress emitted once", () => {
  const r = createProgressRenderer({ startedAt: 0 });
  // Markdown list items render on separate lines in Antigravity;
  // plain "[29s] text\n" collapsed into one wall of text.
  assert.equal(r.render({ text: "online" }, 29_000), "- [x] [29s] online\n");
  assert.equal(r.render({ text: "Running audit tests" }, 35_000),
    "- [ ] [35s] Running audit tests\n");
  assert.equal(r.render({ text: "Running audit tests" }, 82_000), null);
  assert.equal(r.render({ text: "running audit tests" }, 84_000), null);
  assert.equal(r.render({ text: "" }, 90_000), null);
  assert.equal(r.separator(), "\n"); // blank line before final answer
  assert.equal(createProgressRenderer({ startedAt: 0 }).separator(), "");
});

test("renderer: still-working only after long silence, with backoff", () => {
  const r = createProgressRenderer({ startedAt: 0 });
  r.render({ text: "Checking workspace files" }, 103_000);
  // Screenshot case: still-working at +30/+60/+90s was spam.
  assert.equal(r.stillWorking(135_000), null);
  assert.equal(r.stillWorking(162_000), null);
  assert.equal(r.stillWorking(163_000), "- [ ] [2m 43s] Still working…\n");
  assert.equal(r.stillWorking(193_000), null); // next gap is 120s
  assert.equal(r.stillWorking(283_000), "- [ ] [4m 43s] Still working…\n");
  assert.equal(r.stillWorking(403_000), null); // next gap is 240s cap
  // Real progress resets the backoff.
  r.render({ text: "Editing project reference" }, 410_000);
  assert.equal(r.stillWorking(469_000), null);
  assert.equal(r.stillWorking(470_000), "- [ ] [7m 50s] Still working…\n");
});

test("action rows are history-worthy; token rows are not", async () => {
  const { isHistoryWorthyWatchRow, isMeaningfulWatchRow } =
    await import("../src/progress-events.js");
  const action = JSON.stringify({ event: "agent.activity", seq: 5,
    activity_text: "Reading src/panel-events.js" });
  assert.equal(isHistoryWorthyWatchRow(action), true);
  assert.equal(isMeaningfulWatchRow(action), false);
  assert.equal(isHistoryWorthyWatchRow(JSON.stringify(
    { event: "delta.text_append", text: "tok" })), false);
  const rich = watchRowToProgress(JSON.stringify({
    event: "agent.activity", seq: 6, activity_text: "Running",
    tool_call: { tool: "exec", arguments: { command: "npm test" } },
  }), new Set());
  assert.match(rich.text, /tool: exec/);
  assert.match(rich.text, /command: `npm test`/);
  const subs = subagentStatusLines({ agents: [{
    id: "w1", name: "worker-1", status: "running",
    task: "Search Google for dotMix", tool: "browser",
    query: "dotMix JavaScript framework" }] }, new Map());
  assert.match(subs[0].text, /worker-1: running/);
  assert.match(subs[0].text, /task: Search Google for dotMix/);
  assert.match(subs[0].text, /query: dotMix JavaScript framework/);
});
