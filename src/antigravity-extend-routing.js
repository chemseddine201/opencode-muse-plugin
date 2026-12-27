// Endpoint routing, safe logging, and placeholder identity for
// Antigravity extend mode. This module never logs or persists OAuth
// tokens, request/response bodies, project IDs, or account identifiers.
// Routing state is keyed by a SHA-256 hash of the Authorization header
// (the raw header is used only transiently to compute that hash).
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync,
  renameSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { appConfigDir } from "./local-config.js";
import { MODEL_ID } from "./core.js";

export const PRODUCTION_UPSTREAM = "https://cloudcode-pa.googleapis.com";
export const DAILY_UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
export const PLACEHOLDER_MIN = 334;
export const PLACEHOLDER_MAX = 365;
const PLACEHOLDER_RE = /^MODEL_PLACEHOLDER_M(\d+)$/;
const ROUTE_TTL_MS = 60 * 60 * 1000;

export function upstreamEndpoints(options = {}) {
  if (options.upstream) {
    return [{ label: "custom", baseUrl: String(options.upstream).replace(/\/$/, "") }];
  }
  const configured = options.upstreams ?? {};
  return [
    { label: "daily", baseUrl: String(configured.daily ?? DAILY_UPSTREAM).replace(/\/$/, "") },
    { label: "production", baseUrl: String(configured.production ?? PRODUCTION_UPSTREAM).replace(/\/$/, "") },
  ];
}

export function endpointByLabel(endpoints, label) {
  return endpoints.find((e) => e.label === label) ?? null;
}

export function orderedEndpoints(endpoints, preferredLabel, fallbackOrder) {
  if (endpoints.length === 1) return [...endpoints];
  const labels = [];
  if (preferredLabel) labels.push(preferredLabel);
  for (const label of fallbackOrder) if (!labels.includes(label)) labels.push(label);
  const ordered = labels.map((label) => endpointByLabel(endpoints, label)).filter(Boolean);
  for (const endpoint of endpoints) if (!ordered.includes(endpoint)) ordered.push(endpoint);
  return ordered;
}

export function authRouteKey(req) {
  const auth = req?.headers?.authorization;
  if (!auth || typeof auth !== "string") return "anonymous";
  return createHash("sha256").update(auth).digest("hex");
}

export class ExtendRouteState {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.routes = new Map();
  }

  get(key) {
    const route = this.routes.get(key);
    if (!route) return null;
    if (this.now() - route.updatedAt > ROUTE_TTL_MS) {
      this.routes.delete(key);
      return null;
    }
    return route;
  }

  set(key, patch) {
    const route = { ...(this.get(key) ?? {}), ...patch, updatedAt: this.now() };
    this.routes.set(key, route);
    return route;
  }
}

/**
 * Find an explicit known Cloud Code endpoint in a loadCodeAssist response.
 * Only the two known hosts are accepted; arbitrary URLs in the response are
 * never trusted as an upstream (that would be an SSRF/open-proxy hole).
 */
export function endpointLabelFromLoadCodeAssist(value, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    if (value.includes("daily-cloudcode-pa.googleapis.com")) return "daily";
    if (value.includes("cloudcode-pa.googleapis.com")) return "production";
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = endpointLabelFromLoadCodeAssist(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    // Prefer fields that semantically name an endpoint over incidental text.
    for (const [key, item] of Object.entries(value)) {
      if (/endpoint|baseurl|apiurl|host/i.test(key)) {
        const found = endpointLabelFromLoadCodeAssist(item, depth + 1);
        if (found) return found;
      }
    }
    for (const item of Object.values(value)) {
      const found = endpointLabelFromLoadCodeAssist(item, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function safePath(pathname) {
  const path = String(pathname ?? "/");
  return /^\/[A-Za-z0-9._~:\/-]*$/.test(path) ? path : "/redacted";
}

function safeToken(value, fallback = "-") {
  const text = String(value ?? fallback);
  return /^[A-Za-z0-9._:-]+$/.test(text) ? text : fallback;
}

/**
 * Format one safe extend-proxy log line. Deliberately accepts only
 * non-sensitive fields; there is no parameter for headers or bodies.
 */
export function formatExtendLog({
  method, path, status, upstream, upstreamUrl, nativeModels, injected,
  errorClass, catalog, diagnostics, requestedModel, route, progressFrames,
} = {}) {
  const parts = [
    "[antigravity-extend]",
    `method=${safeToken(method, "UNKNOWN")}`,
    `path=${safePath(path)}`,
    `status=${Number.isInteger(status) ? status : "-"}`,
    `upstream=${safeToken(upstream)}`,
  ];
  // Full upstream URL for catalog requests: detects a hub that
  // bypasses this proxy via a hardcoded daily-cloudcode-pa endpoint.
  // Only our known/configured endpoint base + safe path, never query.
  if (typeof upstreamUrl === "string"
    && /^https?:\/\/[A-Za-z0-9._~:\/-]+$/.test(upstreamUrl)) {
    parts.push(`upstreamUrl=${upstreamUrl}`);
  }
  if (requestedModel !== undefined) {
    parts.push(`requestedModel=${safeToken(requestedModel)}`);
  }
  if (route === "ours" || route === "native") parts.push(`route=${route}`);
  if (Number.isInteger(nativeModels)) parts.push(`nativeModels=${nativeModels}`);
  if (typeof injected === "boolean") parts.push(`injected=${injected ? "yes" : "no"}`);
  // Catalog-structure counts only (see catalogStructure): which display
  // lists the native catalog carries, never ids or body content.
  if (catalog && typeof catalog === "object") {
    for (const field of ["sorts", "sortGroups", "groupedModels",
      "tieredModelIds", "webSearchModelIds"]) {
      if (Number.isInteger(catalog[field])) parts.push(`${field}=${catalog[field]}`);
    }
  }
  // Post-injection diagnostics: our placeholder id, presence flags,
  // per-group sizes, and our entry's field names only (see
  // catalogDiagnostics). Field names are identifier-shaped; anything
  // else is dropped rather than logged.
  if (diagnostics && typeof diagnostics === "object") {
    if (typeof diagnostics.placeholder === "string") {
      parts.push(`placeholder=${safeToken(diagnostics.placeholder)}`);
    }
    for (const field of ["inSorts", "inGrouped", "inTiered", "inOtherLists"]) {
      if (typeof diagnostics[field] === "boolean") {
        parts.push(`${field}=${diagnostics[field] ? "yes" : "no"}`);
      }
    }
    if (["number", "string", "-"].includes(diagnostics.thinkingLevelType)) {
      parts.push(`thinkingLevelType=${diagnostics.thinkingLevelType}`);
    }
    if (["per-level", "base", "mixed", "-"].includes(diagnostics.sortIdPattern)) {
      parts.push(`sortIdPattern=${diagnostics.sortIdPattern}`);
    }
    if (/^[0-9,]+$/.test(diagnostics.groupSizes ?? "")) {
      parts.push(`groupSizes=${diagnostics.groupSizes}`);
    }
    if (/^[A-Za-z][A-Za-z0-9_:,]*$/.test(diagnostics.groupedFields ?? "")) {
      parts.push(`groupedFields=${diagnostics.groupedFields}`);
    }
    if (/^[A-Za-z][A-Za-z0-9_,]*$/.test(diagnostics.entryFields ?? "")) {
      parts.push(`entryFields=${diagnostics.entryFields}`);
    }
  }
  if (Number.isInteger(progressFrames)) {
    parts.push(`progressFrames=${progressFrames}`);
  }
  if (errorClass) parts.push(`error=${safeToken(errorClass, "Error")}`);
  return parts.join(" ");
}

export function errorClass(error) {
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) return code;
  return error?.name && /^[A-Za-z]+$/.test(error.name) ? error.name : "Error";
}

function catalogEntries(catalog) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return [];
  if (Array.isArray(catalog.models)) {
    return catalog.models.map((entry) => ({
      id: entry?.id ?? entry?.modelId ?? null,
      model: entry?.model ?? null,
    }));
  }
  if (catalog.models && typeof catalog.models === "object") {
    return Object.entries(catalog.models).map(([id, entry]) => ({
      id, model: entry?.model ?? null,
    }));
  }
  return [];
}

export function nativeModelCount(catalog, modelId = MODEL_ID) {
  return catalogEntries(catalog).filter((entry) => entry.id !== modelId).length;
}

export function usedPlaceholderIdentities(catalog, ignoreModelId = null) {
  const used = new Set();
  // Deprecated-model enums stay reserved upstream; never reuse them.
  const scanDeprecated = (value, depth = 0) => {
    if (depth > 6 || value == null) return;
    if (typeof value === "string" && PLACEHOLDER_RE.test(value)) {
      used.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) scanDeprecated(item, depth + 1);
    } else if (typeof value === "object") {
      for (const item of Object.values(value)) scanDeprecated(item, depth + 1);
    }
  };
  scanDeprecated(catalog?.deprecatedModelIds);
  for (const entry of catalogEntries(catalog)) {
    if (ignoreModelId && (entry.id === ignoreModelId
      || entry.id?.startsWith(`${ignoreModelId}-`))) continue;
    if (typeof entry.model === "string" && PLACEHOLDER_RE.test(entry.model)) {
      used.add(entry.model);
    }
    if (typeof entry.id === "string" && PLACEHOLDER_RE.test(entry.id)) {
      used.add(entry.id);
    }
  }
  return used;
}

export function isPlaceholderIdentity(value) {
  if (typeof value !== "string") return false;
  const match = PLACEHOLDER_RE.exec(value);
  if (!match) return false;
  const n = Number(match[1]);
  return n >= PLACEHOLDER_MIN && n <= PLACEHOLDER_MAX;
}

/**
 * Allocate from the documented custom-model placeholder range only when
 * the native catalog itself exposes placeholder identities, so unused
 * slots can be established rather than guessed. Returns null (fail
 * closed) when the catalog exposes none or the range is exhausted.
 */
export function allocatePlaceholder(catalog, preferred = null, modelId = MODEL_ID) {
  return allocatePlaceholders(catalog, 1, preferred, modelId)?.[0] ?? null;
}

/**
 * Allocate `count` distinct placeholder slots. Working community
 * gateways allocate one slot per thinking-effort variant (primary slot
 * reused for the default level), all inside M334..M365.
 */
export function allocatePlaceholders(catalog, count, preferred = null, modelId = MODEL_ID) {
  const used = usedPlaceholderIdentities(catalog, modelId);
  if (used.size === 0) return null;
  const out = [];
  if (isPlaceholderIdentity(preferred) && !used.has(preferred)) out.push(preferred);
  for (let n = PLACEHOLDER_MIN; n <= PLACEHOLDER_MAX && out.length < count; n += 1) {
    const candidate = `MODEL_PLACEHOLDER_M${n}`;
    if (!used.has(candidate) && !out.includes(candidate)) out.push(candidate);
  }
  return out.length === count ? out : null;
}

export function extendStatePath(env = process.env, home) {
  return join(appConfigDir(env, home), "antigravity-extend-state.json");
}

export function readPlaceholderStates(path) {
  if (!path || !existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const list = Array.isArray(parsed?.placeholders)
      ? parsed.placeholders : [parsed?.placeholder];
    return [...new Set(list.filter(isPlaceholderIdentity))];
  } catch {
    return [];
  }
}

export function readPlaceholderState(path) {
  return readPlaceholderStates(path)[0] ?? null;
}

/**
 * Persist all placeholder assignments (no account data), atomically:
 * write a temp file in the same directory, then rename over the target.
 * An existing file is backed up first with a timestamped suffix.
 */
export function writePlaceholderState(path, placeholder) {
  const placeholders = [...new Set(
    (Array.isArray(placeholder) ? placeholder : [placeholder])
      .filter(isPlaceholderIdentity))];
  if (!path || placeholders.length === 0) return false;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (existsSync(path)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    copyFileSync(path, `${path}.bak-${stamp}`);
  }
  const temp = join(dir, `.antigravity-extend-state.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, `${JSON.stringify({
    version: 2, modelId: MODEL_ID,
    placeholder: placeholders[0], placeholders,
  }, null, 2)}\n`,
    { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* Windows: best effort */ }
  renameSync(temp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows: best effort */ }
  return true;
}
