// Model discovery for the picker.
//
// Reality check (2026-12-26): `muse-cli` exposes no models/list command
// (documented commands: chat, threads, history, send, watch, files,
// download, feed, goals, ideas, session-*, status, auth, raw, ...), and no
// documented gateway metadata lists the personal agent's available models.
// So there is currently NO real source to discover models from, and this
// package must not invent a catalog (no hardcoded Spark/Wonder/Ember).
//
// discoverModels() therefore returns ONLY the default model today. It is
// the single plug-in point for real discovery later: when muse-cli or the
// gateway exposes a model list, implement it here and every consumer
// (OpenCode registration, editor snippets, proxy /v1/models) picks it up.
//
// Manual override: OPENCODE_MUSE_PLUGIN_MODELS is a comma-separated list of
// extra model ids the user knows about, each optionally `id|Display Name`:
//   OPENCODE_MUSE_PLUGIN_MODELS="muse-spark-1.3|Muse Spark 1.3,other-model"
// The default model is always first and always present.

export const MODEL_ID = "chemseddine201"; // default id, kept for backward compat
export const MODEL_NAME = "Muse Desktop";
export const DEFAULT_MODEL = { id: MODEL_ID, name: MODEL_NAME, default: true };

export function parseModelsEnv(value) {
  const out = [];
  const seen = new Set([MODEL_ID]);
  for (const raw of String(value ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const [idPart, ...nameParts] = entry.split("|");
    const id = idPart.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: nameParts.join("|").trim() || id });
  }
  return out;
}

/**
 * The models to show in pickers. Default-only unless the user configured
 * OPENCODE_MUSE_PLUGIN_MODELS. `env` is injectable for tests.
 */
export function discoverModels(env = process.env) {
  return [DEFAULT_MODEL, ...parseModelsEnv(env?.OPENCODE_MUSE_PLUGIN_MODELS)];
}

/**
 * Resolve a selected model id to {id, name}. Known (discovered/manual)
 * ids get their display name; an unknown non-default id is passed through
 * as-is so a stale/manual selection still reaches the prompt preference;
 * empty/default resolves to the default model.
 */
export function resolveModel(modelId, env = process.env) {
  const found = discoverModels(env).find((m) => m.id === modelId);
  if (found) return found;
  if (modelId && modelId !== MODEL_ID) return { id: modelId, name: modelId };
  return DEFAULT_MODEL;
}
