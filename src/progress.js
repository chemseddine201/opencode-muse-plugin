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

function clean(text) {
  return String(text ?? "")
    .replace(/[\u2068\u2069]/g, "")
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, "")
    .trim()
    .slice(0, MAX_TEXT);
}

function field(value) {
  return typeof value === "string" && value.trim() ? clean(value) : "";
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
      case "file": parts.push("file"); break;
      case "image": parts.push("image"); break;
      default: break; // html / voice_options / unknown: L2 text only
    }
    const detail = parts.filter((x) => x && !base.includes(x)).join(" — ");
    if (!detail) return "";
    return clean(base ? `${base} — ${detail}` : detail);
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
        text = clean(p.display_text ?? p.content ?? ev.display_text);
      } else if (ev.event_name === "delta.presentation") {
        kind = "presentation";
        text = presentationDetail(p); // L1 rich detail when verified
        if (text) layer = 1;
        else text = clean(p.display_text ?? p.content ?? p.fallback_text ?? ev.display_text); // L2
      }
      // Plain assistant messages are the (partial or final) reply itself;
      // streaming them as progress would duplicate the answer.
      if (!kind || !text) continue;
      const details = harvestDetails(p)
        .filter((d) => !text.includes(d.replace(/^Analyzed |^tool: |^command: |^query: /, "").replace(/`/g, "")));
      if (details.length) text = clean(`${text} — ${details.join(" · ")}`);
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

function harvestDetails(p) {
  const parts = [];
  const sources = [p, p?.data, p?.metadata, p?.tool_call, p?.toolCall]
    .filter((x) => x && typeof x === "object");
  const pick = (keys) => {
    for (const src of sources) {
      for (const k of keys) {
        if (typeof src[k] === "string" && src[k].trim()) return clean(src[k]);
      }
    }
    return "";
  };
  const tool = pick(["tool", "tool_name", "name"]);
  const path = pick(["path", "file", "file_path", "filename"]);
  const command = pick(["command", "cmd"]);
  const query = pick(["query", "search_query"]);
  const url = pick(["url", "link"]);
  if (tool) parts.push(`tool: ${tool}`);
  if (path) parts.push(`Analyzed \`${path}\``);
  if (command) parts.push(`command: \`${command}\``);
  if (query) parts.push(`query: ${query}`);
  if (url && /^https?:\/\//.test(url)) parts.push(`[${url}](${url})`);
  return parts;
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
