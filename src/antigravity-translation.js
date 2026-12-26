// Gemini/Cloud Code envelope translation for Antigravity extend mode.
// Pure functions only: no network, no logging, no credentials.
import { MODEL_ID } from "./core.js";

// --- Generation translation (Gemini envelope <-> our OpenAI proxy) --------

export function isOurGeneration(body, modelId = MODEL_ID, placeholder = null) {
  if (!body || typeof body !== "object") return false;
  const placeholders = Array.isArray(placeholder) ? placeholder : [placeholder];
  return body.model === modelId
    || body.model === `${modelId}-low` || body.model === `${modelId}-medium`
    || body.model === `${modelId}-high`
    || placeholders.includes(body.model);
}

function partsToText(parts) {
  return (Array.isArray(parts) ? parts : [])
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Cloud Code generation envelope -> OpenAI chat-completions body. */
export function geminiToOpenAi(body, modelId = MODEL_ID) {
  const req = body?.request ?? {};
  const messages = [];
  const system = partsToText(req.systemInstruction?.parts);
  if (system) messages.push({ role: "system", content: system });
  for (const content of Array.isArray(req.contents) ? req.contents : []) {
    const role = content?.role === "model" ? "assistant" : "user";
    const texts = [];
    const toolCalls = [];
    for (const part of Array.isArray(content?.parts) ? content.parts : []) {
      if (typeof part?.text === "string" && part.text) texts.push(part.text);
      else if (part?.functionCall?.name) {
        toolCalls.push({
          id: `call_${toolCalls.length}`,
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      } else if (part?.functionResponse?.name) {
        messages.push({
          role: "tool",
          name: part.functionResponse.name,
          tool_call_id: "",
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }
    if (texts.length || toolCalls.length) {
      const msg = { role, content: texts.join("\n") || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    }
  }
  if (!messages.some((m) => m.role !== "system")) {
    messages.push({ role: "user", content: "" });
  }
  const tools = [];
  for (const tool of Array.isArray(req.tools) ? req.tools : []) {
    for (const fn of Array.isArray(tool?.functionDeclarations) ? tool.functionDeclarations : []) {
      if (fn?.name) {
        tools.push({
          type: "function",
          function: {
            name: fn.name,
            description: fn.description ?? "",
            parameters: fn.parameters ?? { type: "object", properties: {} },
          },
        });
      }
    }
  }
  return { model: modelId, messages, ...(tools.length ? { tools } : {}), stream: false };
}

/** OpenAI chat-completion -> Cloud Code/Gemini generation response. */
export function openAiToGemini(completion) {
  const message = completion?.choices?.[0]?.message ?? {};
  const parts = [];
  if (typeof message.content === "string" && message.content) {
    parts.push({ text: message.content });
  }
  for (const call of message.tool_calls ?? []) {
    let args = call.function?.arguments ?? {};
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { args = { raw: args }; }
    }
    parts.push({ functionCall: { name: call.function?.name ?? "", args } });
  }
  if (!parts.length) parts.push({ text: "" });
  return {
    response: {
      candidates: [{
        content: { role: "model", parts },
        finishReason: message.tool_calls?.length ? "STOP" : "STOP",
        index: 0,
      }],
      usageMetadata: {
        promptTokenCount: completion?.usage?.prompt_tokens ?? 0,
        candidatesTokenCount: completion?.usage?.completion_tokens ?? 0,
        totalTokenCount: completion?.usage?.total_tokens ?? 0,
      },
    },
  };
}

