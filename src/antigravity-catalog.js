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
 * Rewrite a cloned groupedModels variant list so every reference to a
 * native model id becomes our id, collapsing duplicates. This adapts to
 * the variant-list shape without inventing one: whatever fields the
 * native group carries, ours carries the same fields pointing at us.
 */
function retargetVariantList(value, nativeIds, modelId) {
  if (typeof value === "string") return nativeIds.has(value) ? modelId : value;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const mapped = retargetVariantList(item, nativeIds, modelId);
      const key = JSON.stringify(mapped);
      if (!out.some((existing) => JSON.stringify(existing) === key)) out.push(mapped);
    }
    return out;
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = retargetVariantList(item, nativeIds, modelId);
    }
    return out;
  }
  return value;
}


function variantReferencesModel(value, modelId) {
  if (value === modelId) return true;
  if (Array.isArray(value)) return value.some((v) => variantReferencesModel(v, modelId));
  if (isObject(value)) {
    return Object.values(value).some((v) => variantReferencesModel(v, modelId));
  }
  return false;
}

/**
 * Append Muse Desktop as an extra variant inside one existing native
 * groupedModels group, cloning a native variant's shape retargeted at
 * our id. Native variants keep their order; ours goes last. This puts
 * our id inside the family structure the picker actually renders, not
 * only in a new group of our own that it may never render.
 */
function appendVariantToGroup(group, nativeIds, modelId) {
  const lists = [];
  if (Array.isArray(group)) lists.push(group);
  else if (isObject(group)) {
    for (const key of ["variants", "modelIds", "variantIds", "models", "ids"]) {
      if (Array.isArray(group[key])) lists.push(group[key]);
    }
  }
  for (const list of lists) {
    if (list.some((v) => variantReferencesModel(v, modelId))) continue;
    const template = list.find((v) => variantReferencesModel(v, [...nativeIds][0])
      || [...nativeIds].some((id) => variantReferencesModel(v, id)));
    if (template === undefined) {
      if (list.every((v) => typeof v === "string")) list.push(modelId);
      continue;
    }
    list.push(retargetVariantList(
      JSON.parse(JSON.stringify(template)), nativeIds, modelId));
  }
}

function addToDisplayLists(out, modelId, nativeIds) {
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
  // groupedModels: give Muse Desktop its own group cloned from a
  // native variant list. Existing native groups are left untouched.
  if (isObject(out.groupedModels)) {
    for (const [key, group] of Object.entries(out.groupedModels)) {
      if (key !== modelId) appendVariantToGroup(group, nativeIds, modelId);
    }
    const template = Object.entries(out.groupedModels)
      .find(([key]) => key !== modelId)?.[1];
    if (template !== undefined) {
      const group = retargetVariantList(
        JSON.parse(JSON.stringify(template)), nativeIds, modelId);
      // One variant entry per effort level, each its own model id with
      // its own placeholder slot — the proven community pattern.
      const levels = [["low", "LOW"], ["medium", "MEDIUM"], ["high", "HIGH"]];
      const variantId = (level) => (level === "medium" ? modelId : `${modelId}-${level}`);
      if (Array.isArray(group?.variants)
        && group.variants.every((v) => typeof v === "string")) {
        group.variants = levels.map(([level]) => variantId(level));
      } else if (Array.isArray(group?.variants)) {
        const shape = group.variants[0] ?? { modelId };
        group.variants = levels.map(([level, label]) => {
          const variant = JSON.parse(JSON.stringify(shape));
          for (const key of Object.keys(variant)) {
            if (variant[key] === modelId) variant[key] = variantId(level);
            else if (/thinking|effort|level/i.test(key)
              && typeof variant[key] === "string") variant[key] = label;
          }
          if (!Object.values(variant).includes(variantId(level))) {
            variant.modelId = variantId(level);
          }
          return variant;
        });
      }
      out.groupedModels[modelId] = group;
    }
  } else if (Array.isArray(out.groupedModels)) {
    for (const group of out.groupedModels) {
      addToIdList(group?.modelIds, modelId);
      addToIdList(group?.variantIds, modelId);
      if (Array.isArray(group?.variants)
        && group.variants.every((v) => typeof v === "string")) {
        addToIdList(group.variants, modelId);
      }
    }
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
    catalog, 3, placeholder ?? existing, modelId);
  if (!identities) return catalog;
  const identity = identities[0];
  const template = pickTemplate(catalog, modelId);
  const nativeIds = new Set(
    modelEntries(catalog).map(({ id }) => id)
      .filter((id) => id && id !== modelId && !id.startsWith(`${modelId}-`)));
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
    ["high", identities[2], "HIGH"]];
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
  addToDisplayLists(out, modelId, nativeIds);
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
  const groupSizes = [];
  let inGrouped = false;
  const groups = isObject(catalog?.groupedModels)
    ? Object.values(catalog.groupedModels)
    : Array.isArray(catalog?.groupedModels) ? catalog.groupedModels : [];
  for (const group of groups) {
    const list = Array.isArray(group) ? group
      : Array.isArray(group?.variants) ? group.variants
        : Array.isArray(group?.modelIds) ? group.modelIds : [];
    groupSizes.push(list.length);
    if (contains(group)) inGrouped = true;
  }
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
    entryFields: entry ? Object.keys(entry).sort().join(",") : "-",
  };
}
