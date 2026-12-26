// Antigravity EXTEND mode (explicit opt-in only: --extend-antigravity).
//
// Unlike the documented Enterprise Gateway (--with-antigravity), which
// REPLACES all Antigravity inference and disables Google models, extend
// mode adds Muse Desktop ALONGSIDE Antigravity's existing models:
//
//   Antigravity IDE hub --(jetski.cloudCodeUrl / CLOUD_CODE_URL)-->
//     this local proxy (127.0.0.1, extend port)
//       |-- fetchAvailableModels: forwarded to Google with the user's
//       |   OAuth headers untouched; Muse Desktop is injected ONLY when
//       |   a native catalog is present and a safe placeholder identity
//       |   can be established (native models/order/default untouched)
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
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MODEL_ID, MODEL_NAME } from "./core.js";
import {
  DAILY_UPSTREAM, ExtendRouteState, PRODUCTION_UPSTREAM, allocatePlaceholder,
  authRouteKey, endpointLabelFromLoadCodeAssist, errorClass,
  extendStatePath, formatExtendLog, nativeModelCount, orderedEndpoints,
  readPlaceholderState, upstreamEndpoints, writePlaceholderState,
} from "./antigravity-extend-routing.js";
import {
  geminiToOpenAi, isOurGeneration, openAiToGemini,
} from "./antigravity-translation.js";

export { geminiToOpenAi, isOurGeneration, openAiToGemini };
export const DEFAULT_EXTEND_PORT = 8788;
export const DEFAULT_UPSTREAM = PRODUCTION_UPSTREAM;
export { DAILY_UPSTREAM, PRODUCTION_UPSTREAM };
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
 * Fail closed: with no native models, or no safely allocatable placeholder
 * identity, the catalog is returned unchanged rather than presenting Muse
 * Desktop alone or guessing an identity that may collide with a native one.
 */
export function injectExtendModel(catalog, {
  modelId = MODEL_ID, displayName = MODEL_NAME, placeholder = null,
} = {}) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return catalog;
  if (nativeModelCount(catalog, modelId) === 0) return catalog;
  const existing = Array.isArray(catalog.models)
    ? catalog.models.find((m) => m?.id === modelId || m?.modelId === modelId)?.model
    : catalog.models?.[modelId]?.model;
  const identity = allocatePlaceholder(catalog, placeholder ?? existing, modelId);
  if (!identity) return catalog;
  const out = JSON.parse(JSON.stringify(catalog));
  const entry = {
    displayName,
    model: identity,
    supportsImages: false,
    supportsThinking: false,
    maxTokens: 200000,
    maxOutputTokens: 32000,
    quotaInfo: { remainingFraction: 1 },
  };
  if (out.models && typeof out.models === "object" && !Array.isArray(out.models)) {
    out.models[modelId] = entry;
  } else if (Array.isArray(out.models)) {
    const existing = out.models.find((m) => m?.id === modelId || m?.modelId === modelId);
    if (existing) Object.assign(existing, { id: modelId, ...entry });
    else out.models.push({ id: modelId, ...entry });
  } else {
    return catalog;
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

function responseHeaders(upstreamRes) {
  const headers = {};
  upstreamRes.headers.forEach((value, name) => {
    if (["content-length", "content-encoding", "transfer-encoding", "connection"]
      .includes(name.toLowerCase())) return;
    headers[name] = value;
  });
  return headers;
}

function sendBuffer(res, status, headers, body) {
  res.writeHead(status, headers);
  return res.end(body);
}

function sendJson(res, status, value) {
  return sendBuffer(res, status, { "content-type": "application/json" },
    JSON.stringify(value));
}

/**
 * Create (but do not listen) the extend proxy.
 * options: { token, proxyPort, upstream, upstreams, fetchImpl, modelId,
 *            logger, statePath, env, home, placeholder }
 * - loadCodeAssist starts on production and may fail over to daily;
 *   an explicit known endpoint in its response is remembered per
 *   Authorization-hash. Catalog is daily-first unless a route was learned,
 *   with failover only for that read-only request.
 * - fetchAvailableModels injects Muse Desktop only over a non-empty
 *   native catalog with a safe placeholder identity; otherwise upstream
 *   bytes/errors pass through and ours is never shown alone.
 * - generation is sent exactly once: ours to the local proxy, native to
 *   the learned/daily upstream. Generation is never retried elsewhere.
 * - logging is safe by construction (see formatExtendLog).
 */
export function createExtendServer(options = {}) {
  const {
    token = null,
    proxyPort: localProxyPort = 8787,
    fetchImpl = globalThis.fetch,
    modelId = MODEL_ID,
    logger = null,
  } = options;
  if (typeof fetchImpl !== "function") throw new Error("createExtendServer requires fetch (Node >= 18)");
  const endpoints = upstreamEndpoints(options);
  const routes = options.routeState ?? new ExtendRouteState();
  const statePath = options.statePath === null
    ? null
    : (options.statePath ?? extendStatePath(options.env ?? process.env, options.home));
  let placeholder = options.placeholder ?? readPlaceholderState(statePath);
  const log = typeof logger === "function"
    ? (fields) => { try { logger(formatExtendLog(fields)); } catch { /* logging never breaks proxying */ } }
    : () => {};

  async function fetchUpstream(endpoint, req, url, bodyBuffer) {
    const upstreamRes = await fetchImpl(`${endpoint.baseUrl}${url.pathname}${url.search}`, {
      method: req.method,
      headers: forwardHeaders(req),
      ...(bodyBuffer?.length ? { body: bodyBuffer } : {}),
    });
    const body = Buffer.from(await upstreamRes.arrayBuffer());
    return { endpoint, status: upstreamRes.status, ok: upstreamRes.ok,
      headers: responseHeaders(upstreamRes), body };
  }

  return createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        log({ method: req.method, path: url.pathname, status: 200, upstream: "local" });
        return sendJson(res, 200, { ok: true, mode: "antigravity-extend", model: modelId });
      }
      const bodyBuffer = ["GET", "HEAD"].includes(req.method) ? null : await readBody(req);
      let bodyJson = null;
      if (bodyBuffer?.length) {
        try { bodyJson = JSON.parse(bodyBuffer.toString("utf8")); } catch { /* passthrough */ }
      }
      const isCatalog = url.pathname.endsWith(":fetchAvailableModels");
      const isLoad = url.pathname.endsWith(":loadCodeAssist");
      const isGeneration = /:(streamGenerateContent|generateContent)$/.test(url.pathname);
      const routeKey = authRouteKey(req);
      const route = routes.get(routeKey);

      if (isGeneration && isOurGeneration(bodyJson, modelId, placeholder)) {
        let local;
        try {
          local = await fetchImpl(`http://127.0.0.1:${localProxyPort}/v1/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(geminiToOpenAi(bodyJson, modelId)),
          });
        } catch (e) {
          log({ method: req.method, path: url.pathname, status: 502,
            upstream: "local", errorClass: errorClass(e) });
          return sendJson(res, 502, { error: { message:
            "Muse Desktop local proxy unavailable. Is " +
            "`npx opencode-muse-plugin serve-extend` running and muse-cli logged in?" } });
        }
        const completion = await local.json().catch(() => null);
        if (!local.ok || !completion) {
          log({ method: req.method, path: url.pathname, status: 502, upstream: "local" });
          return sendJson(res, 502, { error: { message:
            `Muse Desktop local proxy error (HTTP ${local.status}). ` +
            "Is `npx opencode-muse-plugin serve-extend` running and muse-cli logged in?" } });
        }
        log({ method: req.method, path: url.pathname, status: 200, upstream: "local" });
        const gemini = openAiToGemini(completion);
        if (url.pathname.endsWith(":streamGenerateContent")) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          res.write(`data: ${JSON.stringify(gemini)}\r\n\r\n`);
          return res.end();
        }
        return sendJson(res, 200, gemini);
      }

      if (isCatalog) {
        const ordered = orderedEndpoints(endpoints, route?.preferred, ["daily", "production"]);
        let last = null;
        let lastError = null;
        for (const endpoint of ordered) {
          let attempt;
          try {
            attempt = await fetchUpstream(endpoint, req, url, bodyBuffer);
          } catch (e) {
            lastError = e;
            log({ method: req.method, path: url.pathname, status: 502,
              upstream: endpoint.label, nativeModels: 0, injected: false,
              errorClass: errorClass(e) });
            continue;
          }
          last = attempt;
          if (!attempt.ok) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label, nativeModels: 0, injected: false });
            continue;
          }
          let catalog = null;
          try { catalog = JSON.parse(attempt.body.toString("utf8")); } catch { /* handled below */ }
          const count = catalog ? nativeModelCount(catalog, modelId) : 0;
          if (!catalog || count === 0) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label, nativeModels: count, injected: false,
              errorClass: catalog ? "EmptyNativeCatalog" : "UnparseableCatalog" });
            continue;
          }
          routes.set(routeKey, { preferred: endpoint.label });
          const identity = allocatePlaceholder(catalog, placeholder, modelId);
          if (!identity) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label, nativeModels: count, injected: false,
              errorClass: "NoSafePlaceholder" });
            return sendBuffer(res, attempt.status, attempt.headers, attempt.body);
          }
          if (identity !== placeholder) {
            placeholder = identity;
            try { writePlaceholderState(statePath, placeholder); } catch { /* identity still stable in-process */ }
          }
          const injectedCatalog = injectExtendModel(catalog, { modelId, placeholder: identity });
          log({ method: req.method, path: url.pathname, status: attempt.status,
            upstream: endpoint.label, nativeModels: count, injected: true });
          return sendBuffer(res, attempt.status,
            { ...attempt.headers, "content-type": "application/json" },
            JSON.stringify(injectedCatalog));
        }
        if (last) return sendBuffer(res, last.status, last.headers, last.body);
        return sendJson(res, 502, { error: { message:
          "Antigravity native model catalog unavailable from Cloud Code; " +
          "Muse Desktop was not injected alone. Check serve-extend logs, " +
          "or undo with `npx opencode-muse-plugin restore-antigravity`." } });
      }

      if (isLoad) {
        const ordered = orderedEndpoints(endpoints, null, ["production", "daily"]);
        let last = null;
        for (const endpoint of ordered) {
          let attempt;
          try {
            attempt = await fetchUpstream(endpoint, req, url, bodyBuffer);
          } catch (e) {
            log({ method: req.method, path: url.pathname, status: 502,
              upstream: endpoint.label, errorClass: errorClass(e) });
            continue;
          }
          last = attempt;
          const retryable = attempt.status === 404 || attempt.status >= 500;
          if (attempt.ok) {
            let learned = null;
            try {
              learned = endpointLabelFromLoadCodeAssist(
                JSON.parse(attempt.body.toString("utf8")));
            } catch { /* response still passes through unchanged */ }
            if (learned) routes.set(routeKey, { preferred: learned });
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label });
            return sendBuffer(res, attempt.status, attempt.headers, attempt.body);
          }
          log({ method: req.method, path: url.pathname, status: attempt.status,
            upstream: endpoint.label });
          if (!retryable) return sendBuffer(res, attempt.status, attempt.headers, attempt.body);
        }
        if (last) return sendBuffer(res, last.status, last.headers, last.body);
        return sendJson(res, 502, { error: { message:
          "Antigravity account setup unavailable from Cloud Code. " +
          "Check serve-extend logs, or undo with " +
          "`npx opencode-muse-plugin restore-antigravity`." } });
      }

      // Native generation/everything else: exactly one upstream send.
      const fallback = isGeneration ? ["daily", "production"] : ["production", "daily"];
      const [endpoint] = orderedEndpoints(endpoints, route?.preferred, fallback);
      try {
        const attempt = await fetchUpstream(endpoint, req, url, bodyBuffer);
        log({ method: req.method, path: url.pathname, status: attempt.status,
          upstream: endpoint.label });
        return sendBuffer(res, attempt.status, attempt.headers, attempt.body);
      } catch (e) {
        log({ method: req.method, path: url.pathname, status: 502,
          upstream: endpoint.label, errorClass: errorClass(e) });
        return sendJson(res, 502, { error: { message:
          "Antigravity extend proxy could not reach Cloud Code. Native " +
          "models need this proxy running " +
          "(`npx opencode-muse-plugin serve-extend`) or the setting removed " +
          "(`npx opencode-muse-plugin restore-antigravity`)." } });
      }
    } catch (e) {
      log({ method: req.method, path: url?.pathname ?? "/redacted",
        status: e.status ?? 502, upstream: "local", errorClass: errorClass(e) });
      if (!res.headersSent) {
        return sendJson(res, e.status ?? 502, { error: { message:
          "Antigravity extend proxy error. Native models need this proxy " +
          "running (`npx opencode-muse-plugin serve-extend`) or the setting " +
          "removed (`npx opencode-muse-plugin restore-antigravity`)." } });
      }
      return res.end();
    }
  });
}

/** Start listening on 127.0.0.1. Returns { server, port }. */
export async function startExtendProxy(options = {}) {
  const port = extendPort(options.env ?? process.env, options.port);
  const server = createExtendServer({
    logger: (line) => console.log(line),
    ...options,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}
