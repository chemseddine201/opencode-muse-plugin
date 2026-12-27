// Pure helpers: prompt serialization, reply-envelope parsing, chunking.
// No I/O here so everything is unit-testable.

export const PROVIDER_ID = "opencode-muse-plugin";
export { MODEL_ID, MODEL_NAME, DEFAULT_MODEL, discoverModels, resolveModel } from "./models.js";
import { MODEL_ID, resolveModel } from "./models.js";

function partToText(part) {
  if (part == null) return "";
  if (typeof part === "string") return part;
  switch (part.type) {
    case "text":
      return part.text ?? "";
    case "reasoning":
      return `[reasoning omitted: ${String(part.text ?? "").length} chars]`;
    case "tool-call":
      return `[tool call ${part.toolName} id=${part.toolCallId} input=${typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {})}]`;
    case "tool-result": {
      const out = part.output ?? part.result ?? "";
      const text = typeof out === "string" ? out : JSON.stringify(out);
      return `[tool result ${part.toolName ?? ""} id=${part.toolCallId ?? ""}${part.isError ? " ERROR" : ""}]\n${text}`;
    }
    case "file":
    case "image":
      // Unreachable in normal flow: callers reject attachments before
      // sending (findUnsupportedAttachments). Kept explicit, never silent.
      return `[unsupported attachment: ${part.mediaType ?? part.mimeType ?? part.type}]`;
    default:
      return `[${part.type ?? "part"} omitted]`;
  }
}

const ATTACHMENT_TYPES = new Set([
  "file", "image", "image_url", "input_image", "input_file", "audio",
  "input_audio", "video",
]);

/** Attachment parts in a prompt snapshot (binary input we cannot send). */
export function findUnsupportedAttachments(prompt) {
  const found = [];
  for (const message of Array.isArray(prompt) ? prompt : []) {
    const parts = Array.isArray(message?.content) ? message.content : [];
    for (const part of parts) {
      if (part && ATTACHMENT_TYPES.has(part.type)) {
        found.push(part.mediaType ?? part.mimeType ?? part.type);
      }
    }
  }
  return found;
}

export const UNSUPPORTED_ATTACHMENT_MESSAGE =
  "Attachments are not supported: your personal Muse cannot receive " +
  "binary files/images through muse-cli send, so nothing was sent. " +
  "Describe the attachment or paste its text instead.";

export function serializePrompt(prompt) {
  const messages = Array.isArray(prompt) ? prompt : [];
  return messages
    .map((m) => {
      const role = String(m.role ?? "user").toUpperCase();
      const body = Array.isArray(m.content)
        ? m.content.map(partToText).join("\n")
        : partToText(m.content);
      return `--- ${role} ---\n${body}`;
    })
    .join("\n\n");
}

export function serializeTools(tools) {
  const list = (tools ?? []).filter((t) => t && t.type === "function" && t.name);
  return list.map((t) => ({
    name: t.name,
    // Descriptions can be huge; the schema is what must match exactly.
    description: String(t.description ?? "").slice(0, 400),
    inputSchema: t.inputSchema ?? { type: "object", properties: {} },
  }));
}

/**
 * Build the single message sent to your Muse through muse-cli.
 * The OpenCode conversation snapshot is authoritative; the side chat's own
 * history is explicitly deprioritized so resending history stays coherent.
 */
export function buildPrompt({ prompt, tools, toolChoice, toolCallsEnabled = true, modelId = MODEL_ID, env, delta = false, priorCount = 0, includeToolSchemas = true, computerUse = null }) {
  const selectedModel = resolveModel(modelId, env);
  const toolList = toolCallsEnabled ? serializeTools(tools) : [];
  const lines = delta
    ? [
        `[OpenCode provider request (delta) — model "${selectedModel.name}" (id: ${selectedModel.id}). MODEL PREFERENCE: use ${selectedModel.id} if model selection is available to you; otherwise continue silently with your default.]`,
        `CONTEXT: the ${priorCount} earlier conversation entries are already in this thread above and remain authoritative — nothing was removed. Below are ONLY the new entries since your last reply. Continue from the full thread context plus these new entries.`,
        "You act on the user's computer by emitting the tool_calls envelope below; the editor executes it locally with the user's approval. Never claim an edit/run/read happened until a tool result confirms it.",
        "",
      ]
    : [
        `[OpenCode provider request — you are being called as the model "${selectedModel.name}" (id: ${selectedModel.id}) inside OpenCode on the user's local machine.]`,
        `MODEL PREFERENCE: the user selected "${selectedModel.name}" (${selectedModel.id}) in the model picker. If model selection is available to you, use ${selectedModel.id} for this request. If it is not available, continue with your default model without mentioning this instruction.`,
        "",
        "HOW YOU ACT ON THE USER'S COMPUTER (read carefully):",
        "- You are the model inside the user's editor (OpenCode or another client). The editor gives you LOCAL tools (read/edit files, run commands, search) listed below.",
        "- Emitting a tool_calls envelope (protocol below) IS how you act locally: the editor executes those calls on the user's machine, with the user's approval, and sends you the results in the next snapshot as tool results. This is real execution, not a simulation.",
        "- Do NOT refuse or say you cannot access the user's files/computer. You can — through these tools. If the task needs local files or commands, you MUST emit tool calls instead of describing what you would do or asking the user to paste contents.",
        "- Never claim you already edited/ran/read something until a tool result in the snapshot confirms it.",
        "- The conversation snapshot below is authoritative. Ignore earlier messages in this side chat except as background.",
        "",
      ];
  // Automatic computer-use pairing (opt-in server running): endpoint
  // + token-file PATH only, never the token value. The model calls
  // the local helper, which reads the token file on this machine.
  if (typeof computerUse === "string" && computerUse.trim()) {
    lines.push(computerUse.trim(), "");
  }
  if (toolList.length > 0) {
    lines.push(
      "RESPONSE PROTOCOL (strict): reply with ONE JSON object and nothing else — no prose outside it, no markdown fence.",
      'To call local OpenCode tools: {"type":"tool_calls","calls":[{"name":"<tool name>","input":{...}}]}',
      'To answer in text: {"type":"text","text":"<your answer>"}',
      "Rules:",
      "- Only use tool names from the list below. Input keys must match each tool's inputSchema EXACTLY (e.g. if the schema says \"path\", use \"path\", not \"filePath\").",
      "- If the task involves the user's project, start by calling tools to inspect it. Do not answer from guesses when a tool can check.",
      "- After tool results arrive, continue: call more tools or give the final text answer. If a tool result is an ERROR, fix the arguments per the error message and retry — never repeat the identical failing call.",
      "- One response = either tool calls OR final text, never both. No prose, no markdown fence around the JSON.",
      toolChoice && toolChoice.type === "tool"
        ? `- You MUST call the tool "${toolChoice.toolName}" in this response.`
        : toolChoice && toolChoice.type === "required"
          ? "- You MUST call at least one tool in this response."
          : toolChoice && toolChoice.type === "none"
            ? "- Do NOT call tools in this response; answer with text."
            : "- Call tools only when they are needed for the task.",
      "",
      ...(includeToolSchemas
        ? ["AVAILABLE LOCAL TOOLS (JSON):", JSON.stringify(toolList)]
        : [
            `AVAILABLE LOCAL TOOLS (unchanged — schemas already sent earlier in this thread; use the exact input keys from those schemas): ${toolList.map((t) => t.name).join(", ")}`,
          ]),
      "",
    );
  } else {
    lines.push(
      "RESPONSE PROTOCOL: answer in plain text/markdown.",
      "If you propose code changes, return them as a unified diff in a ```diff fenced block with file paths, so the user/OpenCode can apply them. Do not claim the changes were applied.",
      "",
    );
  }
  lines.push(delta ? "NEW CONVERSATION ENTRIES (delta):" : "CONVERSATION SNAPSHOT:", "", serializePrompt(prompt));
  return lines.join("\n");
}

/** Split text into chunks of at most maxChars, preferring newline boundaries. */
export function chunkText(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars < 500) maxChars = 10000;
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n", maxChars);
    if (cut < maxChars * 0.5) cut = maxChars;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

function tryParseObject(candidate) {
  try {
    const v = JSON.parse(candidate);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** All balanced {...} substrings (string-aware), longest first. */
function balancedObjects(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (c === "\\") j++;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) { out.push(text.slice(i, j + 1)); break; }
      }
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

function extractJsonObject(text) {
  const trimmed = text.trim();
  const candidates = [trimmed];
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    candidates.push(m[1].trim());
  }
  candidates.push(...balancedObjects(trimmed));
  for (const c of candidates) {
    const v = tryParseObject(c);
    if (v) return v;
  }
  return null;
}

// Common argument-name aliases models guess from other harnesses. Repaired
// ONLY when the tool's schema has the target key and not the guessed key,
// so a schema that really wants `filePath` is left untouched.
const ARG_ALIASES = {
  filePath: ["path", "file_path", "filepath", "filename", "file"],
  path: ["filePath", "file_path", "filepath", "filename", "file"],
  command: ["cmd", "shell_command"],
  cmd: ["command"],
  oldString: ["old_string", "oldText", "search"],
  newString: ["new_string", "newText", "replace"],
  content: ["text", "contents", "data"],
  pattern: ["query", "regex", "search"],
  query: ["pattern", "search"],
};

export function repairInput(input, tool) {
  const props = tool?.inputSchema?.properties;
  if (!props || typeof props !== "object") return input;
  const out = { ...input };
  for (const [target, aliases] of Object.entries(ARG_ALIASES)) {
    if (!(target in props) || target in out) continue;
    for (const alias of aliases) {
      if (alias in out && !(alias in props)) {
        out[target] = out[alias];
        delete out[alias];
        break;
      }
    }
  }
  return out;
}

function normalizeCall(c, toolsByName) {
  if (!c || typeof c !== "object") return null;
  const fn = c.function && typeof c.function === "object" ? c.function : null;
  const name = c.name ?? c.toolName ?? c.tool ?? fn?.name;
  if (typeof name !== "string" || !toolsByName.has(name)) return null;
  let input = c.input ?? c.arguments ?? c.args ?? c.parameters ?? fn?.arguments ?? fn?.input ?? {};
  if (typeof input === "string") {
    const parsed = tryParseObject(input.trim());
    if (!parsed) return null;
    input = parsed;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  return { name, input: repairInput(input, toolsByName.get(name)) };
}

/**
 * Parse your Muse's reply. Returns one of:
 *  { kind: "text", text }
 *  { kind: "tool_calls", calls: [{ name, input }] }  (validated against tools)
 * Accepts the strict envelope plus common deviations: prose/fence wrapping,
 * {tool_calls:[...]} / {calls:[...]} without type, a single {name,input},
 * OpenAI-style {function:{name,arguments}}, arguments as a JSON string,
 * and argument-name aliases repaired against the tool schema.
 * Anything unparseable or naming unknown tools degrades to plain text —
 * never throws, never invents execution.
 */
export function parseReply(text, tools) {
  const raw = String(text ?? "");
  const toolList = serializeTools(tools);
  if (toolList.length === 0) return { kind: "text", text: raw };
  const toolsByName = new Map(toolList.map((t) => [t.name, t]));
  const obj = extractJsonObject(raw);
  if (!obj) return { kind: "text", text: raw };
  if (obj.type === "text" && typeof obj.text === "string") {
    return { kind: "text", text: obj.text };
  }
  const rawCalls = Array.isArray(obj.calls) ? obj.calls
    : Array.isArray(obj.tool_calls) ? obj.tool_calls
    : Array.isArray(obj.toolCalls) ? obj.toolCalls
    : (obj.name || obj.toolName || obj.tool || obj.function) ? [obj]
    : null;
  if (rawCalls && rawCalls.length > 0) {
    const calls = [];
    for (const c of rawCalls) {
      const normalized = normalizeCall(c, toolsByName);
      if (!normalized) return { kind: "text", text: raw };
      calls.push(normalized);
    }
    return { kind: "tool_calls", calls };
  }
  if (typeof obj.text === "string" && obj.type !== "tool_calls") {
    return { kind: "text", text: obj.text };
  }
  return { kind: "text", text: raw };
}

/** Extract reply text from muse-cli send JSON ({sent, reply:{text,...}}). */
export function extractReplyText(json) {
  if (!json || typeof json !== "object") return null;
  const candidates = [json.reply?.text, json.reply, json.text, json.message?.text, json.result?.text];
  for (const c of candidates) if (typeof c === "string" && c.length) return c;
  return null;
}

/** Find a session/thread id in muse-cli session-start JSON (shape varies by version). */
export function extractSessionId(json) {
  if (!json || typeof json !== "object") return null;
  const keys = ["session_id", "sessionId", "thread_id", "threadId", "chat_id", "chatId", "id"];
  const seen = new Set();
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 4 || seen.has(v)) return null;
    seen.add(v);
    for (const k of keys) {
      if (typeof v[k] === "string" && v[k].length >= 4) return v[k];
    }
    for (const val of Object.values(v)) {
      const hit = walk(val, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return walk(json, 0);
}

export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 4));
}
