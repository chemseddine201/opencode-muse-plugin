// Local OpenAI-compatible proxy: lets any editor that supports a custom
// OpenAI-compatible endpoint (VS Code Custom Endpoint, Continue, Cline,
// Antigravity Enterprise Gateway in `openai` wire mode, ...) talk to your
// personal muse.ai agent through muse-cli.
//
// Security model:
// - Binds 127.0.0.1 only. Never expose this port publicly: anyone who can
//   reach it with the token can spend your Muse quota and read replies.
// - Requires `Authorization: Bearer <token>` on every /v1 route. The token
//   is generated at install time and stored in your user config dir
//   (see local-config.js). muse.ai auth stays inside muse-cli; this
//   proxy never sees cookies.
// - Streaming is buffered: muse-cli returns the complete reply, which is
//   then emitted as SSE chunks. Tool calls use the same strict-JSON
//   envelope protocol as the OpenCode plugin (see core.js).
import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  parseReply, estimateTokens, MODEL_ID, discoverModels,
  UNSUPPORTED_ATTACHMENT_MESSAGE,
} from "./core.js";
import { resolveOptions } from "./muse-cli.js";
import { sendWithDelta } from "./delta.js";
import { DEFAULT_PORT, ensureToken, proxyPort } from "./local-config.js";
import { logRawReply } from "./debug.js";

const MAX_BODY_BYTES = 10 * 1024 * 1024;

function openAiError(res, status, message, type = "invalid_request_error") {
  const body = JSON.stringify({ error: { message, type, code: status } });
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

function authorized(req, token) {
  const header = req.headers.authorization ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** OpenAI messages -> core prompt snapshot [{role, content}]. */
export function convertMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = m.role === "developer" ? "system" : (m.role ?? "user");
    if (role === "tool" || role === "function") {
      out.push({
        role: "tool",
        content: [{
          type: "tool-result",
          toolName: m.name ?? "",
          toolCallId: m.tool_call_id ?? "",
          output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
        }],
      });
      continue;
    }
    const parts = [];
    if (typeof m.content === "string" && m.content) parts.push({ type: "text", text: m.content });
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === "text" && part.text) parts.push({ type: "text", text: part.text });
        else if (["image_url", "input_image", "input_file", "file",
          "input_audio", "audio", "video"].includes(part?.type)) {
          // Never silently omit: reject before anything is sent.
          throw Object.assign(
            new Error(UNSUPPORTED_ATTACHMENT_MESSAGE), { status: 400 });
        }
      }
    }
    for (const call of m.tool_calls ?? []) {
      let input = call.function?.arguments ?? {};
      if (typeof input === "string") {
        try { input = JSON.parse(input); } catch { /* keep raw string */ }
      }
      parts.push({ type: "tool-call", toolName: call.function?.name ?? "", toolCallId: call.id ?? "", input });
    }
    out.push({ role, content: parts.length ? parts : "" });
  }
  return out;
}

/** OpenAI tools -> core tools [{type:"function",name,description,inputSchema}]. */
export function convertTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .map((t) => {
      const fn = t?.function ?? t;
      if (!fn?.name) return null;
      return {
        type: "function",
        name: fn.name,
        description: fn.description ?? "",
        inputSchema: fn.parameters ?? fn.inputSchema ?? { type: "object", properties: {} },
      };
    })
    .filter(Boolean);
}

export function convertToolChoice(toolChoice) {
  if (toolChoice === "required") return { type: "required" };
  if (toolChoice === "none") return { type: "none" };
  if (toolChoice && typeof toolChoice === "object" && toolChoice.function?.name) {
    return { type: "tool", toolName: toolChoice.function.name };
  }
  return undefined;
}

function requestedModel(body, env) {
  const discovered = discoverModels(env);
  return discovered.find((m) => m.id === body?.model) ?? discovered[0];
}

async function complete(body, providerOptions, abortSignal) {
  const opts = resolveOptions(providerOptions);
  const tools = convertTools(body.tools);
  const { text, promptText } = await sendWithDelta({
    providerOptions,
    prompt: convertMessages(body.messages),
    tools,
    toolChoice: convertToolChoice(body.tool_choice),
    modelId: requestedModel(body, providerOptions.env).id,
    abortSignal,
  });
  const parsed = parseReply(text, opts.toolCallsEnabled ? tools : []);
  logRawReply({ source: "proxy", rawText: text, parsed, promptText });
  return { parsed, promptText, rawText: text };
}

function completionObject(body, { parsed, promptText, rawText }, env) {
  const message = parsed.kind === "tool_calls"
    ? {
        role: "assistant",
        content: null,
        tool_calls: parsed.calls.map((c) => ({
          id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.input) },
        })),
      }
    : { role: "assistant", content: parsed.text };
  return {
    id: `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: requestedModel(body, env).id,
    choices: [{
      index: 0,
      message,
      finish_reason: parsed.kind === "tool_calls" ? "tool_calls" : "stop",
    }],
    usage: {
      prompt_tokens: estimateTokens(promptText),
      completion_tokens: estimateTokens(rawText),
      total_tokens: estimateTokens(promptText) + estimateTokens(rawText),
    },
  };
}

function streamCompletion(res, body, result, env) {
  const completion = completionObject(body, result, env);
  const choice = completion.choices[0];
  const base = {
    id: completion.id, object: "chat.completion.chunk",
    created: completion.created, model: completion.model,
  };
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (delta, finishReason = null) => {
    res.write(`data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
  };
  send({ role: "assistant", content: "" });
  if (choice.message.tool_calls) {
    send({
      tool_calls: choice.message.tool_calls.map((c, index) => ({
        index, id: c.id, type: "function",
        function: { name: c.function.name, arguments: c.function.arguments },
      })),
    });
  } else {
    const text = choice.message.content ?? "";
    for (let i = 0; i < text.length; i += 2000) {
      send({ content: text.slice(i, i + 2000) });
    }
  }
  send({}, choice.finish_reason);
  res.write("data: [DONE]\n\n");
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Create (but do not listen) the proxy HTTP server.
 * options: { token (required), providerOptions (passed to muse-cli layer) }
 */
export function createProxyServer(options = {}) {
  const { token, providerOptions = {} } = options;
  if (!token) throw new Error("createProxyServer requires a bearer token");
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, model: MODEL_ID, models: discoverModels(providerOptions.env).map((m) => m.id) }));
      }
      if (!url.pathname.startsWith("/v1/")) {
        return openAiError(res, 404, `Unknown path ${url.pathname}`, "not_found");
      }
      if (!authorized(req, token)) {
        return openAiError(res, 401, "Missing or invalid bearer token", "authentication_error");
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({
          object: "list",
          data: discoverModels(providerOptions.env).map((m) => ({
            id: m.id, object: "model", created: 0,
            owned_by: "opencode-muse-plugin", name: m.name,
          })),
        }));
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch (e) {
          return openAiError(res, e.status ?? 400, e.status ? e.message : "Request body is not valid JSON");
        }
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return openAiError(res, 400, "`messages` must be a non-empty array");
        }
        const ac = new AbortController();
        req.on("close", () => { if (!res.writableEnded) ac.abort(); });
        const result = await complete(body, providerOptions, ac.signal);
        if (body.stream) return streamCompletion(res, body, result, providerOptions.env);
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(completionObject(body, result, providerOptions.env)));
      }
      return openAiError(res, 404, `Unsupported ${req.method} ${url.pathname}`, "not_found");
    } catch (e) {
      if (!res.headersSent) {
        openAiError(res, 502, e?.message ?? String(e), "upstream_error");
      } else {
        res.end();
      }
    }
  });
}

/** Start listening on 127.0.0.1. Returns { server, port, token, tokenPath }. */
export async function startProxy(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home;
  const ensured = options.token
    ? { token: options.token, path: null, created: false }
    : ensureToken(env, home);
  const port = proxyPort(env, options.port ?? DEFAULT_PORT);
  const server = createProxyServer({ token: ensured.token, providerOptions: options.providerOptions });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port, token: ensured.token, tokenPath: ensured.path };
}
