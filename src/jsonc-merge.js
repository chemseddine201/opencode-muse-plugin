// JSONC config merging for the installer: insert the plugin entry into
// OpenCode's opencode.jsonc without reformatting or dropping existing
// content/comments.

// --- JSONC helpers -------------------------------------------------------
// Minimal scanner that understands strings and // /* */ comments, enough to
// find the top-level "plugins" array and insert an entry without reformatting
// or dropping the rest of the file.

function skipString(text, i) {
  // i points at the opening quote; returns index just past the closing quote.
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === '"') return j + 1;
  }
  return text.length;
}

function skipComment(text, i) {
  if (text.startsWith("//", i)) {
    const end = text.indexOf("\n", i);
    return end === -1 ? text.length : end;
  }
  if (text.startsWith("/*", i)) {
    const end = text.indexOf("*/", i + 2);
    return end === -1 ? text.length : end + 2;
  }
  return i;
}

function isTrivia(text, i) {
  return /\s/.test(text[i]) || text.startsWith("//", i) || text.startsWith("/*", i);
}

function skipTrivia(text, i) {
  while (i < text.length && isTrivia(text, i)) {
    i = text[i] === "/" ? skipComment(text, i) : i + 1;
  }
  return i;
}

/** Find matching close bracket for the [ or { at index i. Returns -1 if none. */
function matchBracket(text, i) {
  const open = text[i];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '"') { j = skipString(text, j) - 1; continue; }
    if (c === "/") { const k = skipComment(text, j); if (k > j) { j = k - 1; continue; } }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return j; }
  }
  return -1;
}


/** Index of last non-trivia (non-whitespace, non-comment) char in (from, to). */
function lastMeaningful(text, from, to) {
  let last = from;
  let i = from + 1;
  while (i < to) {
    const c = text[i];
    if (c === '"') { last = skipString(text, i) - 1; i = last + 1; continue; }
    if (c === "/") { const k = skipComment(text, i); if (k > i) { i = k; continue; } }
    if (!/\s/.test(c)) last = i;
    i++;
  }
  return last;
}

/**
 * Merge a plugin entry into JSONC config text.
 * Returns { text, changed }. Preserves existing content/comments; only
 * inserts the entry (and a comma / "plugins" key when needed).
 */
export function mergePluginEntry(text, entry) {
  const entryJson = JSON.stringify(entry);
  const src = typeof text === "string" ? text : "";
  if (!src.trim()) {
    return {
      text: `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [${entryJson}]\n}\n`,
      changed: true,
    };
  }
  if (src.includes(entryJson)) return { text: src, changed: false };

  // Locate top-level "plugins" key: scan strings at brace depth 1.
  let depth = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "/") { const k = skipComment(src, i); if (k > i) { i = k - 1; continue; } }
    if (c === "{") { depth++; continue; }
    if (c === "}") { depth--; continue; }
    if (c === '"') {
      const end = skipString(src, i);
      const isPluginsKey = depth === 1 && src.slice(i, end) === '"plugins"';
      i = end - 1;
      if (!isPluginsKey) continue;
      let j = skipTrivia(src, end);
      if (src[j] !== ":") continue;
      j = skipTrivia(src, j + 1);
      if (src[j] !== "[") {
        throw new Error('Existing "plugins" value is not an array; edit the config manually.');
      }
      const close = matchBracket(src, j);
      if (close === -1) throw new Error('Could not parse the "plugins" array; edit the config manually.');
      // Decide whether a comma is needed before the new entry: look at the
      // last meaningful character inside the array (skipping comments, so a
      // comma never lands inside a // comment).
      const k = lastMeaningful(src, j, close);
      const needsComma = k > j && src[k] !== "," && src[k] !== "[";
      const insertion = `${needsComma ? ", " : src[k] === "," ? " " : ""}${entryJson}`;
      const at = k + 1;
      return { text: src.slice(0, at) + insertion + src.slice(at), changed: true };
    }
  }

  // No "plugins" key: insert one before the root object's closing brace.
  const rootOpen = src.indexOf("{");
  const rootClose = rootOpen === -1 ? -1 : matchBracket(src, rootOpen);
  if (rootClose === -1) {
    throw new Error("Config does not look like a JSONC object; edit it manually.");
  }
  const k = lastMeaningful(src, rootOpen, rootClose);
  const needsComma = k > rootOpen && src[k] !== "," && src[k] !== "{";
  const insertion = `${needsComma ? "," : ""}\n  "plugins": [${entryJson}]\n`;
  return { text: src.slice(0, k + 1) + insertion + src.slice(k + 1), changed: true };
}
