import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer, convertMessages, convertTools } from "../src/proxy.js";
import { _resetThreadCache } from "../src/muse-cli.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const TOKEN = "chd_testtoken";
let server;
let base;
let mode = "text";

before(async () => {
  _resetThreadCache();
  server = createProxyServer({
    token: TOKEN,
    providerOptions: {
      command: fake,
      threadId: "fake-thread-123",
      timeoutSeconds: 30,
      env: { FAKE_MUSE_MODE: "text" },
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

test("health is open, /v1 requires the bearer token", async () => {
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/v1/models`)).status, 401);
  assert.equal((await fetch(`${base}/v1/models`, {
    headers: { authorization: "Bearer wrong" },
  })).status, 401);
});

test("GET /v1/models lists only the default when nothing is discovered", async () => {
  const res = await fetch(`${base}/v1/models`, { headers: auth });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json.data.map((m) => m.id), ["chemseddine201"]);
  assert.equal(json.data[0].name, "Muse Desktop");
});

test("proxy lists and echoes manually configured models (env override)", async () => {
  _resetThreadCache();
  const envServer = createProxyServer({
    token: TOKEN,
    providerOptions: {
      command: fake, threadId: "fake-thread-123", timeoutSeconds: 30,
      env: { FAKE_MUSE_MODE: "text", OPENCODE_MUSE_PLUGIN_MODELS: "muse-spark-1.3|Muse Spark 1.3" },
    },
  });
  await new Promise((resolve) => envServer.listen(0, "127.0.0.1", resolve));
  const envBase = `http://127.0.0.1:${envServer.address().port}`;
  try {
    const list = await (await fetch(`${envBase}/v1/models`, { headers: auth })).json();
    assert.deepEqual(list.data.map((m) => m.id), ["chemseddine201", "muse-spark-1.3"]);
    assert.equal(list.data[1].name, "Muse Spark 1.3");
    const res = await fetch(`${envBase}/v1/chat/completions`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).model, "muse-spark-1.3");
    // Unknown model falls back to the default instead of inventing one.
    const unknown = await fetch(`${envBase}/v1/chat/completions`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "nope", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal((await unknown.json()).model, "chemseddine201");
  } finally {
    envServer.close();
  }
});

test("POST /v1/chat/completions returns OpenAI shape", async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      model: "chemseddine201",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.object, "chat.completion");
  assert.equal(json.choices[0].message.role, "assistant");
  assert.match(json.choices[0].message.content, /Hello from Muse/);
  assert.equal(json.choices[0].finish_reason, "stop");
  assert.ok(json.usage.total_tokens > 0);
});

test("streaming returns SSE chunks ending with [DONE]", async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: auth,
    body: JSON.stringify({
      model: "chemseddine201", stream: true,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /chat\.completion\.chunk/);
  assert.match(text, /Hello from Muse/);
  assert.match(text, /data: \[DONE\]/);
});

test("tool calls pass through the envelope protocol", async () => {
  // Dedicated server whose fake muse-cli replies with a tool-call envelope.
  _resetThreadCache();
  const toolServer = createProxyServer({
    token: TOKEN,
    providerOptions: {
      command: fake, threadId: "fake-thread-123", timeoutSeconds: 30,
      env: { FAKE_MUSE_MODE: "tool" },
    },
  });
  await new Promise((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${toolServer.address().port}/v1/chat/completions`, {
      method: "POST", headers: auth,
      body: JSON.stringify({
        model: "chemseddine201",
        messages: [{ role: "user", content: "read it" }],
        tools: [{
          type: "function",
          function: {
            name: "read", description: "Read a file",
            parameters: { type: "object", properties: { filePath: { type: "string" } } },
          },
        }],
      }),
    });
    const json = await res.json();
    assert.equal(json.choices[0].finish_reason, "tool_calls");
    const call = json.choices[0].message.tool_calls[0];
    assert.equal(call.type, "function");
    assert.equal(call.function.name, "read");
    assert.deepEqual(JSON.parse(call.function.arguments), { filePath: "src/index.js" });
  } finally {
    toolServer.close();
  }
});

test("bad requests get OpenAI-style errors", async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST", headers: auth, body: JSON.stringify({ model: "x" }),
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /messages/);
  assert.equal((await fetch(`${base}/nope`, { headers: auth })).status, 404);
});

test("convertMessages/convertTools shapes", () => {
  const prompt = convertMessages([
    { role: "system", content: "sys" },
    { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: "{\"filePath\":\"a\"}" } }] },
    { role: "tool", tool_call_id: "1", name: "read", content: "code" },
  ]);
  assert.equal(prompt[1].content[0].type, "tool-call");
  assert.deepEqual(prompt[1].content[0].input, { filePath: "a" });
  assert.equal(prompt[2].content[0].type, "tool-result");
  const tools = convertTools([{ type: "function", function: { name: "read", parameters: { type: "object" } } }]);
  assert.equal(tools[0].inputSchema.type, "object");
});
