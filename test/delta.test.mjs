import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLanguageModel } from "../src/language-model.js";
import { planDelta, _resetDeltaState } from "../src/delta.js";
import { _resetThreadCache } from "../src/muse-cli.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");

beforeEach(() => {
  _resetThreadCache();
  _resetDeltaState();
});

function model(mode = "text", extra = {}) {
  const log = join(mkdtempSync(join(process.cwd(), ".tmp-opencode-muse-plugin-")), "log.jsonl");
  const m = createLanguageModel("muse-desktop", {
    command: fake,
    env: { FAKE_MUSE_MODE: mode, FAKE_MUSE_LOG: log },
    timeoutSeconds: 30,
    chunkChars: 100000, // one send per turn so prompt sizes are comparable
    ...extra,
  });
  const sends = () =>
    readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l))
      .filter((c) => c[0] === "send").map((c) => c[1]);
  return { m, sends };
}

// A long prior history + a fat tool schema: the old full-resend cost.
const history = [
  { role: "system", content: "You are in a big project. " + "context ".repeat(200) },
  ...Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `OLD_MARKER_${i} ` + "lorem ipsum dolor sit amet ".repeat(30),
  })),
];
const tools = [{
  type: "function",
  name: "read",
  description: "Read a file",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "SCHEMA_MARKER " + "schema detail ".repeat(100) },
    },
    required: ["path"],
  },
}];

test("second turn sends only the delta: materially smaller, no old history, no schemas", async () => {
  const { m, sends } = model();
  await m.doGenerate({ prompt: history, tools });
  const turn2 = [
    ...history,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "read", input: { path: "a.js" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "read", output: "NEW_MARKER file contents" }] },
  ];
  const res = await m.doGenerate({ prompt: turn2, tools });
  assert.equal(res.content[0].text, "Hello from Muse (fake)");

  const [first, second] = sends();
  console.log(`delta prompt sizes: turn1=${first.length} chars, turn2=${second.length} chars (${Math.round((second.length / first.length) * 100)}% of full)`);
  assert.ok(second.length < first.length * 0.4, `turn2 ${second.length} should be <40% of turn1 ${first.length}`);
  assert.match(first, /OLD_MARKER_0/);
  assert.match(first, /SCHEMA_MARKER/);
  assert.doesNotMatch(second, /OLD_MARKER_/);
  assert.doesNotMatch(second, /SCHEMA_MARKER/);
  assert.match(second, /NEW_MARKER/);
  assert.match(second, /unchanged — schemas already sent earlier/);
  assert.match(second, /read/); // tool names still listed
  assert.match(second, /"type":"tool_calls"/); // protocol still explicit
});

test("changed tool schemas are resent in full on a delta turn", async () => {
  const { m, sends } = model();
  await m.doGenerate({ prompt: history, tools });
  const changedTools = [{
    ...tools[0],
    inputSchema: { type: "object", properties: { path: { type: "string", description: "NEW_SCHEMA_MARKER" } } },
  }];
  await m.doGenerate({
    prompt: [...history, { role: "user", content: "NEW_MARKER next question" }],
    tools: changedTools,
  });
  const second = sends()[1];
  assert.match(second, /NEW_SCHEMA_MARKER/);
  assert.doesNotMatch(second, /OLD_MARKER_/); // messages still delta
});

test("mismatch in prior history falls back to full snapshot + schemas", async () => {
  const { m, sends } = model();
  await m.doGenerate({ prompt: history, tools });
  const altered = history.map((msg, i) =>
    i === 3 ? { ...msg, content: "ALTERED_MARKER " + "x".repeat(500) } : msg);
  await m.doGenerate({
    prompt: [...altered, { role: "user", content: "NEW_MARKER next question" }],
    tools,
  });
  const second = sends()[1];
  assert.match(second, /CONVERSATION SNAPSHOT/);
  assert.match(second, /OLD_MARKER_0/);
  assert.match(second, /ALTERED_MARKER/);
  assert.match(second, /SCHEMA_MARKER/);
});

test("identical or shorter prompt (retry/compaction) falls back to full", () => {
  const key = "unit";
  const p1 = planDelta({ key, prompt: history, tools });
  assert.equal(p1.mode, "full");
  p1.commit();
  assert.equal(planDelta({ key, prompt: history, tools }).mode, "full"); // identical retry
  assert.equal(planDelta({ key, prompt: history.slice(0, 5), tools }).mode, "full"); // compacted
  const delta = planDelta({ key, prompt: [...history, { role: "user", content: "next" }], tools });
  assert.equal(delta.mode, "delta");
  assert.equal(delta.messages.length, 1);
  assert.equal(delta.includeToolSchemas, false);
});

test("delta disabled via option always sends full history", async () => {
  const { m, sends } = model("text", { deltaEnabled: false });
  await m.doGenerate({ prompt: history, tools });
  await m.doGenerate({
    prompt: [...history, { role: "user", content: "NEW_MARKER next question" }],
    tools,
  });
  const second = sends()[1];
  assert.match(second, /OLD_MARKER_0/);
  assert.match(second, /SCHEMA_MARKER/);
});

test("tool calls still work on a delta turn", async () => {
  const { m } = model("tool");
  await m.doGenerate({ prompt: history, tools });
  const res = await m.doGenerate({
    prompt: [...history, { role: "user", content: "read src/index.js" }],
    tools,
  });
  assert.equal(res.finishReason.unified, "tool-calls");
  assert.equal(res.content[0].toolName, "read");
});

test("lastUserText: only a trailing user message, text parts only", async () => {
  const { lastUserText } = await import("../src/delta.js");
  assert.equal(lastUserText([
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "Fix it" },
      { type: "tool-result", output: "secret-ish" }] },
  ]), "Fix it");
  assert.equal(lastUserText([
    { role: "user", content: "old" },
    { role: "tool", content: "result" },
  ]), "", "tool-result continuation has no new user bubble");
  assert.equal(lastUserText([]), "");
});
