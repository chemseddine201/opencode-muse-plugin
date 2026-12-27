// Long-turn connection tests (0.9.0): every leg must emit bytes
// immediately and heartbeat while a slow Muse turn runs, then still
// deliver the final reply intact. Regression for the lost-reply bug
// where fully buffered legs were killed by idle/header timeouts while
// subagents completed server-side.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/proxy.js";
import { createExtendServer } from "../src/antigravity-extend.js";
import { createLanguageModel } from "../src/language-model.js";
import { resolveOptions, _resetThreadCache } from "../src/muse-cli.js";
import { readOpenAiCompletion } from "../src/antigravity-stream.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
const slowOptions = {
  command: fake,
  threadId: "fake-thread-123",
  timeoutSeconds: 30,
  heartbeatMs: 50,
  env: { FAKE_MUSE_MODE: "slow", FAKE_MUSE_DELAY_MS: "2000" },
};

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test("defaults: 30min turn budget, 15s heartbeat", () => {
  const opts = resolveOptions({}, {});
  assert.equal(opts.timeoutSeconds, 1800);
  assert.equal(opts.heartbeatMs, 15_000);
  assert.equal(resolveOptions({ heartbeatSeconds: 0 }, {}).heartbeatMs, 0);
});

test("proxy stream: first byte + heartbeats long before slow reply, reply intact", async () => {
  _resetThreadCache();
  const server = createProxyServer({ token: "test-token", providerOptions: slowOptions });
  assert.equal(server.requestTimeout, 0);
  assert.equal(server.timeout, 0);
  const base = await listen(server);
  try {
    const t0 = Date.now();
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-desktop", stream: true,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let firstByteAt = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstByteAt === null) firstByteAt = Date.now() - t0;
      text += decoder.decode(value, { stream: true });
    }
    assert.ok(firstByteAt < 1000, `first byte took ${firstByteAt}ms, reply needs ~2000ms`);
    assert.match(text, /: keep-alive/);
    assert.match(text, /slow reply/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    server.close();
  }
});

test("extend stream: heartbeat reaches Antigravity before slow local reply", async () => {
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /127\.0\.0\.1:8787/);
    assert.equal(JSON.parse(init.body).stream, true);
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(": keep-alive\n\n"));
        await new Promise((r) => setTimeout(r, 600));
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: "from muse" }, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  };
  const server = createExtendServer({
    token: "test-token", fetchImpl, statePath: null,
    providerOptions: { heartbeatMs: 50 },
  });
  assert.equal(server.requestTimeout, 0);
  assert.equal(server.timeout, 0);
  const base = await listen(server);
  try {
    const t0 = Date.now();
    const res = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-desktop",
        request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      }),
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let firstByteAt = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstByteAt === null) firstByteAt = Date.now() - t0;
      text += decoder.decode(value, { stream: true });
    }
    assert.ok(firstByteAt < 1000, `first byte took ${firstByteAt}ms, reply needs ~2000ms`);
    assert.match(text, /: keep-alive/);
    assert.match(text, /from muse/);
  } finally {
    server.close();
  }
});

test("language model stream: reasoning heartbeat before slow reply", async () => {
  _resetThreadCache();
  const m = createLanguageModel("muse-desktop", slowOptions);
  const { stream } = await m.doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    tools: [],
  });
  const parts = [];
  const times = [];
  const t0 = Date.now();
  for await (const p of stream) {
    parts.push(p);
    times.push(Date.now() - t0);
  }
  const firstReasoning = parts.findIndex((p) => p.type === "reasoning-delta");
  const firstText = parts.findIndex((p) => p.type === "text-delta");
  assert.ok(firstReasoning !== -1 && times[firstReasoning] < 1000);
  assert.ok(parts.filter((p) => p.type === "reasoning-delta").length >= 2);
  assert.ok(firstText > firstReasoning);
  assert.match(parts[firstText].delta, /slow reply/);
  assert.equal(parts.at(-1).type, "finish");
});

test("readOpenAiCompletion accumulates SSE text and tool calls, skips heartbeats", async () => {
  const sse = [
    ": keep-alive",
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "" } }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: "{\"file" } }] } }] })}`,
    "",
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "Path\":\"x\"}" } }] }, finish_reason: "tool_calls" }] })}`,
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const completion = await readOpenAiCompletion(new Response(sse, {
    headers: { "content-type": "text/event-stream" },
  }));
  assert.equal(completion.choices[0].finish_reason, "tool_calls");
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, "read");
  assert.equal(
    completion.choices[0].message.tool_calls[0].function.arguments,
    "{\"filePath\":\"x\"}",
  );
});
