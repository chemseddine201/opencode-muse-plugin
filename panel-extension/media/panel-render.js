// Muse Panel webview helpers (0.7.0): pure HTML builders and
// signatures for one row or stage. No state, no DOM queries, so
// panel.js stays the only place that touches the document. Loaded
// before panel.js; exposes window.MusePanelRender. All code ours.
(function () {
  "use strict";

  const ICONS = { view_file: "\u{1F4C4}", edit_file: "\u270F\uFE0F",
    run_command: "\u25B6", search_web: "\u{1F50D}",
    browser: "\u{1F310}", subagent: "\u{1F916}", planner: "\u{1F4AC}",
    error: "\u26A0", generic: "\u2022" };
  const STATUS_ICON = { pending: "\u25CB", running: "\u25D0",
    done: "\u2713", error: "\u2715", canceled: "\u2298" };
  const STATUS_WORD = { pending: "waiting", running: "in progress",
    done: "done", error: "failed", canceled: "canceled" };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
      "'": "&#39;" }[c]));
  }

  function duration(item, now) {
    if (!item?.startedAt) return "";
    const end = item.endedAt ?? now;
    const s = Math.max(0, Math.round((end - item.startedAt) / 1000));
    return s < 60 ? `${s}s`
      : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  }

  function fileLabel(f) {
    return f.path + (f.line ? ` #L${f.line}` : "");
  }

  // Every specific the action carried, labeled: tool, files,
  // command, query, URL, task. Files and URLs are clickable.
  function specsHtml(row) {
    const s = row.specs;
    if (!s) return "";
    const items = [];
    const add = (label, html) => items.push(
      `<span class="spec"><span class="spec-label">${label}</span> ${html}</span>`);
    if (s.tool) add("Tool", `<code>${esc(s.tool)}</code>`);
    if (s.files?.length) {
      add(s.files.length > 1 ? "Files" : "File", s.files.map((f, i) =>
        `<button class="target" data-open-file="${esc(row.id)}" data-index="${i}">${
          esc(fileLabel(f))}</button>`).join(", ")
        + (s.moreFiles ? ` <span class="muted">(+${s.moreFiles} more not listed by the agent)</span>` : ""));
    }
    if (s.command) add("Command", `<code>${esc(s.command)}</code>`);
    if (s.query) add("Query", esc(s.query));
    if (s.url) {
      add("URL", `<button class="target" data-open-url="${esc(row.id)}">${
        esc(s.url)}</button>`);
    }
    if (s.task && row.type !== "subagent") add("Task", esc(s.task));
    return `<span class="specs">${items.join("")}</span>`;
  }

  // Who did it: the main agent, or the named subagent and its task.
  function whoHtml(row) {
    if (row.type !== "subagent" || row.agent === "main") return "";
    return `<span class="who"><span class="who-name">${esc(row.agent)}</span>${
      row.task ? ` <span class="who-task">${esc(row.task)}</span>` : ""
    }${row.parentAgent ? ` <span class="muted">spawned by ${esc(row.parentAgent)}</span>` : ""}</span>`;
  }

  // Where the row's latest event came from, exactly as the source
  // gave it (0.7.0 full copy): source, event name, seq, time.
  function originHtml(row) {
    const o = row.origin;
    if (!o) return "";
    const parts = [o.src];
    if (o.event) parts.push(o.event);
    if (o.seq) parts.push(`seq ${o.seq}`);
    if (o.at) parts.push(new Date(o.at).toLocaleTimeString());
    return `<span class="origin muted">Source: ${esc(parts.join(" \u00b7 "))}</span>`;
  }

  // Honest empty state: Muse does not send a subagent's own tool
  // calls (queries, opened files, command logs) to the plugin.
  const NOT_FROM_SOURCE = '<span class="muted not-source">This agent\u2019s own queries, opened files and command logs are not available from the source.</span>';

  function rowLineHtml(row, now, expanded) {
    const target = row.target && !row.specs?.files && !row.specs?.url
      ? `<button class="target" data-open="${esc(row.id)}">${
          esc(row.target.kind === "file" ? fileLabel(row.target)
            : row.target.url)}</button>`
      : "";
    const showDetail = row.detail && row.detail !== row.title;
    const detail = showDetail
      ? `<button class="toggle" data-toggle-row="${esc(row.id)}">${
          expanded ? "\u25BE" : "\u25B8"} Full message</button>`
        + (expanded ? `<pre class="detail">${esc(row.detail)}</pre>${originHtml(row)}` : "")
      : (expanded ? originHtml(row) : "");
    const agentNote = expanded && row.type === "subagent" && row.agent !== "main"
      ? NOT_FROM_SOURCE : "";
    const isAgent = row.type === "subagent" && row.agent !== "main";
    const caret = isAgent
      ? `<button class="toggle" data-toggle-row="${esc(row.id)}">${
          expanded ? "\u25BE" : "\u25B8"}</button>` : "";
    const title = isAgent
      ? caret + whoHtml(row)
      : `<span class="row-title">${esc(row.title)}</span>`;
    return `
      <span class="status-icon spin-${row.status === "running"}" title="${
        esc(STATUS_WORD[row.status] ?? row.status)}">${
        STATUS_ICON[row.status] ?? "\u2022"}</span>
      <span class="type-icon">${ICONS[row.type] ?? "\u2022"}</span>
      <span class="row-main">${title}${target}${specsHtml(row)}
        ${row.type === "subagent" && row.agent !== "main"
          ? '<span class="now"></span>' : ""}${detail}${agentNote}</span>
      <span class="duration">${duration(row, now)}</span>`;
  }

  function rowSig(row, expanded) {
    return JSON.stringify([row.status, row.type, row.title, row.task,
      row.agent, row.parentAgent, row.target, row.specs, row.detail,
      row.startedAt, row.endedAt, row.origin, expanded]);
  }

  function stageSig(stage, collapsed) {
    return JSON.stringify([stage.status, stage.title,
      stage.detail, stage.startedAt, stage.endedAt, collapsed]);
  }

  /** "Now: <action>" line for an agent from its own rows. */
  function nowText(children) {
    if (!children.length) return "Now: starting\u2026";
    const live = [...children].reverse()
      .find((r) => r.status === "running");
    const steps = `${children.length} step${children.length === 1 ? "" : "s"}`;
    if (live) return `Now: ${live.title} \u00b7 ${steps}`;
    return `Last: ${children[children.length - 1].title} \u00b7 ${steps}`;
  }

  window.MusePanelRender = { ICONS, STATUS_ICON, STATUS_WORD, esc,
    duration, rowLineHtml, rowSig, stageSig, nowText };
})();
