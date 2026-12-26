import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, chunkText, parseReply, extractReplyText, extractSessionId, serializePrompt } from "../src/core.js";

const tools = [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }];

test("serializePrompt renders roles, tool calls and results", () => {
  const out = serializePrompt([
    { role: "system", content: "be helpful" },
    { role: "user", content: [{ type: "text", text: "fix it" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "1", toolName: "read", input: { filePath: "a.js" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "1", toolName: "read", output: { type: "text", value: "code" } }] },
  ]);
  assert.match(out, /--- SYSTEM ---\nbe helpful/);
  assert.match(out, /tool call read/);
  assert.match(out, /tool result read/);
});

test("buildPrompt includes strict JSON protocol and tool list when tools exist", () => {
  const p = buildPrompt({ prompt: [{ role: "user", content: "hi" }], tools });
  assert.match(p, /"type":"tool_calls"/);
  assert.match(p, /"name":"read"/);
  assert.match(p, /IS how you act locally/);
});

test("buildPrompt without tools asks for unified diff", () => {
  const p = buildPrompt({ prompt: [{ role: "user", content: "hi" }], tools: [] });
  assert.match(p, /unified diff/);
});

test("chunkText respects limit and reassembles", () => {
  const text = ("line of code here\n").repeat(2000);
  const chunks = chunkText(text, 10000);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 10000));
  assert.equal(chunks.join("\n").split("line of code here").length - 1, 2000);
});

test("parseReply accepts text envelope and tool calls, rejects unknown tools", () => {
  assert.deepEqual(parseReply('{"type":"text","text":"done"}', tools), { kind: "text", text: "done" });
  const tc = parseReply('{"type":"tool_calls","calls":[{"name":"read","input":{"filePath":"x"}}]}', tools);
  assert.equal(tc.kind, "tool_calls");
  assert.equal(tc.calls[0].name, "read");
  const bad = parseReply('{"type":"tool_calls","calls":[{"name":"nope","input":{}}]}', tools);
  assert.equal(bad.kind, "text");
  assert.equal(parseReply("plain answer", tools).kind, "text");
  assert.equal(parseReply('```json\n{"type":"text","text":"fenced"}\n```', tools).text, "fenced");
});

test("extractReplyText / extractSessionId shapes", () => {
  assert.equal(extractReplyText({ sent: true, reply: { text: "hi" } }), "hi");
  assert.equal(extractReplyText({ sent: true }), null);
  assert.equal(extractSessionId({ session_id: "abc-123" }), "abc-123");
  assert.equal(extractSessionId({ session: { id: "xyz-789" } }), "xyz-789");
  assert.equal(extractSessionId({ ok: true }), null);
});
