// Antigravity install-side logic: self-healing gateway cleanup (damage
// left by <=0.6.0 auto-linking), extend-mode apply/remove, and the
// restore-antigravity command. Opt-in semantics live in installer.js;
// everything here only removes/undoes what this plugin itself added,
// with a timestamped backup before any config write.
import {
  existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { appConfigDir, proxyPort, readToken } from "./local-config.js";
import { MODEL_ID } from "./core.js";
import { antigravityConfigPath, removeAntigravityOurs } from "./editors.js";
import {
  antigravitySettingsPath, extendBaseUrl, extendPort, mergeExtendSetting,
  removeExtendSetting,
} from "./antigravity-extend.js";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Find a pre-damage models.defaultModelId in the timestamped backups kept
 * next to Antigravity's config.json (oldest first: the earliest backup is
 * the one taken before the old auto-linking version first wrote there).
 */
export function antigravityBackupDefault(configPath) {
  const dir = dirname(configPath);
  const base = configPath.slice(dir.length + 1);
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(`${base}.bak-`)).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
      const d = parsed?.models?.defaultModelId;
      if (typeof d === "string" && d && d !== MODEL_ID) {
        return { defaultModelId: d, backupPath: join(dir, name) };
      }
    } catch { /* unreadable backup: keep looking */ }
  }
  return null;
}

/**
 * Remove this plugin's Antigravity gateway/model entries from config.json
 * (self-healing migration for damage left by older auto-linking versions,
 * and the restore-antigravity command). Only what this plugin added is
 * removed; unrelated config and other models are untouched. A timestamped
 * backup of the current file is written before any change.
 */
export function cleanupAntigravity({ home = homedir(), env = process.env, port, token = null, dryRun = false, log = (l) => console.log(l), now = () => new Date(), configPath = null } = {}) {
  const path = configPath || antigravityConfigPath(home);
  const result = {
    path, changed: false, removedGateway: false, removedModelIds: [],
    defaultAction: null, defaultRestoredFrom: null, backupPath: null, dryRun,
  };
  if (!existsSync(path)) return result;
  const existingText = readFileSync(path, "utf8");
  const backupDefault = antigravityBackupDefault(path);
  let cleaned;
  try {
    cleaned = removeAntigravityOurs(existingText, {
      token: token ?? readToken(env, home),
      port: port ?? proxyPort(env),
      restoreDefaultModelId: backupDefault?.defaultModelId ?? null,
    });
  } catch (e) {
    log(`! Antigravity config ${path} could not be parsed (${e.message}); leaving it untouched.`);
    return result;
  }
  if (!cleaned.changed) return result;
  Object.assign(result, {
    changed: true,
    removedGateway: cleaned.removedGateway,
    removedModelIds: cleaned.removedModelIds,
    defaultAction: cleaned.defaultAction,
    defaultRestoredFrom: cleaned.defaultAction === "restored" ? backupDefault.backupPath : null,
  });
  const what = [];
  if (cleaned.removedGateway) what.push("removed this plugin's gateway section");
  if (cleaned.removedModelIds.length) {
    what.push(`removed this plugin's model entries (${cleaned.removedModelIds.join(", ")})`);
  }
  if (cleaned.defaultAction === "restored") {
    what.push(`restored models.defaultModelId to "${backupDefault.defaultModelId}" from backup ${backupDefault.backupPath}`);
  } else if (cleaned.defaultAction === "removed") {
    what.push("removed the forced models.defaultModelId (Antigravity will use its own default)");
  }
  if (dryRun) {
    log(`[dry-run] Would clean up Antigravity config ${path}: ${what.join("; ")}.`);
    return result;
  }
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  result.backupPath = `${path}.bak-${stamp}`;
  writeFileSync(result.backupPath, existingText);
  writeFileSync(path, cleaned.text);
  log(`✓ Antigravity cleanup (${path}): ${what.join("; ")}.`);
  log(`  Backup of the previous file kept: ${result.backupPath}`);
  log("  Your other Antigravity models and settings were left untouched.");
  log("! Known bug fixed in 0.7.0: versions up to 0.6.0 could enable");
  log("  Antigravity gateway mode on install and replace the default model,");
  log("  making existing Antigravity models disappear. This cleanup just");
  log("  undid that. Manual recovery: edit ~/.gemini/config/config.json");
  log("  (Windows: C:\\Users\\<you>\\.gemini\\config\\config.json), remove the");
  log('  "gateway" section and our model from models.list, restore');
  log("  defaultModelId, or restore the timestamped backup next to it — or");
  log("  run: npx opencode-muse-plugin restore-antigravity");
  return result;
}


function extendStatePath(env, home) {
  return join(appConfigDir(env, home), "antigravity-extend.json");
}

function readExtendState(env, home) {
  try {
    return JSON.parse(readFileSync(extendStatePath(env, home), "utf8"));
  } catch { return null; }
}

export const EXTEND_WARNING = [
  "! WARNING: --extend-antigravity is UNOFFICIAL. It runs a local proxy that",
  "  intercepts Antigravity's internal Cloud Code traffic so Muse Desktop",
  "  appears alongside the native models (which stay untouched, OAuth",
  "  included). Google's terms may not allow this and your Antigravity",
  "  account could be suspended. The extend proxy must be running while",
  "  Antigravity is open, or Antigravity cannot reach Cloud Code:",
  "    npx opencode-muse-plugin serve-extend",
  "  Undo everything with:",
  "    npx opencode-muse-plugin restore-antigravity",
];

/**
 * Apply extend mode: set jetski.cloudCodeUrl in Antigravity IDE
 * settings.json (timestamped backup first, path printed) and remember the
 * previous value so restore can put it back exactly.
 */
export function applyAntigravityExtend({ platform = process.platform, env = process.env, home = homedir(), port, dryRun = false, log = (l) => console.log(l), now = () => new Date(), settingsPath = null } = {}) {
  const path = settingsPath || antigravitySettingsPath(platform, env, home);
  const url = extendBaseUrl(extendPort(env, port ?? undefined));
  const result = { path, url, changed: false, backupPath: null, previousValue: null, dryRun, detected: existsSync(path) };
  const existingText = existsSync(path) ? readFileSync(path, "utf8") : "";
  const merged = mergeExtendSetting(existingText, url);
  result.previousValue = merged.previousValue;
  result.changed = merged.changed;
  if (!result.detected) {
    log(`! Antigravity IDE settings not found; writing ${path} anyway.`);
    log("  If your Antigravity build ignores jetski.cloudCodeUrl, Muse Desktop");
    log("  simply will not appear; restore-antigravity removes the setting.");
  }
  if (!merged.changed) {
    log(`✓ Antigravity extend: already set (${path} -> ${url})`);
    return result;
  }
  if (dryRun) {
    log(`[dry-run] Would back up and set jetski.cloudCodeUrl=${url} in ${path}` +
      (merged.previousValue != null ? ` (previous value: ${JSON.stringify(merged.previousValue)})` : ""));
    return result;
  }
  mkdirSync(dirname(path), { recursive: true });
  if (existingText) {
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    result.backupPath = `${path}.bak-${stamp}`;
    writeFileSync(result.backupPath, existingText);
    log(`  Backup written before modifying: ${result.backupPath}`);
  } else {
    log("  Created new file (nothing existed to back up).");
  }
  writeFileSync(path, merged.text);
  mkdirSync(appConfigDir(env, home), { recursive: true });
  writeFileSync(extendStatePath(env, home), JSON.stringify({
    settingsPath: path, url, previousValue: merged.previousValue,
    backupPath: result.backupPath, installedAt: now().toISOString(),
  }, null, 2) + "\n", { mode: 0o600 });
  log(`✓ Antigravity extend: jetski.cloudCodeUrl set to ${url} in ${path}`);
  log("  Native Antigravity models and the default model are untouched.");
  return result;
}

/** Undo extend mode only: restore/remove our jetski.cloudCodeUrl. */
export function removeAntigravityExtend({ platform = process.platform, env = process.env, home = homedir(), port, dryRun = false, log = (l) => console.log(l), now = () => new Date(), settingsPath = null } = {}) {
  const state = readExtendState(env, home);
  const path = settingsPath || state?.settingsPath || antigravitySettingsPath(platform, env, home);
  const url = state?.url || extendBaseUrl(extendPort(env, port ?? undefined));
  const result = { path, url, changed: false, action: null, backupPath: null, dryRun };
  if (!existsSync(path)) return result;
  const existingText = readFileSync(path, "utf8");
  const removed = removeExtendSetting(existingText, {
    url, previousValue: state?.previousValue ?? null,
  });
  if (!removed.changed) return result;
  result.changed = true;
  result.action = removed.action;
  if (dryRun) {
    log(`[dry-run] Would ${removed.action === "restored-previous" ? "restore the previous jetski.cloudCodeUrl" : "remove jetski.cloudCodeUrl"} in ${path}.`);
    return result;
  }
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  result.backupPath = `${path}.bak-${stamp}`;
  writeFileSync(result.backupPath, existingText);
  writeFileSync(path, removed.text);
  try { writeFileSync(extendStatePath(env, home), "{}\n"); } catch { /* state is best-effort */ }
  log(`✓ Antigravity extend removed (${path}): ` +
    (removed.action === "restored-previous"
      ? "previous jetski.cloudCodeUrl restored."
      : "jetski.cloudCodeUrl removed; Antigravity talks to Google directly again."));
  log(`  Backup of the previous file kept: ${result.backupPath}`);
  return result;
}

/** restore-antigravity command: undo this plugin's Antigravity writes (gateway + extend). */
export function restoreAntigravity(options = {}) {
  const log = options.log ?? ((l) => console.log(l));
  const result = cleanupAntigravity({ ...options, log });
  const extend = removeAntigravityExtend({ ...options, port: options.extendPort ?? undefined, log });
  result.extend = extend;
  if (!result.changed && !extend.changed) {
    log(`Nothing to restore: no gateway/model entries or extend setting from this plugin found (${result.path}, ${extend.path}).`);
  } else if (!result.dryRun) {
    log("Fully restart Antigravity; your Google models should be back.");
  }
  return result;
}
