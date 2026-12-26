// Antigravity EXTEND mode (explicit opt-in only: --extend-antigravity).
//
// Unlike the documented Enterprise Gateway (--with-antigravity), which
// REPLACES all Antigravity inference and disables Google models, extend
// mode adds Muse Desktop ALONGSIDE Antigravity's existing models:
//
//   Antigravity IDE hub --(jetski.cloudCodeUrl / CLOUD_CODE_URL)-->
//     this local proxy (127.0.0.1, extend port)
//       |-- fetchAvailableModels: forwarded to Google with the user's
//       |   OAuth headers untouched, then Muse Desktop is injected into
//       |   the returned catalog (native models/order/default untouched)
//       |-- generation for muse-desktop: routed to our OpenAI proxy
//       |   (src/proxy.js, muse-cli) and translated back to Gemini shape
//       `-- everything else: forwarded byte-for-byte to Google's real
//           Cloud Code endpoint with the user's OAuth intact
//
// HONESTY / RISK: this intercepts Antigravity's internal Cloud Code API
// (v1internal) locally. It is unofficial, not documented or supported by
// Google, and Google's terms may not allow it — using it could get an
// Antigravity account suspended. The protocol details below come from
// public community documentation (antigravity-add-model docs/ide.md and
// public v1internal wire notes), not from Google; they can break with any
// Antigravity update. Verified from those sources: the jetski.cloudCodeUrl
// user setting redirects the IDE hub (account setup, model catalog and
// generation) to a local proxy; catalog = POST /v1internal:fetchAvailableModels
// returning { models: { <id>: {displayName, model, quotaInfo, ...} },
// defaultAgentModelId, agentModelSorts: [{groups:[{modelIds}]}] };
// generation = POST /v1internal:streamGenerateContent?alt=sse with envelope
// {project, requestId, request:{contents, systemInstruction,
// generationConfig, tools}, model, userAgent, requestType}, SSE frames of
// {response:{candidates:[{content:{parts}, finishReason}]}} (the wrapper
// may also be absent). NOT verified by us on a real Antigravity/Windows
// install — tests use fakes. Some Antigravity builds also copy
// jetski.cloudCodeUrl into the hub as CLOUD_CODE_URL; builds that ignore
// the setting will simply not show our model (native models unaffected
// once the setting is removed with restore-antigravity).
//
// Fail-safe: the extend proxy must be running while Antigravity uses the
// redirected setting (`npx opencode-muse-plugin serve-extend`). If it is
// not running, Antigravity cannot reach Cloud Code at all — start
// serve-extend, or undo with `npx opencode-muse-plugin restore-antigravity`.
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MODEL_ID, MODEL_NAME } from "./core.js";

export const DEFAULT_EXTEND_PORT = 8788;
export const DEFAULT_UPSTREAM = "https://cloudcode-pa.googleapis.com";
export const EXTEND_SETTING_KEY = "jetski.cloudCodeUrl";

export function extendPort(env = process.env, override) {
  const n = Number(override ?? env.OPENCODE_MUSE_PLUGIN_EXTEND_PORT ?? DEFAULT_EXTEND_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_EXTEND_PORT;
}

export function extendBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

/** Candidate Antigravity IDE user-settings locations, most specific first. */
export function antigravitySettingsCandidates(platform = process.platform, env = process.env, home = homedir()) {
  const roots = platform === "win32"
    ? [env.APPDATA || join(home, "AppData", "Roaming")]
    : platform === "darwin"
      ? [join(home, "Library", "Application Support")]
      : [env.XDG_CONFIG_HOME || join(home, ".config")];
  const out = [];
  for (const root of roots) {
    out.push(join(root, "Antigravity IDE", "User", "settings.json"));
    out.push(join(root, "Antigravity", "User", "settings.json"));
  }
  return out;
}

/** First existing settings.json, else the preferred (IDE) candidate. */
export function antigravitySettingsPath(platform, env, home) {
  const candidates = antigravitySettingsCandidates(platform, env, home);
  return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

// --- settings.json merge/remove (JSONC-tolerant, surgical) ---------------

const SETTING_RE = new RegExp(
  `("${EXTEND_SETTING_KEY.replace(".", "\\.")}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,}\\n]+)`);

export function readExtendSetting(text) {
  const m = SETTING_RE.exec(text ?? "");
  if (!m) return null;
  try { return JSON.parse(m[2].trim()); } catch { return m[2].trim(); }
}

/**
 * Set jetski.cloudCodeUrl to our extend proxy URL, preserving everything
 * else in settings.json (including comments). Returns
 * { text, changed, previousValue }.
 */
export function mergeExtendSetting(text, url) {
  const src = typeof text === "string" ? text : "";
  const previousValue = readExtendSetting(src);
  if (previousValue === url) return { text: src, changed: false, previousValue };
  if (!src.trim()) {
    return {
      text: `{\n  "${EXTEND_SETTING_KEY}": ${JSON.stringify(url)}\n}\n`,
      changed: true, previousValue,
    };
  }
  if (SETTING_RE.test(src)) {
    return {
      text: src.replace(SETTING_RE, `$1${JSON.stringify(url)}`),
      changed: true, previousValue,
    };
  }
  const close = src.lastIndexOf("}");
  if (close === -1) throw new Error("Antigravity settings.json does not look like a JSON object; edit it manually.");
  const before = src.slice(0, close).replace(/\s+$/, "");
  const needsComma = !before.endsWith("{") && !before.endsWith(",");
  const insertion = `${needsComma ? "," : ""}\n  "${EXTEND_SETTING_KEY}": ${JSON.stringify(url)}\n`;
  return { text: before + insertion + src.slice(close), changed: true, previousValue };
}

/**
 * Undo mergeExtendSetting: restore the previous value when one is known,
 * otherwise remove the key — but ONLY when the current value is our URL.
 * A value the user set themselves is never touched.
 */
export function removeExtendSetting(text, { url, previousValue = null } = {}) {
  const src = typeof text === "string" ? text : "";
  const current = readExtendSetting(src);
  if (current === null || current !== url) {
    return { text: src, changed: false, action: null, currentValue: current };
  }
  if (previousValue != null && previousValue !== url) {
    return {
      text: src.replace(SETTING_RE, `$1${JSON.stringify(previousValue)}`),
      changed: true, action: "restored-previous", currentValue: current,
    };
  }
  // Remove the whole "key": "url" entry plus one adjacent comma.
  let out = src.replace(
    new RegExp(`\\s*"${EXTEND_SETTING_KEY.replace(".", "\\.")}"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"\\s*,?`), "\n");
  out = out.replace(/,(\s*})/, "$1"); // trailing comma left behind
  return { text: out, changed: out !== src, action: "removed", currentValue: current };
}

// --- Catalog injection ----------------------------------------------------

/**
 * Inject Muse Desktop into a fetchAvailableModels catalog WITHOUT touching
 * native models, their order, or any default field. Pure: input untouched.
 */
export function injectExtendModel(catalog, { modelId = MODEL_ID, displayName = MODEL_NAME } = {}) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return catalog;
  const out = JSON.parse(JSON.stringify(catalog));
  const entry = {
    displayName,
    model: modelId,
    supportsImages: false,
    supportsThinking: false,
    maxTokens: 200000,
    maxOutputTokens: 32000,
    quotaInfo: { remainingFraction: 1 },
  };
  if (out.models && typeof out.models === "object" && !Array.isArray(out.models)) {
    if (!(modelId in out.models)) out.models[modelId] = entry;
  } else if (Array.isArray(out.models)) {
    if (!out.models.some((m) => m?.id === modelId || m?.modelId === modelId)) {
      out.models.push({ id: modelId, ...entry });
    }
  } else {
    out.models = { [modelId]: entry };
  }
  // Make sure the picker lists it: append to the first sort group that
  // exists, never reordering or dropping native ids.
  if (Array.isArray(out.agentModelSorts)) {
    for (const sort of out.agentModelSorts) {
      const groups = Array.isArray(sort?.groups) ? sort.groups : [];
      const group = groups.find((g) => Array.isArray(g?.modelIds));
      if (group) {
        if (!group.modelIds.includes(modelId)) group.modelIds.push(modelId);
        break;
      }
      if (Array.isArray(sort?.modelIds)) {
        if (!sort.modelIds.includes(modelId)) sort.modelIds.push(modelId);
        break;
      }
    }
  }
  return out;
}

// --- Generation translation (Gemini envelope <-> our OpenAI proxy) --------

export function isOurGeneration(body, modelId = MODEL_ID) {
  return Boolean(body) && typeof body === "object" && body.model === modelId;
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

// --- Extend proxy server ---------------------------------------------------

const MAX_BODY_BYTES = 10 * 1024 * 1024;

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
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forwardHeaders(req) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (["host", "content-length", "connection", "accept-encoding"].includes(lower)) continue;
    headers[name] = value;
  }
  return headers;
}

/**
 * Create (but do not listen) the extend proxy.
 * options: { token, proxyPort, upstream, fetchImpl, modelId }
 * - fetchAvailableModels: forwarded to Google (OAuth intact), catalog
 *   returned with Muse Desktop injected; unparseable/error responses are
 *   passed through unchanged.
 * - generation for our model: routed to the local OpenAI proxy.
 * - everything else: forwarded to Google untouched (method, path, query,
 *   headers incl. Authorization, body).
 */
export function createExtendServer(options = {}) {
  const {
    token = null,
    proxyPort: localProxyPort = 8787,
    upstream = DEFAULT_UPSTREAM,
    fetchImpl = globalThis.fetch,
    modelId = MODEL_ID,
  } = options;
  if (typeof fetchImpl !== "function") throw new Error("createExtendServer requires fetch (Node >= 18)");

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: true, mode: "antigravity-extend", model: modelId }));
      }
      const bodyBuffer = ["GET", "HEAD"].includes(req.method) ? null : await readBody(req);
      let bodyJson = null;
      if (bodyBuffer?.length) {
        try { bodyJson = JSON.parse(bodyBuffer.toString("utf8")); } catch { /* passthrough */ }
      }
      const isCatalog = url.pathname.endsWith(":fetchAvailableModels");
      const isGeneration = /:(streamGenerateContent|generateContent)$/.test(url.pathname);

      if (isGeneration && isOurGeneration(bodyJson, modelId)) {
        const local = await fetchImpl(`http://127.0.0.1:${localProxyPort}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(geminiToOpenAi(bodyJson, modelId)),
        });
        const completion = await local.json().catch(() => null);
        if (!local.ok || !completion) {
          res.writeHead(502, { "content-type": "application/json" });
          return res.end(JSON.stringify({
            error: {
              message: `Muse Desktop local proxy error (HTTP ${local.status}). ` +
                "Is `npx opencode-muse-plugin serve-extend` running and muse-cli logged in?",
            },
          }));
        }
        const gemini = openAiToGemini(completion);
        if (url.pathname.endsWith(":streamGenerateContent")) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(`data: ${JSON.stringify(gemini)}\r\n\r\n`);
          return res.end();
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify(gemini));
      }

      // Passthrough to Google's real Cloud Code endpoint, OAuth intact.
      const upstreamUrl = `${upstream.replace(/\/$/, "")}${url.pathname}${url.search}`;
      const upstreamRes = await fetchImpl(upstreamUrl, {
        method: req.method,
        headers: forwardHeaders(req),
        ...(bodyBuffer?.length ? { body: bodyBuffer } : {}),
      });
      const upstreamBody = Buffer.from(await upstreamRes.arrayBuffer());
      const headers = {};
      upstreamRes.headers.forEach((value, name) => {
        if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(name.toLowerCase())) return;
        headers[name] = value;
      });

      if (isCatalog && upstreamRes.ok) {
        try {
          const catalog = JSON.parse(upstreamBody.toString("utf8"));
          const injected = injectExtendModel(catalog, { modelId });
          res.writeHead(upstreamRes.status, { ...headers, "content-type": "application/json" });
          return res.end(JSON.stringify(injected));
        } catch { /* fall through: return Google's bytes unchanged */ }
      }
      res.writeHead(upstreamRes.status, headers);
      return res.end(upstreamBody);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(e.status ?? 502, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: {
            message: `Antigravity extend proxy error: ${e.message}. Native models need ` +
              "this proxy running (npx opencode-muse-plugin serve-extend) or the " +
              "setting removed (npx opencode-muse-plugin restore-antigravity).",
          },
        }));
      } else {
        res.end();
      }
    }
  });
}

/** Start listening on 127.0.0.1. Returns { server, port }. */
export async function startExtendProxy(options = {}) {
  const port = extendPort(options.env ?? process.env, options.port);
  const server = createExtendServer(options);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}
