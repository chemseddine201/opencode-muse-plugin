// Model-catalog injection for Antigravity extend mode.
//
// Real test evidence (v0.8.2, 2026-12-26): fetchAvailableModels returned
// 18 native models, our entry was injected (injected=yes) and natives
// stayed visible, but Muse Desktop did not appear in the picker. The
// v0.8.2 entry was a hand-built minimal object added only to the first
// agentModelSorts group. Public catalog-schema notes describe a richer
// response: models is a map of ModelDetails (displayName, supportsImages,
// supportsThinking, thinkingBudget, recommended, maxTokens,
// maxOutputTokens, quotaInfo, disabled, description, model, isInternal,
// ...), plus agentModelSorts, webSearchModelIds, tieredModelIds
// ({flash|pro|flashLite: [id]}) and groupedModels (a map of variant
// lists grouping per-tier ids). Community custom-model proxies also omit
// quotaInfo for custom models, since they do not consume Google quota.
//
// So v0.8.3 clones a native entry's exact shape, adds our id to every
// display list (all sort groups, a groupedModels group of our own, and
// every tiered list), and logs only catalog-structure counts so the next
// real test shows which lists the account's catalog actually carries.
//
// v0.8.4 real test: groupedModels=2 for 18 natives and the picker shows
// 7 grouped family entries (Medium/High effort variants), Muse Desktop
// still hidden. Public notes: the picker is built from catalog sort/group
// entries, groupedModels groups per-thinking-level ids into one family
// entry, and custom models use unused placeholder slots M334..M365.
// Likely filters: a brand-new groupedModels group is not rendered as a
// family, and/or a non-thinking entry is dropped from an effort-variant
// picker. So v0.8.4 also appends our id as a variant inside every
// existing native group (the structure the picker demonstrably renders),
// keeps the cloned thinking capability/fields, adds our id to any other
// top-level native-id list (e.g. commandModelIds), and logs safe
// diagnostics (allocated placeholder, per-group sizes, presence in each
// list, entry field names) to pinpoint any remaining filter.
//
// v0.8.4 real log: inSorts/inTiered/inOtherLists=yes but inGrouped=no,
// groupSizes=0,0,0 — groupedModels values carry no native model-id
// references under the field names we checked. groupedModels is
// map<string, ModelVariantList> in the catalog protobuf schema, so its
// variants likely reference models by placeholder enum value (each
// entry's `model`, e.g. MODEL_PLACEHOLDER_Mxxx) and/or unknown fields.
// v0.8.5 retargets by native ids AND native placeholder values,
// recursively finds reference-bearing arrays inside groups whatever
// their field names, and logs a safe grouped field-name/type summary.
//
// v0.8.6 real log: groupedModels values carry only displayName /
// supportedThinkingLevels / thinkingDisplayName / thinkingSuffix —
// no model references at all. It is map<baseId, thinkingGroup>, and
// native families publish per-level ids (base-low/-medium/-high).
// So we add muse-desktop-medium (own slot) and name our cloned
// group "Muse Desktop" instead of keeping the native displayName.
import { MODEL_ID, MODEL_NAME } from "./core.js";
import {
  allocatePlaceholders, nativeModelCount,
} from "./antigravity-extend-routing.js";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function modelEntries(catalog) {
  if (Array.isArray(catalog?.models)) {
    return catalog.models
      .filter(isObject)
      .map((entry) => ({ id: entry.id ?? entry.modelId ?? null, entry }));
  }
  if (isObject(catalog?.models)) {
    return Object.entries(catalog.models)
      .filter(([, entry]) => isObject(entry))
      .map(([id, entry]) => ({ id, entry }));
  }
  return [];
}

function countLists(value) {
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return Object.keys(value).length;
  return 0;
}

/**
 * Safe catalog-structure summary for logging: counts only. Never model
 * ids, display names, bodies, headers, or account/project identifiers.
 */
export function catalogStructure(catalog) {
  const sorts = Array.isArray(catalog?.agentModelSorts)
    ? catalog.agentModelSorts : [];
  let sortGroups = 0;
  for (const sort of sorts) {
    if (Array.isArray(sort?.groups)) sortGroups += sort.groups.length;
    else if (Array.isArray(sort?.modelIds)) sortGroups += 1;
  }
  return {
    sorts: sorts.length,
    sortGroups,
    groupedModels: countLists(catalog?.groupedModels),
    tieredModelIds: countLists(catalog?.tieredModelIds),
    webSearchModelIds: Array.isArray(catalog?.webSearchModelIds)
      ? catalog.webSearchModelIds.length : 0,
  };
}

function addToIdList(list, modelId) {
  if (Array.isArray(list) && !list.includes(modelId)) list.push(modelId);
}

function sortListedIds(catalog) {
  const ids = [];
  if (!Array.isArray(catalog?.agentModelSorts)) return ids;
  for (const sort of catalog.agentModelSorts) {
    if (Array.isArray(sort?.modelIds)) ids.push(...sort.modelIds);
    for (const group of Array.isArray(sort?.groups) ? sort.groups : []) {
      if (Array.isArray(group?.modelIds)) ids.push(...group.modelIds);
    }
  }
  return ids;
}

function usableTemplate(entry) {
  return isObject(entry)
    && typeof entry.displayName === "string" && entry.displayName.length > 0
    && entry.disabled !== true && entry.isInternal !== true;
}

/**
 * Pick the native entry to clone: the default model first (it is by
 * definition picker-visible), then the first sort-listed native, then
 * any usable native. Our own previous entry is never the template.
 */
function pickTemplate(catalog, modelId) {
  const entries = modelEntries(catalog)
    .filter(({ id }) => id !== modelId && !id?.startsWith(`${modelId}-`));
  const byId = new Map(entries.map(({ id, entry }) => [id, entry]));
  const preferred = [catalog?.defaultAgentModelId, ...sortListedIds(catalog)];
  for (const id of preferred) {
    if (id !== modelId && usableTemplate(byId.get(id))) return byId.get(id);
  }
  return entries.find(({ entry }) => usableTemplate(entry))?.entry ?? null;
}

/**
 * Clone a native entry's shape and retarget it at Muse Desktop.
 * Only identity/display fields change, plus clearly-safe capability
 * fields: no images/thinking (our proxy is text-only), never disabled
 * or internal, and no quotaInfo — community custom-model proxies omit
 * it because custom models do not consume Google quota, and a cloned
 * quota would misreport the native model's remaining fraction as ours.
 */
function buildEntry(template, { modelId, displayName, identity }) {
  const entry = template ? JSON.parse(JSON.stringify(template)) : {};
  delete entry.id;
  delete entry.modelId;
  delete entry.name;
  delete entry.quotaInfo;
  entry.displayName = displayName;
  entry.model = identity;
  entry.supportsImages = false;
  // Keep the cloned thinking capability and budget/level fields: the
  // current picker renders effort variants (Medium/High), and a
  // non-thinking entry may be filtered out of it. Our proxy ignores
  // thinking settings, so retaining them is harmless.
  if (!("supportsThinking" in entry)) entry.supportsThinking = true;
  if ("disabled" in entry) entry.disabled = false;
  if ("isInternal" in entry) entry.isInternal = false;
  if ("recommended" in entry) entry.recommended = true;
  if ("description" in entry) {
    entry.description = "Personal Muse via muse-cli (unofficial)";
  }
  if (!(Number.isFinite(entry.maxTokens) && entry.maxTokens > 0)) {
    entry.maxTokens = 200000;
  }
  if (!(Number.isFinite(entry.maxOutputTokens) && entry.maxOutputTokens > 0)) {
    entry.maxOutputTokens = 32000;
  }
  return entry;
}

/**
 * Reference sets for groupedModels retargeting: native model ids and
 * native placeholder identities (each entry's `model` value), plus our
 * id and allocated slots ([medium, low, high]). Grouped variants may
 * reference models by either form, under unknown field names.
 */
function referenceSets(catalog, modelId, identities) {
  const ids = new Set();
  const placeholders = new Set();
  for (const { id, entry } of modelEntries(catalog)) {
    if (!id || id === modelId || id.startsWith(`${modelId}-`)) continue;
    ids.add(id);
    if (typeof entry.model === "string" && entry.model) {
      placeholders.add(entry.model);
    }
  }
  return { ids, placeholders, modelId, identities };
}

function referencesAny(value, refs) {
  if (typeof value === "string") return refs.has(value);
  if (Array.isArray(value)) return value.some((v) => referencesAny(v, refs));
  if (isObject(value)) {
    return Object.values(value).some((v) => referencesAny(v, refs));
  }
  return false;
}

function variantReferencesModel(value, modelId) {
  return referencesAny(value, new Set([modelId]));
}

/**
 * Rewrite a cloned groupedModels value so every native reference (id
 * or placeholder) becomes ours, collapsing duplicates. Whatever fields
 * the native group carries, ours carries the same fields pointing at
 * us. `level` selects our effort variant id/slot (default medium).
 */
function retargetVariantList(value, refs, level = "medium") {
  const variantId = `${refs.modelId}-${level}`;
  const slot = level === "low" ? refs.identities[1]
    : level === "high" ? refs.identities[2]
    : refs.identities[3] ?? refs.identities[0];
  if (typeof value === "string") {
    if (refs.ids.has(value) || value === refs.modelId
      || value === `${refs.modelId}-low` || value === `${refs.modelId}-medium`
      || value === `${refs.modelId}-high`) {
      return variantId;
    }
    if (refs.placeholders.has(value) || refs.identities.includes(value)) {
      return slot;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const mapped = retargetVariantList(item, refs, level);
      const key = JSON.stringify(mapped);
      if (!out.some((existing) => JSON.stringify(existing) === key)) out.push(mapped);
    }
    return out;
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = retargetVariantList(item, refs, level);
      if (/thinking|effort|level/i.test(key) && typeof out[key] === "string"
        && /^(LOW|MEDIUM|HIGH)$/i.test(out[key])) {
        out[key] = level.toUpperCase();
      }
    }
    return out;
  }
  return value;
}

/** Every array inside `value` (any field name, any depth), deepest last. */
function collectArrays(value, out = [], depth = 0) {
  if (Array.isArray(value)) {
    out.push({ list: value, depth });
    for (const item of value) collectArrays(item, out, depth + 1);
  } else if (isObject(value)) {
    for (const item of Object.values(value)) collectArrays(item, out, depth + 1);
  }
  return out;
}

/**
 * Append Muse Desktop as an extra variant inside one existing native
 * groupedModels group: recursively find arrays holding native id or
 * placeholder references (string or object form, any field name),
 * clone a native element retargeted at us, natives/order untouched,
 * ours last. Arrays already referencing us are left alone (idempotent).
 */
function appendVariantToGroup(group, refs) {
  const nativeRefs = new Set([...refs.ids, ...refs.placeholders]);
  const ourRefs = new Set([refs.modelId, `${refs.modelId}-low`,
    `${refs.modelId}-medium`, `${refs.modelId}-high`, ...refs.identities]);
  const candidates = collectArrays(group)
    .filter(({ list }) => list.some((v) => referencesAny(v, nativeRefs)))
    .sort((a, b) => b.depth - a.depth);
  for (const { list } of candidates) {
    if (list.some((v) => referencesAny(v, ourRefs))) continue;
    const template = list.find((v) => referencesAny(v, nativeRefs));
    if (template === undefined) continue;
    list.push(retargetVariantList(
      JSON.parse(JSON.stringify(template)), refs));
  }
}

/**
 * In our own cloned group, expand each reference-bearing array into
 * low/medium/high effort variants (own id + own slot per level).
 */
function expandEffortArrays(group, refs) {
  const ourRefs = new Set([refs.modelId, `${refs.modelId}-low`,
    `${refs.modelId}-medium`, `${refs.modelId}-high`, ...refs.identities]);
  const walk = (value) => {
    if (Array.isArray(value)) {
      const expanded = value.length > 0
        && value.every((v) => referencesAny(v, ourRefs));
      if (expanded) {
        const shape = value[0];
        return ["low", "medium", "high"].map((level) => retargetVariantList(
          JSON.parse(JSON.stringify(shape)), refs, level));
      }
      return value.map(walk);
    }
    if (isObject(value)) {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = walk(item);
      return out;
    }
    return value;
  };
  return walk(group);
}

function addToDisplayLists(out, modelId, refs, displayName) {
  const nativeIds = refs.ids;
  // Every agentModelSorts group/list, not only the first: the picker
  // may render a different sort than the first one in the response.
  if (Array.isArray(out.agentModelSorts)) {
    for (const sort of out.agentModelSorts) {
      addToIdList(sort?.modelIds, modelId);
      for (const group of Array.isArray(sort?.groups) ? sort.groups : []) {
        addToIdList(group?.modelIds, modelId);
      }
    }
  }
  // groupedModels: append our variant inside every existing native
  // group, and give Muse Desktop its own group cloned from a native
  // one, retargeted by id and placeholder, one variant per effort
  // level with its own placeholder slot.
  if (isObject(out.groupedModels)) {
    for (const [key, group] of Object.entries(out.groupedModels)) {
      if (key !== modelId) appendVariantToGroup(group, refs);
    }
    const nativeGroups = Object.entries(out.groupedModels)
      .filter(([key]) => key !== modelId).map(([, group]) => group);
    const template = nativeGroups.find((group) =>
      Array.isArray(group?.supportedThinkingLevels)
      && group.supportedThinkingLevels.length >= 3) ?? nativeGroups[0];
    if (template !== undefined) {
      const cloned = retargetVariantList(
        JSON.parse(JSON.stringify(template)), refs);
      const group = expandEffortArrays(cloned, refs);
      if (isObject(group)) group.displayName = displayName;
      out.groupedModels[modelId] = group;
    }
  } else if (Array.isArray(out.groupedModels)) {
    for (const group of out.groupedModels) appendVariantToGroup(group, refs);
  }
  // tieredModelIds ({flash|pro|flashLite: [id]} or arrays of lists):
  // append to every list so native priority order is preserved.
  if (isObject(out.tieredModelIds)) {
    for (const list of Object.values(out.tieredModelIds)) {
      addToIdList(list, modelId);
      if (isObject(list)) {
        addToIdList(list.modelIds, modelId);
        addToIdList(list.ids, modelId);
      }
    }
  } else if (Array.isArray(out.tieredModelIds)) {
    for (const list of out.tieredModelIds) {
      addToIdList(list, modelId);
      if (isObject(list)) addToIdList(list.modelIds, modelId);
    }
  }
  // Any other top-level list of native ids (e.g. commandModelIds on
  // newer catalogs) may be what a picker surface renders; append ours.
  for (const [key, value] of Object.entries(out)) {
    if (["models", "agentModelSorts", "groupedModels", "tieredModelIds",
      "webSearchModelIds", "defaultAgentModelId"].includes(key)) continue;
    if (Array.isArray(value) && value.every((v) => typeof v === "string")
      && value.some((v) => nativeIds.has(v))) {
      addToIdList(value, modelId);
    }
  }
  // webSearchModelIds is deliberately untouched: Muse Desktop is a
  // chat/agent model here, not a web-search model.
}

/**
 * Inject Muse Desktop into a fetchAvailableModels catalog WITHOUT
 * touching native models, their order, or any default field. Pure:
 * input untouched, idempotent. Fail closed: with no native models, or
 * no safely allocatable placeholder identity, the catalog is returned
 * unchanged rather than presenting Muse Desktop alone or guessing an
 * identity that may collide with a native one.
 */
export function injectExtendModel(catalog, {
  modelId = MODEL_ID, displayName = MODEL_NAME, placeholder = null,
} = {}) {
  if (!isObject(catalog)) return catalog;
  if (nativeModelCount(catalog, modelId) === 0) return catalog;
  const existing = Array.isArray(catalog.models)
    ? catalog.models.find((m) => m?.id === modelId || m?.modelId === modelId)?.model
    : catalog.models?.[modelId]?.model;
  const identities = allocatePlaceholders(
    catalog, 4, placeholder ?? existing, modelId);
  if (!identities) return catalog;
  const identity = identities[0];
  const template = pickTemplate(catalog, modelId);
  const refs = referenceSets(catalog, modelId, identities);
  const out = JSON.parse(JSON.stringify(catalog));
  const entry = buildEntry(template, { modelId, displayName, identity });
  if (isObject(out.models)) {
    out.models[modelId] = entry;
  } else if (Array.isArray(out.models)) {
    const index = out.models.findIndex(
      (m) => m?.id === modelId || m?.modelId === modelId);
    if (index >= 0) out.models[index] = { id: modelId, ...entry };
    else out.models.push({ id: modelId, ...entry });
  } else {
    return catalog;
  }
  // Effort-variant entries, each with its own placeholder slot.
  const variantEntries = [["low", identities[1], "LOW"],
    ["medium", identities[3], "MEDIUM"], ["high", identities[2], "HIGH"]];
  for (const [level, slot, label] of variantEntries) {
    const variant = buildEntry(template, {
      modelId: `${modelId}-${level}`, displayName, identity: slot });
    if ("thinkingLevel" in variant) variant.thinkingLevel = label;
    if (isObject(out.models)) out.models[`${modelId}-${level}`] = variant;
    else if (Array.isArray(out.models)) {
      const index = out.models.findIndex(
        (m) => m?.id === `${modelId}-${level}`);
      if (index >= 0) out.models[index] = { id: `${modelId}-${level}`, ...variant };
      else out.models.push({ id: `${modelId}-${level}`, ...variant });
    }
  }
  if ("thinkingLevel" in entry) entry.thinkingLevel = "MEDIUM";
  addToDisplayLists(out, modelId, refs, displayName);
  return out;
}

/**
 * Safe post-injection diagnostics for logging: our allocated placeholder,
 * per-group variant counts, whether our id is present in each list type,
 * and our entry's field names only. No native ids, names, or bodies.
 */
export function catalogDiagnostics(catalog, modelId = MODEL_ID) {
  const entry = Array.isArray(catalog?.models)
    ? catalog.models.find((m) => m?.id === modelId || m?.modelId === modelId)
    : catalog?.models?.[modelId];
  const contains = (value) => variantReferencesModel(value, modelId);
  // Our grouped reference may be our placeholder slot, not only our id.
  const ourSlots = modelEntries(catalog)
    .filter(({ id }) => id === modelId || id?.startsWith(`${modelId}-`))
    .map(({ entry: e }) => e.model)
    .filter((m) => typeof m === "string");
  const ourRefs = new Set([modelId, `${modelId}-low`,
    `${modelId}-medium`, `${modelId}-high`, ...ourSlots]);
  const groupSizes = [];
  let inGrouped = isObject(catalog?.groupedModels)
    && Object.hasOwn(catalog.groupedModels, modelId);
  const groups = isObject(catalog?.groupedModels)
    ? Object.values(catalog.groupedModels)
    : Array.isArray(catalog?.groupedModels) ? catalog.groupedModels : [];
  for (const group of groups) {
    const sizes = collectArrays(group).map(({ list }) => list.length);
    groupSizes.push(sizes.length ? Math.max(...sizes) : 0);
    if (referencesAny(group, ourRefs)) inGrouped = true;
  }
  // Safe grouped shape summary: field names with value type/count only.
  // Never values, native ids, display names, or account identifiers.
  const fieldKinds = new Set();
  const walkFields = (value, depth = 0) => {
    if (depth > 6) return;
    if (Array.isArray(value)) {
      for (const item of value) walkFields(item, depth + 1);
    } else if (isObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
          const kind = Array.isArray(item) ? `array${item.length}`
            : isObject(item) ? "object" : typeof item;
          fieldKinds.add(`${key}:${kind}`);
        }
        walkFields(item, depth + 1);
      }
    }
  };
  walkFields(catalog?.groupedModels);
  const groupedFields = [...fieldKinds].sort().join(",") || "-";
  let inOtherLists = false;
  for (const [key, value] of Object.entries(catalog ?? {})) {
    if (["models", "agentModelSorts", "groupedModels", "tieredModelIds",
      "webSearchModelIds", "defaultAgentModelId"].includes(key)) continue;
    if (Array.isArray(value) && value.includes(modelId)) inOtherLists = true;
  }
  return {
    placeholder: typeof entry?.model === "string" ? entry.model : "-",
    inSorts: contains(catalog?.agentModelSorts),
    inGrouped,
    inTiered: contains(catalog?.tieredModelIds),
    inOtherLists,
    groupSizes: groupSizes.join(",") || "-",
    groupedFields,
    entryFields: entry ? Object.keys(entry).sort().join(",") : "-",
  };
}
