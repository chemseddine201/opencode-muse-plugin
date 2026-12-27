// Incremental reader for the local OpenAI proxy's streaming response.
//
// The extend proxy requests `stream: true` from the local proxy and
// consumes it chunk by chunk. This keeps the Node fetch (undici) leg
// alive during long Muse turns: undici's default 300s headers/body
// inactivity timeouts previously killed any turn over ~5 minutes while
// subagents were still working, and the finished reply was lost.
// Heartbeat comment frames from the proxy are skipped; text and
// tool-call deltas are accumulated into a plain chat-completion object
// for openAiToGemini. A non-streaming JSON response (older proxy or
// test fakes) is accepted unchanged.

function emptyCompletion() {
  return {
    choices: [{
      message: { role: "assistant", content: "" },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function applyChunk(completion, chunk, onProgress) {
  if (chunk?.error) {
    throw new Error(chunk.error.message ?? "Muse Desktop local proxy error.");
  }
  const choice = chunk?.choices?.[0];
  if (!choice) return;
  const message = completion.choices[0].message;
  const delta = choice.delta ?? choice.message ?? {};
  if (typeof delta.content === "string") message.content += delta.content;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
    try { onProgress?.(delta.reasoning_content); } catch { /* best-effort */ }
  }
  for (const call of delta.tool_calls ?? []) {
    message.tool_calls ??= [];
    const index = call.index ?? message.tool_calls.length;
    const existing = message.tool_calls[index] ?? {
      id: call.id ?? `call_${index}`,
      type: "function",
      function: { name: "", arguments: "" },
    };
    if (call.id) existing.id = call.id;
    if (call.function?.name) existing.function.name += call.function.name;
    if (typeof call.function?.arguments === "string") {
      existing.function.arguments += call.function.arguments;
    }
    message.tool_calls[index] = existing;
  }
  if (choice.finish_reason) completion.choices[0].finish_reason = choice.finish_reason;
  if (chunk.usage) completion.usage = chunk.usage;
}

/**
 * Read a local-proxy response (SSE stream or plain JSON) to completion.
 * Returns a chat-completion object, or null when the body is unusable.
 * Throws only for an explicit SSE error frame from the proxy.
 */
export async function readOpenAiCompletion(response, onProgress) {
  const contentType = response.headers?.get?.("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return response.json().catch(() => null);
  }
  if (!response.body?.getReader) {
    const text = await response.text().catch(() => "");
    return parseSseText(text, onProgress);
  }
  const completion = emptyCompletion();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      applyFrame(completion, frame, onProgress);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) applyFrame(completion, buffer, onProgress);
  return completion;
}

function parseSseText(text, onProgress) {
  const completion = emptyCompletion();
  for (const frame of String(text ?? "").split("\n\n")) applyFrame(completion, frame, onProgress);
  return completion;
}

function applyFrame(completion, frame, onProgress) {
  for (const line of String(frame).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue; // heartbeat comments etc.
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let chunk = null;
    try { chunk = JSON.parse(data); } catch { continue; }
    applyChunk(completion, chunk, onProgress);
  }
}
