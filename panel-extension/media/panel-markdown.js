// Muse Panel markdown renderer: real Markdown for responses
// (headings, lists, code, tables, links, quotes) instead of raw
// text. Safe by construction: the source is HTML-escaped first
// and only our own tags are emitted; link targets are limited
// to http/https, and local file references (relative paths,
// file:// URLs, optional :line) rendered as buttons the host
// resolves to a real file before opening, so a response can
// never inject markup or a javascript: URL.
// Loaded before panel-render.js; exposes window.MusePanelMarkdown.
(function () {
  "use strict";

  function esc(s) {
    return String(s ?? "").replace(/[&<>\"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
      "'": "&#39;" }[c]));
  }


  // A conservative local-file reference: path-like, no spaces,
  // optional :line[:column] or #Lline suffix. Returns the button
  // attributes or null. The host re-validates and only opens a
  // file that really exists.
  function fileRef(raw) {
    let ref = String(raw ?? "").trim();
    if (!ref || /[\s"'<>]/.test(ref)) return null;
    let line = null;
    const hash = ref.match(/#L(\d+)(?:-L?\d+)?$/i);
    if (hash) { line = hash[1]; ref = ref.slice(0, hash.index); }
    const suffix = ref.match(/^(.*?):(\d+)(?::(\d+))?$/);
    if (suffix && !/^[a-zA-Z]:$/.test(suffix[1])
        && !/^file:$/i.test(suffix[1])) {
      ref = suffix[1]; line ??= suffix[2];
    }
    const isFileUrl = /^file:\/\//i.test(ref);
    const isWin = /^[a-zA-Z]:[\\/]/.test(ref);
    const isAbs = ref.startsWith("/") && !ref.startsWith("//");
    const isRel = /^(\.\.?[\\/]|[\w.@-]+[\\/])/.test(ref)
      || /^[\w.@-]+\.[a-zA-Z][\w]{0,9}$/.test(ref);
    if (!isFileUrl && !isWin && !isAbs && !isRel) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) && !isFileUrl && !isWin) {
      return null;
    }
    return { path: ref, line };
  }
  const fileButton = (ref, labelHtml) =>
    `<button class="md-link md-file" data-md-file="${esc(ref.path)}"`
    + (ref.line ? ` data-md-line="${esc(ref.line)}"` : "")
    + ` title="Open file">${labelHtml}</button>`;

  // Inline markup on already-escaped text. Code spans, links and
  // URLs are lifted out first (placeholders) so their contents
  // stay literal and the plain-path scan below never sees inside
  // a tag or attribute.
  function inline(text) {
    const codes = [];
    const hold = (html) => {
      codes.push(html);
      return "\u0000" + (codes.length - 1) + "\u0000";
    };
    let s = esc(text).replace(/``([^`]+)``|`([^`\n]+)`/g,
      (_, a, b) => {
        const text = a ?? b;
        const ref = fileRef(text.replace(/&amp;/g, "&"));
        codes.push(ref ? fileButton(ref, `<code>${text}</code>`)
          : `<code>${text}</code>`);
        return `\u0000${codes.length - 1}\u0000`;
      });
    // Images and links: http/https opened by the host; local
    // file references open the file in the editor.
    s = s.replace(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g,
      (whole, label, url) => {
        const clean = url.replace(/&amp;/g, "&");
        if (/^https?:\/\//i.test(clean) && !/["'<>]/.test(clean)) {
          return hold(`<button class="md-link" data-md-url="${esc(clean)}">`
            + `${label || esc(clean)}</button>`);
        }
        const ref = whole.startsWith("!") ? null : fileRef(clean);
        return ref ? hold(fileButton(ref, label || esc(clean))) : label;
      });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      (_, pre, url) => pre + hold(`<button class="md-link" `
        + `data-md-url="${url}">${url}</button>`));
    // Plain-text file paths (prompt, response, details): rendered
    // as links the host opens in the editor, like an href the IDE
    // understands. Conservative: a drive/relative path, or a path
    // or bare name ending in a known file extension, optional
    // :line[:column] or #Lline. The host still only opens a file
    // that really exists, so a mention that is not a file is inert.
    const EXT = "js|mjs|cjs|ts|tsx|jsx|json|jsonc|md|css|scss|html|htm"
      + "|py|java|c|h|cpp|hpp|cs|go|rs|php|rb|sh|ps1|bat|cmd|yml|yaml"
      + "|toml|xml|txt|svg|png|jpg|jpeg|gif|webp|pdf|lock|sql|vue|svelte";
    const PATH_RE = new RegExp(
      "(^|[\\s(\\[|]|&quot;|&#39;)(@?)("
      + "[a-zA-Z]:[\\\\/][\\w.@\\-\\\\/]+"
      + "|\\.{1,2}[\\\\/][\\w.@\\-\\\\/]+"
      + "|[\\w.@-]+(?:[\\\\/][\\w.@-]+)+?\\.(?:" + EXT + ")"
      + "|[\\w.@-]+\\.(?:" + EXT + ")"
      + ")(?::\\d+(?::\\d+)?|#L\\d+(?:-L?\\d+)?)?"
      + "(?=$|[\\s)\\]\"',;:!?]|\\.(?=\\s|$)|&quot;|&#39;)", "g");
    s = s.replace(PATH_RE, (whole, pre, at, path) => {
      let shown = whole.slice(pre.length + at.length);
      let trail = "";
      while (/[.,;:!?]$/.test(shown) && !/\.\w+$/.test(shown.slice(0, -1))) {
        trail = shown.slice(-1) + trail;
        shown = shown.slice(0, -1);
      }
      const ref = fileRef(shown.replace(/&amp;/g, "&"));
      if (!ref) return whole;
      return pre + at + hold(fileButton(ref, shown)) + trail;
    });
    s = s.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g,
      (_, a, b) => `<strong>${a ?? b}</strong>`);
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, "$1<em>$2</em>");
    return s.replace(/\u0000(\d+)\u0000/g,
      (_, i) => codes[Number(i)] ?? "");
  }

  const isTableSep = (line) =>
    /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-")
    && line.includes("|");
  const splitRow = (line) => line.trim()
    .replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

  function tableHtml(lines, start) {
    const head = splitRow(lines[start]);
    const aligns = splitRow(lines[start + 1]).map((c) =>
      c.startsWith(":") && c.endsWith(":") ? "center"
        : c.endsWith(":") ? "right" : "left");
    let i = start + 2;
    const body = [];
    while (i < lines.length && lines[i].includes("|")
        && lines[i].trim()) {
      body.push(splitRow(lines[i]));
      i++;
    }
    const cell = (tag, text, idx) =>
      `<${tag} style="text-align:${aligns[idx] ?? "left"}">`
      + `${inline(text ?? "")}</${tag}>`;
    return { next: i, html: `<div class="md-table-wrap"><table>`
      + `<thead><tr>${head.map((c, j) => cell("th", c, j)).join("")}`
      + `</tr></thead><tbody>`
      + body.map((row) => `<tr>${head.map((_, j) =>
          cell("td", row[j], j)).join("")}</tr>`).join("")
      + `</tbody></table></div>` };
  }

  const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

  function listHtml(lines, start, baseIndent) {
    const first = lines[start].match(LIST_RE);
    const ordered = /\d/.test(first[2]);
    const items = [];
    let i = start;
    while (i < lines.length) {
      const m = lines[i].match(LIST_RE);
      if (!m || m[1].length < baseIndent) break;
      if (m[1].length > baseIndent) {
        // Nested list belongs to the previous item.
        const nested = listHtml(lines, i, m[1].length);
        if (items.length) items[items.length - 1] += nested.html;
        i = nested.next;
        continue;
      }
      if (/\d/.test(m[2]) !== ordered) break;
      let text = m[3];
      let task = "";
      const taskMatch = text.match(/^\[( |x|X)\]\s+(.*)$/);
      if (taskMatch) {
        task = `<span class="md-task">${taskMatch[1] === " "
          ? "\u2610" : "\u2611"}</span> `;
        text = taskMatch[2];
      }
      items.push(`<li>${task}${inline(text)}`);
      i++;
      // Continuation lines indented under this item.
      while (i < lines.length && lines[i].trim()
          && /^\s{2,}/.test(lines[i]) && !LIST_RE.test(lines[i])) {
        items[items.length - 1] += `<br>${inline(lines[i].trim())}`;
        i++;
      }
    }
    const tag = ordered ? "ol" : "ul";
    return { next: i, html: `<${tag}>`
      + items.map((item) => `${item}</li>`).join("") + `</${tag}>` };
  }

  /** Markdown -> safe HTML. Unknown syntax stays readable text. */
  function mdHtml(source) {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n")
      .split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      const fence = line.match(/^\s*```([\w+-]*)\s*$/);
      if (fence) {
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          buf.push(lines[i]);
          i++;
        }
        i++; // closing fence (or EOF)
        out.push(`<pre class="md-code"><code>${esc(buf.join("\n"))}`
          + `</code></pre>`);
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = Math.min(6, heading[1].length + 2);
        out.push(`<h${level} class="md-h">`
          + `${inline(heading[2])}</h${level}>`);
        i++;
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        out.push('<hr class="md-hr">');
        i++;
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length
          && isTableSep(lines[i + 1])) {
        const table = tableHtml(lines, i);
        out.push(table.html);
        i = table.next;
        continue;
      }
      if (/^\s*>/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        out.push(`<blockquote class="md-quote">`
          + `${mdHtml(buf.join("\n"))}</blockquote>`);
        continue;
      }
      const list = line.match(LIST_RE);
      if (list) {
        const parsed = listHtml(lines, i, list[1].length);
        out.push(parsed.html);
        i = parsed.next;
        continue;
      }
      const buf = [line.trim()];
      i++;
      while (i < lines.length && lines[i].trim()
          && !/^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])
          && !(lines[i].includes("|") && i + 1 < lines.length
            && isTableSep(lines[i + 1]))) {
        buf.push(lines[i].trim());
        i++;
      }
      out.push(`<p>${buf.map(inline).join("<br>")}</p>`);
    }
    return out.join("");
  }

  window.MusePanelMarkdown = { mdHtml, esc, fileRef, inlineHtml: inline };
})();
