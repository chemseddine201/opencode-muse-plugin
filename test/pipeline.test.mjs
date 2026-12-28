// One pipeline: watch instant + history on meaningful events only,
// explicit-end close, counters + --log in every leg.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatProgressCounters, isMeaningfulWatchRow, newProgressCounters,
} from "../src/progress-events.js";
import { collectTurnReplies } from "../src/turn-completion.js";
import { parseArgs } from "../src/installer-cli.js";

test("meaningful rows: lifecycle/presentation yes, token stream no", () => {
  const row = (event, text = "") => JSON.stringify({ event, seq: 1, text });
  assert.equal(isMeaningfulWatchRow(row("subagent.started")), true);
  assert.equal(isMeaningfulWatchRow(row("delta.presentation")), true);
  assert.equal(isMeaningfulWatchRow(row("message.assistant")), true);
  assert.equal(isMeaningfulWatchRow(row("agent.status", "worker-1 completed")), true);
  assert.equal(isMeaningfulWatchRow(row("delta.text_append", "tok")), false);
  assert.equal(isMeaningfulWatchRow(row("chat.stream", "tok")), false);
  assert.equal(isMeaningfulWatchRow(row("agent.status", "thinking")), false);
  assert.equal(isMeaningfulWatchRow("not json"), false);
});

test("counters line carries watchSpawns/historyReads/closedBy", () => {
  const c = newProgressCounters();
  Object.assign(c, { watchSpawns: 1, historyReads: 3,
    collectedReplies: 2, closedBy: "empty", collectMs: 42 });
  const line = formatProgressCounters(c);
  assert.match(line, /watchSpawns=1/);
  assert.match(line, /historyReads=3/);
  assert.match(line, /collectedReplies=2/);
  assert.match(line, /closedBy=empty/);
});

test("--log parses for serve-extend", () => {
  const opts = parseArgs(["serve-extend", "--computer-use",
    "--log", "D:\\Muse\\Romanov\\muse.log"]);
  assert.equal(opts.logPath, "D:\\Muse\\Romanov\\muse.log");
  assert.equal(parseArgs(["serve", "--log=x.log"]).logPath, "x.log");
});

test("unknown status + final report collected: closes on short quiet", async () => {
  const raw = { chat_events: [
    { seq: 2, event_name: "message.assistant",
      payload: { content: "intermediate" } },
    { seq: 3, event_name: "message.assistant",
      payload: { content: "final report" } },
  ] };
  const started = Date.now();
  const result = await collectTurnReplies({
    firstReply: "intermediate",
    baselineSeq: 1,
    fetchHistory: async () => raw,
    checkSubagents: async () => ({ known: false, running: 0 }),
    activity: { lastAt: () => 0, subscribe: () => () => {} },
    backgroundEvidence: () => true,
    quietMs: 50, finalQuietMs: 50, unknownQuietMs: 60_000,
    runningRecheckMs: 50, deadlineMs: Date.now() + 5_000,
  });
  assert.equal(result.text, "intermediate\n\nfinal report");
  assert.ok(Date.now() - started < 2_000,
    "must not sit out the 60s unknown quiet after the final report");
});

test("renderer: stage title + checklist like native Antigravity", async () => {
  const { createProgressRenderer } = await import("../src/progress-events.js");
  const r = createProgressRenderer({ startedAt: 0 });
  assert.equal(r.render({ kind: "commentary", text: "Inspecting pages" }, 5_000),
    "\n**[5s] Inspecting pages**\n");
  assert.equal(r.render({ kind: "subagent", text: "worker-1: running" }, 6_000),
    "- [ ] [6s] worker-1: running\n");
  assert.equal(r.render({ kind: "subagent", text: "worker-1: completed" }, 9_000),
    "- [x] [9s] worker-1: completed\n");
});
