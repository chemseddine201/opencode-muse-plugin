// Real progress events from the Muse side chat, via history polling.
//
// Verified event source (nikships/muse-cli source, docs/PROTOCOL.md):
// - `muse-cli watch` (chat.subscribe) only covers main-chat traffic;
//   threaded replies never arrive as live events, so it cannot show
//   progress for the plugin's dedicated side chat.
// - `muse-cli history --thread <id> --raw` returns chat_events with
//   event_name, seq, payload.display_text/content, payload.metadata
//   (message_kind "commentary" = what the agent says before/during work)
//   and delta.presentation events. Presentations carry payload.kind and
//   payload.data (browser_task: display_state/current_site; file;
//   external_link: url; internal_link_action_card: title/subtitle;
//   space_build_completed: display_name/summary; image; html;
//   voice_options) and payload.id, re-sent with a new seq on update.
//   `send` itself polls this same history.
//
// Layered fallback (owner pattern: standard structure, never break):
//   L1 rich detail  — structured presentation fields above, formatted
//                     into a detailed line when present and well-formed.
//   L2 standard     — our own history-based progress: commentary and
//                     presentation display_text lines, elapsed-labelled
//                     by callers. This is the fallback if Antigravity /
//                     the gateway changes structure and rich fields
//                     disappear or stop rendering.
//   L3 heartbeat    — caller-side "still working" ticks (proxy /
//                     language-model / extend) when no event exists.
// Every layer is best-effort: a malformed event or a failed poll is
// skipped silently and can never break reply delivery. Nothing is
// invented: no event, no line. Subagent internals that never reach
// the chat stay invisible; subagents.list/status shape is unverified
// (see doctor --subagents-shape) and is not guessed here.

const MAX_TEXT = 500;
const MAX_PART = 180;

/**
 * Progress lines must never carry a secret, even if an event's
 * detail fields happen to contain one (command lines especially).
 */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\[credential:[^\]]+\]/gi, "[redacted]")
    .replace(/\b(authorization\s*:\s*bearer|bearer)\s+[^\s"']+/gi, "$1 [redacted]")
    .replace(/\b(x-token|api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd)\b(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|[^\s"']+)/gi,
      "$1$2[redacted]")
    .replace(/([?&](?:token|api[_-]?key|secret|password)=)[^&\s]+/gi, "$1[redacted]");
}

function clean(text) {
  const out = redactSecrets(String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .replace(/\s+/g, " ")
    .trim());
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT - 1)}…` : out;
}

function field(value) {
  return typeof value === "string" && value.trim() ? clean(value) : "";
}

// Detail fields an event may carry, in display order. Only values
// actually present in the event are shown — nothing is invented.
// Owner rule (2026-12-28): "Checking workspace files" alone is not
// enough; the line must carry the full detail the event holds
// (tool, task title, file path, command, query, URL).
const DETAIL_FIELDS = [
  ["tool", ["tool_name", "toolName", "tool"]],
  ["task", ["task_title", "taskTitle", "title", "task"]],
  ["command", ["command_title", "commandTitle", "command", "cmd"]],
  ["path", ["file_path", "filePath", "filepath", "path",
    "filename", "file_name", "fileName", "file"]],
  ["query", ["search_query", "searchQuery", "query"]],
  ["url", ["url", "current_site", "currentSite", "site"]],
  ["detail", ["subtitle", "summary", "description", "detail", "details"]],
];

function partValue(value) {
  if (Array.isArray(value)) {
    const items = value.filter((v) => typeof v === "string" && v.trim())
      .map((v) => clean(v));
    if (!items.length) return "";
    const shown = items.slice(0, 3).join(", ");
    return items.length > 3 ? `${shown} +${items.length - 3} more` : shown;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return field(value);
}

/**
 * Labeled detail parts ("tool: exec", "path: ~/x.js") harvested
 * from the given event objects (payload, data, metadata, …).
 * First non-empty value per label wins; duplicates dropped.
 */
export function harvestDetails(...objects) {
  const parts = [];
  const seenValues = new Set();
  for (const [label, keys] of DETAIL_FIELDS) {
    let value = "";
    for (const obj of objects) {
      if (!obj || typeof obj !== "object") continue;
      for (const key of keys) {
        value = partValue(obj[key]);
        if (value) break;
      }
      // Plural file lists, e.g. files: ["a.js", "b.js"].
      if (!value && label === "path") {
        value = partValue(obj.files ?? obj.paths);
      }
      if (value) break;
    }
    if (!value || seenValues.has(value.toLowerCase())) continue;
    seenValues.add(value.toLowerCase());
    const capped = value.length > MAX_PART
      ? `${value.slice(0, MAX_PART - 1)}…` : value;
    parts.push({ label, value: capped });
  }
  return parts;
}

/**
 * Base progress text enriched with every detail the event carries:
 * "Checking workspace files — tool: read · path: ~/workspace/pc.py".
 * Parts already contained in the base are not repeated. With no
 * base, the details alone form the line. Never throws.
 */
export function enrichProgressText(base, ...objects) {
  try {
    const head = clean(base);
    const parts = harvestDetails(...objects)
      .filter((p) => !head.toLowerCase().includes(p.value.toLowerCase()))
      .map((p) => `${p.label}: ${p.value}`);
    if (!parts.length) return head;
    return clean(head ? `${head} — ${parts.join(" · ")}` : parts.join(" · "));
  } catch {
    return clean(base);
  }
}

/**
 * L1: detailed line from a presentation's structured fields.
 * Returns "" when nothing verified/well-formed is present (caller
 * then falls back to L2 display_text). Never throws.
 */
export function presentationDetail(payload) {
  try {
    const p = payload && typeof payload === "object" ? payload : {};
    const d = p.data && typeof p.data === "object" ? p.data : {};
    const base = clean(p.display_text ?? p.content);
    const parts = [];
    switch (p.kind) {
      case "browser_task": {
        const state = field(d.display_state);
        const site = field(d.current_site);
        if (state) parts.push(state);
        if (site) parts.push(site);
        break;
      }
      case "external_link": {
        const url = field(d.url);
        if (url) parts.push(url);
        break;
      }
      case "internal_link_action_card": {
        const title = field(d.title);
        const subtitle = field(d.subtitle);
        if (title) parts.push(title);
        if (subtitle) parts.push(subtitle);
        break;
      }
      case "space_build_completed": {
        const name = field(d.display_name);
        const summary = field(d.summary);
        if (name) parts.push(name);
        if (summary) parts.push(summary);
        break;
      }
      case "file":
      case "image": {
        // The filename/path is the detail; bare "file" only when
        // the event carries nothing more specific.
        const name = field(d.filename ?? d.file_name ?? d.name
          ?? d.path ?? d.file_path);
        parts.push(name || p.kind);
        break;
      }
      default: break; // html / voice_options / unknown: L2 text only
    }
    const detail = parts.filter((x) => x && !base.includes(x)).join(" — ");
    const head = detail ? (base ? `${base} — ${detail}` : detail) : base;
    // Full detail: append every other field the event carries
    // (tool, task title, path, command, query, URL), labeled.
    const enriched = enrichProgressText(head, d, p, p.metadata);
    // No verified detail at all: caller falls back to L2 text.
    return enriched && enriched !== base ? enriched : (detail ? clean(head) : "");
  } catch {
    return "";
  }
}

/**
 * Extract progress lines from raw history JSON.
 * baselineSeq: only events after it count. seen: Set already emitted
 * (mutated; seq numbers plus "id:text" keys for presentation updates
 * re-sent with a new seq but identical content). Returns
 * [{ seq, kind, text, layer }] in seq order. Never throws.
 */
export function extractProgressEvents(raw, baselineSeq = 0, seen = new Set()) {
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  const out = [];
  for (const ev of [...events].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))) {
    try {
      const seq = ev?.seq ?? 0;
      if (!seq || seq <= baselineSeq || seen.has(seq)) continue;
      const p = ev.payload && typeof ev.payload === "object" ? ev.payload : {};
      let kind = null;
      let text = "";
      let layer = 2;
      if (ev.event_name === "message.assistant"
          && p.metadata?.message_kind === "commentary") {
        kind = "commentary";
        text = enrichProgressText(
          p.display_text ?? p.content ?? ev.display_text,
          p.data, p.metadata, p);
      } else if (ev.event_name === "delta.presentation") {
        kind = "presentation";
        text = presentationDetail(p); // L1 rich detail when verified
        if (text) layer = 1;
        else text = clean(p.display_text ?? p.content ?? p.fallback_text ?? ev.display_text); // L2
      }
      // Plain assistant messages are the (partial or final) reply itself;
      // streaming them as progress would duplicate the answer.
      if (!kind || !text) continue;
      // Presentation updates re-send same payload.id with a new seq;
      // identical rendered text is not new progress.
      const dedupeKey = p.id ? `${p.id}:${text}` : null;
      if (dedupeKey && seen.has(dedupeKey)) { seen.add(seq); continue; }
      seen.add(seq);
      if (dedupeKey) seen.add(dedupeKey);
      out.push({ seq, kind, text, layer });
    } catch { /* one malformed event never breaks the turn */ }
  }
  return out;
}

/** Newest seq in raw history JSON (0 when empty/unusable). */
export function historyBaseline(raw) {
  const events = Array.isArray(raw?.chat_events) ? raw.chat_events : [];
  return events.reduce((max, e) => Math.max(max, e?.seq ?? 0), 0);
}

/** "19s" / "2m 05s" elapsed label, like native editor progress. */
export function elapsedLabel(startedAt, now = Date.now()) {
  const s = Math.max(0, Math.round((now - startedAt) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
