import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrompt, parseReply, repairInput } from "../src/core.js";
import { logRawReply } from "../src/debug.js";

// OpenCode 2.x read tool schema uses `path` (verified against real 2.6.7);
// models trained on other harnesses often guess `filePath`.
const readTool = {
  type: "function", name: "read", description: "Read a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const bashTool = {
  type: "function", name: "bash", description: "Run a command",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};
const tools = [readTool, bashTool];

test("strict envelope still parses", () => {
  const r = parseReply('{"type":"tool_calls","calls":[{"name":"read","input":{"path":"a.js"}}]}', tools);
  assert.equal(r.kind, "tool_calls");
  assert.deepEqual(r.calls[0], { name: "read", input: { path: "a.js" } });
});

test("filePath guess is repaired to schema key path", () => {
  const r = parseReply('{"type":"tool_calls","calls":[{"name":"read","input":{"filePath":"src/index.js"}}]}', tools);
  assert.equal(r.kind, "tool_calls");
  assert.deepEqual(r.calls[0].input, { path: "src/index.js" });
});

test("repair does not touch schemas that really want filePath", () => {
  const t = { name: "read", inputSchema: { properties: { filePath: { type: "string" } } } };
  assert.deepEqual(repairInput({ filePath: "x" }, t), { filePath: "x" });
  assert.deepEqual(repairInput({ cmd: "ls" }, bashTool), { command: "ls" });
});

test("prose-wrapped and fenced envelopes parse", () => {
  const prose = 'Sure, let me read it:\n{"type":"tool_calls","calls":[{"name":"read","input":{"path":"a.js"}}]}\nDone.';
  assert.equal(parseReply(prose, tools).kind, "tool_calls");
  const fenced = '```json\n{"type":"tool_calls","calls":[{"name":"read","input":{"path":"a.js"}}]}\n```';
  assert.equal(parseReply(fenced, tools).kind, "tool_calls");
});

test("alternate envelope shapes parse", () => {
  const shapes = [
    '{"tool_calls":[{"name":"read","arguments":{"path":"a.js"}}]}',
    '{"calls":[{"tool":"read","args":{"path":"a.js"}}]}',
    '{"name":"read","input":{"path":"a.js"}}',
    '{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a.js\\"}"}}]}',
    '{"type":"tool_calls","calls":[{"name":"read","input":"{\\"path\\":\\"a.js\\"}"}]}',
  ];
  for (const shape of shapes) {
    const r = parseReply(shape, tools);
    assert.equal(r.kind, "tool_calls", shape);
    assert.deepEqual(r.calls[0].input, { path: "a.js" }, shape);
  }
});

test("unknown tools and garbage still degrade to text", () => {
  assert.equal(parseReply('{"type":"tool_calls","calls":[{"name":"rm_rf","input":{}}]}', tools).kind, "text");
  assert.equal(parseReply("I cannot access your files.", tools).kind, "text");
  assert.equal(parseReply('{"type":"text","text":"hi"}', tools).text, "hi");
});

test("prompt tells the model emitting tool calls IS acting locally", () => {
  const p = buildPrompt({ prompt: [{ role: "user", content: "read a.js" }], tools });
  assert.match(p, /IS how you act locally/);
  assert.match(p, /Do NOT refuse or say you cannot access/);
  assert.match(p, /never repeat the identical failing call/i);
  assert.match(p, /"path"/);
  assert.doesNotMatch(p, /You do NOT have access/);
});

test("tool results are fed back in the snapshot for the next turn", () => {
  const p = buildPrompt({
    prompt: [
      { role: "user", content: "read a.js" },
      { role: "assistant", content: [{ type: "tool-call", toolName: "read", toolCallId: "1", input: { path: "a.js" } }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "read", toolCallId: "1", output: "SECRET" }] },
    ],
    tools,
  });
  assert.match(p, /tool result read/);
  assert.match(p, /SECRET/);
});

test("debug log writes raw reply when env var set, silent otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-muse-plugin-debug-"));
  const path = join(dir, "debug.log");
  logRawReply(
    { source: "test", rawText: '{"type":"text","text":"hi"}', parsed: { kind: "text" }, promptText: "p" },
    { CHEMSEDDINE201_DEBUG_LOG: path },
  );
  const content = readFileSync(path, "utf8");
  assert.match(content, /parsed=text/);
  assert.match(content, /raw reply/);
  logRawReply({ source: "test", rawText: "x", parsed: { kind: "text" } }, {}); // no throw
});
