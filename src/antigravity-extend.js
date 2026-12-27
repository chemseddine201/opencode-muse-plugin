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
// defaultAgentModelId, agentModelSorts: [{groups:[{modelIds}]}], plus
// groupedModels/tieredModelIds/webSearchModelIds on newer catalogs
// (see src/antigravity-catalog.js for the injection details) };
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
import { MODEL_ID } from "./core.js";
import {
  DAILY_UPSTREAM, ExtendRouteState, PRODUCTION_UPSTREAM, allocatePlaceholder,
  allocatePlaceholders,
  authRouteKey, endpointLabelFromLoadCodeAssist, errorClass,
  extendStatePath, formatExtendLog, nativeModelCount, orderedEndpoints,
  readPlaceholderStates, upstreamEndpoints, writePlaceholderState,
} from "./antigravity-extend-routing.js";
import {
  geminiProgressFrame, geminiToOpenAi, hasUnsupportedAttachment,
  isOurGeneration, openAiToGemini, requestedModelLabel,
} from "./antigravity-translation.js";
import { catalogDiagnostics, catalogStructure, injectExtendModel } from "./antigravity-catalog.js";
import { readOpenAiCompletion } from "./antigravity-stream.js";
import { resolveOptions, startHeartbeat } from "./muse-cli.js";
import { extendPort } from "./antigravity-settings.js";

export {
  geminiProgressFrame, geminiToOpenAi, hasUnsupportedAttachment,
  isOurGeneration, openAiToGemini, requestedModelLabel,
};
export { catalogDiagnostics, catalogStructure, injectExtendModel };
export {
  DEFAULT_EXTEND_PORT, EXTEND_SETTING_KEY, extendPort, extendBaseUrl,
  antigravitySettingsCandidates, antigravitySettingsPath,
  readExtendSetting, mergeExtendSetting, removeExtendSetting,
} from "./antigravity-settings.js";
export const DEFAULT_UPSTREAM = PRODUCTION_UPSTREAM;
export { DAILY_UPSTREAM, PRODUCTION_UPSTREAM };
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
  let placeholders = options.placeholders
    ?? (options.placeholder ? [options.placeholder]
      : readPlaceholderStates(statePath));
  let placeholder = placeholders[0] ?? null;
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

  const server = createServer(async (req, res) => {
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

      if (isGeneration) {
        log({ method: req.method, path: url.pathname,
          upstream: "route-check",
          requestedModel: requestedModelLabel(bodyJson),
          route: isOurGeneration(bodyJson, modelId, placeholders)
            ? "ours" : "native" });
      }
      if (isGeneration && isOurGeneration(bodyJson, modelId, placeholders)) {
        if (hasUnsupportedAttachment(bodyJson)) {
          return sendJson(res, 400, { error: { message:
            "Attachments are not supported for Muse Desktop: your " +
            "personal Muse cannot receive binary files/images through " +
            "muse-cli send, so nothing was sent. Describe the " +
            "attachment or paste its text instead." } });
        }
        // Hold the Antigravity connection open from the first byte and
        // heartbeat while the Muse turn (subagents included) runs.
        // Previously nothing was written until the whole reply landed,
        // so idle/header timeouts killed long turns and the finished
        // reply never reached the UI.
        const wantsStream = url.pathname.endsWith(":streamGenerateContent");
        let framesWritten = 0;
        let stopHeartbeat = () => {};
        let emitProgress = () => {};
        let separateFinal = () => {};
        if (wantsStream) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          res.flushHeaders();
          // First frame is a valid (empty) Gemini candidate so strict
          // SSE parsers see data immediately; heartbeats follow.
          // No finishReason here (0.9.2): STOP on the opening frame
          // may make the hub stop painting progress frames live.
          res.write(`data: ${JSON.stringify(geminiProgressFrame(""))}\r\n\r\n`);
          framesWritten++;
          // Owner-verified 2026-12-27: Antigravity does not render
          // thought:true parts from this model, and SSE comments are
          // invisible — progress must be visible text or it is lost.
          let progressVisible = 0;
          const visible = (text) => {
            if (res.writableEnded) return;
            res.write(`data: ${JSON.stringify(geminiProgressFrame(text))}\r\n\r\n`);
            framesWritten++;
            progressVisible++;
          };
          emitProgress = visible;
          // Keep-alive comments only: progress lines (including the
          // throttled still-working) come from the proxy renderer via
          // reasoning_content — a second still-working here spammed
          // the turn every 30s (owner screenshot, 2026-12-28).
          stopHeartbeat = startHeartbeat(
            () => { if (!res.writableEnded) res.write(": keep-alive\n\n"); },
            resolveOptions(options.providerOptions ?? {}).heartbeatMs,
          );
          // Blank line between the progress list and the final answer
          // so the report does not run into the last progress line.
          separateFinal = () => { if (progressVisible) visible("\n"); };
        }
        const failLocal = (status, message) => {
          stopHeartbeat();
          log({ method: req.method, path: url.pathname, status: 502, upstream: "local" });
          if (wantsStream) {
            // Headers already sent: surface the error as a Gemini frame.
            const gemini = openAiToGemini({ choices: [{ message: {
              role: "assistant", content: `Muse Desktop error: ${message}`,
            } }] });
            if (!res.writableEnded) {
              separateFinal();
              res.write(`data: ${JSON.stringify(gemini)}\r\n\r\n`);
              res.end();
            }
            return undefined;
          }
          return sendJson(res, status, { error: { message } });
        };
        const ac = new AbortController();
        res.on("close", () => { if (!res.writableEnded) ac.abort(); });
        let local;
        try {
          local = await fetchImpl(`http://127.0.0.1:${localProxyPort}/v1/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            // Streaming + incremental consumption keeps this fetch leg
            // alive past undici's default inactivity timeouts.
            body: JSON.stringify({ ...geminiToOpenAi(bodyJson, modelId), stream: true }),
            signal: ac.signal,
          });
        } catch (e) {
          log({ method: req.method, path: url.pathname, status: 502,
            upstream: "local", errorClass: errorClass(e) });
          return failLocal(502,
            "Muse Desktop local proxy unavailable. Is " +
            "`npx opencode-muse-plugin serve-extend` running and muse-cli logged in?");
        }
        let completion = null;
        let streamError = null;
        try {
          completion = await readOpenAiCompletion(local,
            wantsStream ? emitProgress : undefined);
        } catch (e) {
          streamError = e;
        }
        if (!local.ok || !completion || streamError) {
          return failLocal(502, streamError
            ? streamError.message
            : `Muse Desktop local proxy error (HTTP ${local.status}). ` +
              "Is `npx opencode-muse-plugin serve-extend` running and muse-cli logged in?");
        }
        stopHeartbeat();
        log({ method: req.method, path: url.pathname, status: 200,
          upstream: "local", progressFrames: framesWritten });
        const gemini = openAiToGemini(completion);
        if (wantsStream) {
          if (!res.writableEnded) {
            separateFinal();
            res.write(`data: ${JSON.stringify(gemini)}\r\n\r\n`);
            res.end();
          }
          return undefined;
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
              upstream: endpoint.label,
              upstreamUrl: `${endpoint.baseUrl}${url.pathname}`,
              nativeModels: 0, injected: false,
              errorClass: errorClass(e) });
            continue;
          }
          last = attempt;
          if (!attempt.ok) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label,
              upstreamUrl: `${endpoint.baseUrl}${url.pathname}`,
              nativeModels: 0, injected: false });
            continue;
          }
          let catalog = null;
          try { catalog = JSON.parse(attempt.body.toString("utf8")); } catch { /* handled below */ }
          const count = catalog ? nativeModelCount(catalog, modelId) : 0;
          if (!catalog || count === 0) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label,
              upstreamUrl: `${endpoint.baseUrl}${url.pathname}`,
              nativeModels: count, injected: false,
              catalog: catalog ? catalogStructure(catalog) : null,
              errorClass: catalog ? "EmptyNativeCatalog" : "UnparseableCatalog" });
            continue;
          }
          routes.set(routeKey, { preferred: endpoint.label });
          const identity = allocatePlaceholder(catalog, placeholder, modelId);
          if (!identity) {
            log({ method: req.method, path: url.pathname, status: attempt.status,
              upstream: endpoint.label,
              upstreamUrl: `${endpoint.baseUrl}${url.pathname}`,
              nativeModels: count, injected: false,
              catalog: catalogStructure(catalog),
              errorClass: "NoSafePlaceholder" });
            return sendBuffer(res, attempt.status, attempt.headers, attempt.body);
          }
          placeholder = identity;
          placeholders = allocatePlaceholders(catalog, 4, identity, modelId)
            ?? [identity];
          try { writePlaceholderState(statePath, placeholders); } catch { /* identity still stable in-process */ }
          const injectedCatalog = injectExtendModel(catalog, { modelId, placeholder: identity });
          log({ method: req.method, path: url.pathname, status: attempt.status,
            upstream: endpoint.label,
            upstreamUrl: `${endpoint.baseUrl}${url.pathname}`,
            nativeModels: count, injected: true,
            catalog: catalogStructure(catalog),
            diagnostics: catalogDiagnostics(injectedCatalog, modelId) });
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
  // Long Muse turns outlive Node's 300s requestTimeout/socket defaults;
  // heartbeats + the muse-cli per-turn timeout govern the connection.
  server.requestTimeout = 0;
  server.timeout = 0;
  return server;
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
