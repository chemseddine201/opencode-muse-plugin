// Real progress events (0.9.0): commentary/presentation events from
// raw side-chat history surface during the turn, deduped and ordered;
// plain assistant messages (the reply) never leak as progress.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { extractProgressEvents, historyBaseline, elapsedLabel, presentationDetail } from "../src/progress.js";
import { sendToMuse, _resetThreadCache } from "../src/muse-cli.js";
import { createLanguageModel } from "../src/language-model.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const raw = { chat_events: [
  { seq: 12, event_name: "delta.presentation", payload: { display_text: "2 subagents running" } },
  { seq: 10, event_name: "message.assistant", payload: { display_text: "old", metadata: { message_kind: "commentary" } } },
  { seq: 11, event_name: "message.assistant", payload: { display_text: "Started 2 subagents", metadata: { message_kind: "commentary" } } },
  { seq: 13, event_name: "message.assistant", payload: { display_text: "final", status: "completed" } },
]};

test("extract: commentary+presentation only, ordered, deduped, baseline respected", () => {
  const seen = new Set();
  const first = extractProgressEvents(raw, 10, seen);
  assert.deepEqual(first.map((e) => e.text), ["Started 2 subagents", "2 subagents running"]);
  assert.deepEqual(extractProgressEvents(raw, 10, seen), []);
  assert.equal(historyBaseline(raw), 13);
  assert.equal(elapsedLabel(0, 19_000), "19s");
  assert.equal(elapsedLabel(0, 125_000), "2m 05s");
});

test("sendToMuse emits event-driven progress during slow turn (no polling)", async () => {
  // Pinned to the 0.9.2 blocking send (sendMode "wait"), whose exact
  // event set this test describes; the instant loop has its own test.
  _resetThreadCache();
  const events = [];
  const counters = { watchRows: 0, emitted: 0, statusChecks: 0,
    statusErrors: 0, watchErrors: 0 };
  const { text } = await sendToMuse("hello", {
    command: fake, threadId: "fake-thread-123", timeoutSeconds: 30, sendMode: "wait",
    progressCounters: counters, progressStatusMinGapMs: 0,
    env: { FAKE_MUSE_MODE: "slow", FAKE_MUSE_DELAY_MS: "1500" },
  }, undefined, (ev) => events.push(ev.text));
  assert.equal(text, "slow reply");
  assert.deepEqual([...events].sort(),
    ["Started 2 subagents", "fake worker 2: completed", "fake worker 2: running", "fake worker: completed", "fake worker: running"]);
  assert.ok(counters.watchRows >= 2 && counters.emitted === 5);
  assert.ok(counters.statusChecks >= 1 && counters.statusErrors === 0);
});

test("OpenCode stream: real progress lines in reasoning part before reply", async () => {
  _resetThreadCache();
  const model = createLanguageModel("muse-desktop", {
    command: fake, threadId: "fake-thread-123", timeoutSeconds: 30,
    heartbeatMs: 10_000, progressStatusMinGapMs: 0,
    env: { FAKE_MUSE_MODE: "slow", FAKE_MUSE_DELAY_MS: "1500" },
  });
  const { stream } = await model.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  const parts = [];
  for await (const part of stream) parts.push(part);
  const reasoning = parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("");
  assert.match(reasoning, /Started 2 subagents/);
  assert.match(reasoning, /fake worker: running/);
  const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("");
  assert.equal(text, "slow reply");
});

test("layered fallback: L1 rich detail, L2 standard text, malformed skipped", () => {
  const rich = { chat_events: [
    { seq: 20, event_name: "delta.presentation", payload: {
      id: "bt1", kind: "browser_task", display_text: "Browser task",
      data: { display_state: "running", current_site: "example.com" } } },
    // Same presentation re-sent (new seq, same id+content): not new.
    { seq: 21, event_name: "delta.presentation", payload: {
      id: "bt1", kind: "browser_task", display_text: "Browser task",
      data: { display_state: "running", current_site: "example.com" } } },
    // Updated state is new progress.
    { seq: 22, event_name: "delta.presentation", payload: {
      id: "bt1", kind: "browser_task", display_text: "Browser task",
      data: { display_state: "completed", current_site: "example.com" } } },
    // Unknown kind / changed structure: L2 display_text fallback.
    { seq: 23, event_name: "delta.presentation", payload: {
      kind: "future_kind", display_text: "2 subagents running",
      data: { whatever: 1 } } },
    // Malformed events never throw and never emit.
    { seq: 24, event_name: "delta.presentation", payload: null },
    { seq: 25, event_name: "message.assistant", payload: { metadata: null } },
    null,
  ]};
  const events = extractProgressEvents(rich, 19, new Set());
  assert.deepEqual(events.map((e) => [e.layer, e.text]), [
    [1, "Browser task — running — example.com"],
    [1, "Browser task — completed — example.com"],
    [2, "2 subagents running"],
  ]);
  assert.equal(presentationDetail(null), "");
  assert.equal(presentationDetail({ kind: "browser_task", data: "x" }), "");
});

test("history action events carry full per-action detail", async () => {
  const { enrichProgressText } = await import("../src/progress.js");
  const raw2 = { chat_events: [
    { seq: 30, event_name: "tool.call", payload: {
      activity_text: "Reading files",
      tool_call: { tool: "read", arguments: {
        files: ["src/a.js", "src/b.js", "src/c.js", "src/d.js"],
        query: "panel details" } } } },
    { seq: 31, event_name: "delta.presentation", payload: {
      kind: "file", display_text: "Opened",
      data: { path: "src/panel-events.js" } } },
  ]};
  const out = extractProgressEvents(raw2, 0, new Set());
  assert.equal(out.length, 2);
  assert.match(out[0].text, /tool: read/);
  assert.match(out[0].text, /Analyzed `src\/a\.js`/);
  assert.match(out[0].text, /\+1 more files/);
  assert.match(out[0].text, /query: panel details/);
  assert.match(out[1].text, /Analyzed `src\/panel-events\.js`/);
  assert.match(enrichProgressText("Searching",
    { data: { query: "dotMix framework", url: "https://example.com" } }),
    /query: dotMix framework/);
});

test("full details: file/command/query fields, commentary metadata, redaction", () => {
  const rich = { chat_events: [
    { seq: 30, event_name: "delta.presentation", payload: {
      id: "f1", kind: "file", display_text: "Editing project reference",
      data: { filename: "MEMORY.md", path: "~/memory/topics/dotmix.md" } } },
    { seq: 31, event_name: "message.assistant", payload: {
      display_text: "Checking workspace files",
      metadata: { message_kind: "commentary", tool_name: "read",
        files: ["~/workspace/pc.py", "~/workspace/pc.py.bak"] } } },
    { seq: 32, event_name: "delta.presentation", payload: {
      id: "b2", kind: "browser_task", display_text: "Searching",
      data: { display_state: "running", current_site: "google.com",
        query: "dotMix JavaScript framework" } } },
    { seq: 33, event_name: "message.assistant", payload: {
      display_text: "Calling server",
      metadata: { message_kind: "commentary",
        command: "curl -H 'Authorization: Bearer abc123secret' x" } } },
  ]};
  const events = extractProgressEvents(rich, 29, new Set());
  assert.deepEqual(events.map((e) => e.text), [
    "Editing project reference — Analyzed `MEMORY.md`"
      + " — Analyzed `~/memory/topics/dotmix.md`",
    "Checking workspace files — tool: read"
      + " · Analyzed `~/workspace/pc.py`"
      + " · Analyzed `~/workspace/pc.py.bak`",
    "Searching — running — google.com"
      + " — query: dotMix JavaScript framework",
    "Calling server — command: `curl -H 'Authorization: Bearer [redacted]' x`",
  ]);
});
