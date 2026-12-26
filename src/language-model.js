// AI SDK LanguageModelV3 implementation backed by muse-cli.
// Streaming is "buffered": muse-cli send returns the complete reply, which is
// then emitted as stream parts. There is no token-by-token streaming.
import { randomUUID } from "node:crypto";
import { buildPrompt, parseReply, estimateTokens, PROVIDER_ID } from "./core.js";
import { sendToMuse, resolveOptions } from "./muse-cli.js";
import { logRawReply } from "./debug.js";

async function generate(modelId, options, providerOptions) {
  const opts = resolveOptions(providerOptions);
  const promptText = buildPrompt({
    prompt: options.prompt,
    tools: options.tools,
    toolChoice: options.toolChoice,
    toolCallsEnabled: opts.toolCallsEnabled,
    modelId,
    env: providerOptions.env,
  });
  const { text } = await sendToMuse(promptText, providerOptions, options.abortSignal);
  const parsed = parseReply(text, opts.toolCallsEnabled ? options.tools : []);
  logRawReply({ source: "opencode", rawText: text, parsed, promptText });
  const usage = {
    inputTokens: { total: estimateTokens(promptText), noCache: estimateTokens(promptText), cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: estimateTokens(text), text: estimateTokens(text), reasoning: 0 },
  };
  if (parsed.kind === "tool_calls") {
    return {
      content: parsed.calls.map((c) => ({
        type: "tool-call",
        toolCallId: `opencode-muse-plugin-${randomUUID()}`,
        toolName: c.name,
        input: JSON.stringify(c.input),
      })),
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage,
      warnings: [],
      promptText,
      rawText: text,
    };
  }
  return {
    content: [{ type: "text", text: parsed.text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage,
    warnings: [],
    promptText,
    rawText: text,
  };
}

export function createLanguageModel(modelId = "chemseddine201", providerOptions = {}) {
  return {
    specificationVersion: "v3",
    provider: PROVIDER_ID,
    modelId,
    supportedUrls: {},
    async doGenerate(options) {
      const { promptText, rawText, ...result } = await generate(modelId, options, providerOptions);
      return result;
    },
    async doStream(options) {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          try {
            const result = await generate(modelId, options, providerOptions);
            for (const part of result.content) {
              if (part.type === "text") {
                const id = "opencode-muse-plugin-text";
                controller.enqueue({ type: "text-start", id });
                // Emit in slices so UIs render progressively once the reply lands.
                for (let i = 0; i < part.text.length; i += 2000) {
                  controller.enqueue({ type: "text-delta", id, delta: part.text.slice(i, i + 2000) });
                }
                controller.enqueue({ type: "text-end", id });
              } else if (part.type === "tool-call") {
                controller.enqueue({
                  type: "tool-input-start",
                  id: part.toolCallId,
                  toolName: part.toolName,
                });
                controller.enqueue({ type: "tool-input-delta", id: part.toolCallId, delta: part.input });
                controller.enqueue({ type: "tool-input-end", id: part.toolCallId });
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: part.toolCallId,
                  toolName: part.toolName,
                  input: part.input,
                });
              }
            }
            controller.enqueue({
              type: "finish",
              finishReason: result.finishReason,
              usage: result.usage,
            });
          } catch (error) {
            controller.enqueue({ type: "error", error });
          } finally {
            controller.close();
          }
        },
      });
      return { stream };
    },
  };
}
