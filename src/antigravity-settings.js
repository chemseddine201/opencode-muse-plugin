// Antigravity settings.json handling for extend mode: locate the IDE
// user settings and surgically set/remove jetski.cloudCodeUrl while
// preserving everything else (including comments). Split out of
// antigravity-extend.js to keep every src file under 500 lines.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_EXTEND_PORT = 8788;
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

