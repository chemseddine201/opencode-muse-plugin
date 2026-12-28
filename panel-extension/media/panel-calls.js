// Muse Panel tool_calls renderer: a final response that is a
// raw {"type":"tool_calls","calls":[...]} envelope renders as
// readable call entries, never raw JSON. Loaded after
// panel-markdown.js, before panel-render.js; exposes
// window.MusePanelCalls. All code ours.
(function () {
  "use strict";

  const md = () => window.MusePanelMarkdown;
  const esc = (s) => md() ? md().esc(s) : String(s ?? "");
  const bodyHtml = (text) => md() ? md().mdHtml(text) : esc(text);
  const inlineHtml = (text) => md()?.inlineHtml
    ? md().inlineHtml(text) : esc(text);

  // A tool_calls envelope (the final response is often raw JSON:
  // {"type":"tool_calls","calls":[{name, input}, ...]}) renders as
  // readable call entries, never raw JSON: each call by name, its
  // input fields labeled, prompts as Markdown, steps as a
  // checklist, file paths as open-file links. "" when not one.
  function fieldHtml(value, depth) {
    if (value == null) return "";
    if (typeof value === "string") {
      return `<div class="call-text md">${bodyHtml(value)}</div>`;
    }
    if (typeof value !== "object") return esc(String(value));
    if (Array.isArray(value)) {
      if (!value.length) return "";
      const items = value.map((v) => {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const label = v.step ?? v.title ?? v.name ?? v.text ?? "";
          const status = String(v.status ?? "").toLowerCase();
          const mark = /done|complete|success/.test(status) ? "\u2713"
            : /error|fail/.test(status) ? "\u2715"
            : /progress|running|active/.test(status) ? "\u25D0" : "\u25CB";
          const rest = Object.entries(v).filter(([k]) =>
            !["step", "title", "name", "text", "status"].includes(k));
          return `<li><span class="md-task">${mark}</span> `
            + (label ? inlineHtml(String(label)) : "")
            + (rest.length && depth < 3
              ? fieldsHtml(Object.fromEntries(rest), depth + 1) : "")
            + `</li>`;
        }
        return `<li>${fieldHtml(v, depth + 1)}</li>`;
      });
      return `<ul class="call-list">${items.join("")}</ul>`;
    }
    return depth < 3 ? fieldsHtml(value, depth + 1)
      : `<div class="call-text md">${bodyHtml(JSON.stringify(value))}</div>`;
  }
  function fieldsHtml(obj, depth) {
    const rows = Object.entries(obj ?? {})
      .filter(([, v]) => v != null && v !== "")
      .map(([k, v]) => `<div class="call-field">`
        + `<span class="spec-label">${esc(k)}</span>`
        + `<div class="call-value">${fieldHtml(v, depth)}</div></div>`);
    return rows.join("");
  }
  function toolCallsHtml(text) {
    const t = String(text ?? "").trim()
      .replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    if (!t.startsWith("{") && !t.startsWith("[")) return "";
    let parsed;
    try { parsed = JSON.parse(t); } catch { return ""; }
    // {"type":"text","text":"## Report\n\n..."} is an answer, not
    // data: render its text as Markdown, never the raw envelope.
    if (parsed && !Array.isArray(parsed)
        && typeof parsed.text === "string"
        && (parsed.type === "text" || !parsed.type)) {
      return `<div class="call-text md">${bodyHtml(parsed.text)}</div>`;
    }
    const calls = Array.isArray(parsed) ? parsed
      : Array.isArray(parsed?.calls) ? parsed.calls
      : Array.isArray(parsed?.tool_calls) ? parsed.tool_calls
      : parsed?.name && (parsed.input ?? parsed.arguments) ? [parsed]
      : null;
    if (!calls?.length || !calls.every((c) => c && typeof c === "object"
        && (c.name || c.tool || c.function?.name))) return "";
    const entries = calls.map((call) => {
      const name = call.name ?? call.tool ?? call.function?.name ?? "tool";
      let input = call.input ?? call.arguments ?? call.function?.arguments
        ?? call.parameters ?? {};
      if (typeof input === "string") {
        try { input = JSON.parse(input); } catch { /* keep text */ }
      }
      const body = typeof input === "string"
        ? `<div class="call-text md">${bodyHtml(input)}</div>`
        : fieldsHtml(input, 0);
      return `<div class="call-entry"><div class="call-head">`
        + `<span class="type-icon">\u{1F527}</span>`
        + `<code class="call-name">${esc(name)}</code></div>`
        + body + `</div>`;
    });
    return `<div class="call-entries">${entries.join("")}</div>`;
  }

  window.MusePanelCalls = { toolCallsHtml };
})();
