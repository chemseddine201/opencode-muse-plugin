// Event-driven progress parsers (0.9.2): watch rows + defensive
// subagents.status shapes. No event, no line; reply never leaks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLineSplitter, subagentStatusLines, watchRowToProgress,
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
