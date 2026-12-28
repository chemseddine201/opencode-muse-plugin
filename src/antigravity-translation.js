// Gemini/Cloud Code envelope translation for Antigravity extend mode.
// Pure functions only: no network, no logging, no credentials.
import { MODEL_ID } from "./core.js";

// --- Generation translation (Gemini envelope <-> our OpenAI proxy) --------

/** Raw requested model value: top-level or nested request.model. */
export function requestedModelValue(body) {
  if (!body || typeof body !== "object") return null;
  const value = body.model ?? body.request?.model ?? null;
  if (value && typeof value === "object") {
    return value.model ?? value.id ?? value.name ?? null;
  }
  return value;
}

/** Safe log form of the requested model (ids only, never bodies). */
export function requestedModelLabel(body) {
  const value = requestedModelValue(body);
  if (typeof value === "number") return `enum:${value}`;
  if (typeof value !== "string" || !value) return "-";
  return /^[A-Za-z0-9._:\/-]+$/.test(value) ? value : "-";
}

/**
 * Match every form the hub may send for our model: slug, models/<slug>,
 * placeholder, models/<placeholder>, numeric placeholder value,
 * nested request.model, and -thinking suffixed forms.
 */
export function isOurGeneration(body, modelId = MODEL_ID, placeholder = null) {
  const value = requestedModelValue(body);
  const placeholders = (Array.isArray(placeholder) ? placeholder : [placeholder])
    .filter((x) => typeof x === "string");
  if (typeof value === "number") {
    return placeholders.some((slot) => {
      const m = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(slot);
      return m && Number(m[1]) === value;
    });
  }
  if (typeof value !== "string" || !value) return false;
  let name = value.startsWith("models/") ? value.slice(7) : value;
  if (name.endsWith("-thinking")) name = name.slice(0, -"-thinking".length);
  const slugs = [modelId, `${modelId}-low`, `${modelId}-medium`, `${modelId}-high`];
  return slugs.includes(name) || placeholders.includes(name);
}

function partsToText(parts) {
  return (Array.isArray(parts) ? parts : [])
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** True when the envelope carries binary parts we cannot forward. */
export function hasUnsupportedAttachment(body) {
  const contents = body?.request?.contents;
  for (const content of Array.isArray(contents) ? contents : []) {
    for (const part of Array.isArray(content?.parts) ? content.parts : []) {
      if (part?.inlineData || part?.fileData) return true;
    }
  }
  return false;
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
  // A conversation id, only when the envelope really carries one (field
  // names unverified on a real Antigravity install): lets the proxy keep
  // one Muse side chat per editor chat without relying on history
  // fingerprints. Absent -> fingerprints decide (conversations.js).
  const sessionId = [req.session_id, req.sessionId, body?.session_id, body?.sessionId]
    .find((v) => typeof v === "string" && v.trim());
  return { model: modelId, messages, ...(tools.length ? { tools } : {}), stream: false,
    ...(sessionId ? { metadata: { conversation_id: sessionId } } : {}) };
}

/**
 * Opening/progress frame (0.9.2): visible text, NO finishReason.
 * A stream that just opened must not declare STOP — the hub may treat
 * it as generation-complete and stop painting later frames live.
 * Only the final frame (openAiToGemini) carries finishReason.
 */
export function geminiProgressFrame(text) {
  return { response: { candidates: [{ content: {
    role: "model", parts: [{ text: String(text ?? "") }],
  }, index: 0 }] } };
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

