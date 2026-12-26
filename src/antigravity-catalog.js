// Model-catalog injection for Antigravity extend mode.
//
// Real tests (v0.8.2-0.8.6): 18 natives, injected=yes, natives
// visible, Muse Desktop hidden from the picker every time.
// v0.8.7 follows the live-verified antigravity-add-model recipe:
// natives/defaultAgentModelId/tieredModelIds/role lists stay
// byte-identical (tiered drives flash/pro routing, not the picker);
// only agentModelSorts gains muse-desktop-medium (native per-level
// pattern), groupedModels gains our own base-id group, and entries
// carry explicit provider/tokenizer/mime fields. thinkingLevel is
// int32 in the real catalog schema: writing "MEDIUM" strings (as
// <=0.8.6 did) type-corrupts our entries and the hub drops them.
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

const LEVEL_NUMBER = { low: 1, medium: 2, high: 3 };

/** thinkingLevel in the template's own type: numeric stays 1/2/3. */
function levelValue(template, level) {
  const current = template?.thinkingLevel;
  if (typeof current === "number") return LEVEL_NUMBER[level];
  if (typeof current === "string") return level.toUpperCase();
  return undefined;
}

/** Drop nested cloned fields that still point at a native model. */
function stripNativeRefs(value, refs) {
  if (Array.isArray(value)) {
    return value
      .filter((v) => !(typeof v === "string"
        && (refs.ids.has(v) || refs.placeholders.has(v))))
      .map((v) => stripNativeRefs(v, refs));
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string"
        && (refs.ids.has(item) || refs.placeholders.has(item))) continue;
      out[key] = stripNativeRefs(item, refs);
    }
    return out;
  }
  return value;
}

/** Retarget a cloned value's native references at our own entry. */
function retargetToSelf(value, refs, modelId, identity) {
  if (typeof value === "string") {
    if (refs.ids.has(value)) return modelId;
    if (refs.placeholders.has(value)) return identity;
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => retargetToSelf(v, refs, modelId, identity));
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = retargetToSelf(item, refs, modelId, identity);
    }
    return out;
  }
  return value;
}

/**
 * Clone a native entry's shape and retarget it at Muse Desktop.
 * Identity/display/capability fields are set explicitly (add-model
 * recipe); nested fields still pointing at natives are stripped;
 * quotaInfo is omitted (proven fine for custom models; a cloned
 * quota would misreport the native model's fraction as ours).
 * Every overwritten field keeps the template's type.
 */
function buildEntry(template, { modelId, displayName, identity, level = "medium", refs }) {
  const entry = template ? JSON.parse(JSON.stringify(template)) : {};
  delete entry.id;
  delete entry.modelId;
  delete entry.name;
  delete entry.quotaInfo;
  if (entry.modelExperiments !== undefined && refs) {
    entry.modelExperiments = retargetToSelf(
      entry.modelExperiments, refs, modelId, identity);
  }
  const cleaned = refs ? stripNativeRefs(entry, refs) : entry;
  cleaned.displayName = displayName;
  cleaned.model = identity;
  cleaned.apiProvider = "API_PROVIDER_GOOGLE_GEMINI";
  cleaned.modelProvider = "MODEL_PROVIDER_GOOGLE";
  cleaned.tokenizerType = "LLAMA_WITH_SPECIAL";
  // supported_mime_types is a proto map (object), not an array:
  // the hub rejects the whole catalog if it is an array (verified
  // 2026-12-26 in cloudcode.log). Keep the template's object as-is;
  // if the template has none, omit the field instead of inventing
  // a shape.
  if (cleaned.supportedMimeTypes !== undefined
    && (typeof cleaned.supportedMimeTypes !== "object"
      || cleaned.supportedMimeTypes === null
      || Array.isArray(cleaned.supportedMimeTypes))) {
    delete cleaned.supportedMimeTypes;
  }
  cleaned.supportsImages = false;
  // Keep cloned thinking capability/budget: the picker renders
  // effort variants; our proxy ignores thinking settings.
  if (!("supportsThinking" in cleaned)) cleaned.supportsThinking = true;
  const thinking = levelValue(template, level);
  if (thinking !== undefined) cleaned.thinkingLevel = thinking;
  else delete cleaned.thinkingLevel;
  if ("disabled" in cleaned) cleaned.disabled = false;
  if ("isInternal" in cleaned) cleaned.isInternal = false;
  cleaned.recommended = true;
  if ("description" in cleaned) {
    cleaned.description = "Personal Muse via muse-cli (unofficial)";
  }
  if (!(Number.isFinite(cleaned.maxTokens) && cleaned.maxTokens > 0)) {
    cleaned.maxTokens = 200000;
  }
  if (!(Number.isFinite(cleaned.maxOutputTokens) && cleaned.maxOutputTokens > 0)) {
    cleaned.maxOutputTokens = 32000;
  }
  return cleaned;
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
      if (/thinking|effort|level/i.test(key) && typeof out[key] === "number"
        && [1, 2, 3, 100].includes(out[key])) {
        out[key] = LEVEL_NUMBER[level];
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
  // Sorts only, per-level id only (native pattern; the picker
  // collapses levels via groupedModels[base]). tieredModelIds,
  // webSearchModelIds, role lists and every other top-level list
  // stay byte-identical: they drive routing, not the picker.
  if (Array.isArray(out.agentModelSorts)) {
    for (const sort of out.agentModelSorts) {
      addToIdList(sort?.modelIds, `${modelId}-medium`);
      for (const group of Array.isArray(sort?.groups) ? sort.groups : []) {
        addToIdList(group?.modelIds, `${modelId}-medium`);
      }
    }
  }
  // Own groupedModels group cloned from a native thinking group.
  // No cloned thinkingSuffix: we publish no "<id>-thinking" entry
  // for it to match. Native groups are never touched.
  if (isObject(out.groupedModels)) {
    const nativeGroups = Object.entries(out.groupedModels)
      .filter(([key]) => key !== modelId).map(([, group]) => group);
    const template = nativeGroups.find((group) =>
      Array.isArray(group?.supportedThinkingLevels)
      && group.supportedThinkingLevels.length >= 3) ?? nativeGroups[0];
    if (template !== undefined) {
      const cloned = retargetVariantList(
        JSON.parse(JSON.stringify(template)), refs);
      const group = expandEffortArrays(cloned, refs);
      if (isObject(group)) {
        group.displayName = displayName;
        delete group.thinkingSuffix;
      }
      out.groupedModels[modelId] = group;
    }
  }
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
  const entry = buildEntry(template, {
    modelId, displayName, identity, level: "medium", refs });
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
  const variantEntries = [["low", identities[1]],
    ["medium", identities[3]], ["high", identities[2]]];
  for (const [level, slot] of variantEntries) {
    const variant = buildEntry(template, {
      modelId: `${modelId}-${level}`,
      displayName: `${displayName} ${level[0].toUpperCase()}${level.slice(1)}`,
      identity: slot, level, refs });
    if (isObject(out.models)) out.models[`${modelId}-${level}`] = variant;
    else if (Array.isArray(out.models)) {
      const index = out.models.findIndex(
        (m) => m?.id === `${modelId}-${level}`);
      if (index >= 0) out.models[index] = { id: `${modelId}-${level}`, ...variant };
      else out.models.push({ id: `${modelId}-${level}`, ...variant });
    }
  }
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
  const medium = Array.isArray(catalog?.models)
    ? catalog.models.find((m) => m?.id === `${modelId}-medium`)
    : catalog?.models?.[`${modelId}-medium`];
  const nativeSortIds = sortListedIds(catalog)
    .filter((id) => typeof id === "string" && !id.startsWith(modelId));
  const perLevel = nativeSortIds
    .filter((id) => /-(low|medium|high|xhigh)$/.test(id)).length;
  const sortIdPattern = nativeSortIds.length === 0 ? "-"
    : perLevel === nativeSortIds.length ? "per-level"
    : perLevel === 0 ? "base" : "mixed";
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
    inSorts: variantReferencesModel(
      catalog?.agentModelSorts, `${modelId}-medium`),
    thinkingLevelType: medium && "thinkingLevel" in medium
      ? typeof medium.thinkingLevel : "-",
    sortIdPattern,
    inGrouped,
    inTiered: contains(catalog?.tieredModelIds),
    inOtherLists,
    groupSizes: groupSizes.join(",") || "-",
    groupedFields,
    entryFields: entry ? Object.keys(entry).sort().join(",") : "-",
  };
}
