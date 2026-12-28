// Muse Panel webview helpers: pure HTML builders and signatures
// for one timeline item. No state, no DOM queries, so panel.js
// stays the only place that touches the document. Loaded before
// panel.js; exposes window.MusePanelRender. All code ours.
//
// Timeline model (Antigravity-style, from the owner's screenshot):
// user bubble, "Worked for Xs" collapses holding the actions
// (Explored file / Ran command groups, Analyzed <file> #L rows),
// comments between segments, "Started <worker>" entries whose
// collapse holds the worker's message and steps, final report.
// Only details the source actually sent are rendered.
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
  // Group vocabulary for a work segment's summary line, derived
  // only from the row types actually inside it.
  const GROUP_LABEL = { view_file: "Explored file",
    edit_file: "Edited file", run_command: "Ran command",
    search_web: "Searched web", browser: "Browsed",
    subagent: "Started subagent", error: "Hit an error" };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
      "'": "&#39;" }[c]));
  }

  /** Clock time under an element (sidebar model): HH:MM:SS. */
  function clockText(item) {
    if (item?.startedAt == null) return "";
    return new Date(item.startedAt).toLocaleTimeString([], {
      hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function clockHtml(item) {
    const t = clockText(item);
    return t ? `<div class="clock muted">${esc(t)}</div>` : "";
  }

  function duration(item, now) {
    if (item?.startedAt == null) return "";
    const end = item.endedAt ?? now;
    const s = Math.max(0, Math.round((end - item.startedAt) / 1000));
    return s < 60 ? `${s}s`
      : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  }

  /** "Explored file, ran command" from the segment's real rows. */
  function groupSummary(rows) {
    const seen = [];
    for (const row of rows ?? []) {
      const label = GROUP_LABEL[row.type];
      if (label && !seen.includes(label)) seen.push(label);
    }
    return seen.map((label, i) => i === 0 ? label
      : label.charAt(0).toLowerCase() + label.slice(1)).join(", ");
  }

  /** Stage head: "Worked for 23s" (done) / "Working for 9s". */
  function stageHeadText(stage, now) {
    const verb = stage.status === "running" ? "Working" : "Worked";
    const d = duration(stage, now);
    return d ? `${verb} for ${d}` : verb;
  }

  function fileLabel(f) {
    return f.path + (f.line
      ? ` #L${f.line}${f.lineEnd ? `-${f.lineEnd}` : ""}` : "");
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
        `<button class="target" data-open-file-path="${esc(f.path)}"${
          f.line ? ` data-open-line="${esc(f.line)}"` : ""
          } title="Open file">${esc(fileLabel(f))}</button>`).join(", ")
        + (s.moreFiles ? ` <span class="muted">(+${esc(s.moreFiles)} more not listed by the agent)</span>` : ""));
    }
    if (s.command) add("Command", inlineHtml(s.command));
    if (s.query) add("Query", inlineHtml(s.query));
    if (s.url) {
      add("URL", `<button class="target" data-open-url="${esc(row.id)}">${
        esc(s.url)}</button>`);
    }
    if (s.task && row.type !== "subagent") add("Task", inlineHtml(s.task));
    return items.length ? `<span class="specs">${items.join("")}</span>` : "";
  }

  // Where the row's latest event came from, exactly as the source
  // gave it: source, event name, seq, time.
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

  const isAgentRow = (row) => row.type === "subagent" && row.agent
    && row.agent !== "main";
  const isComment = (row) => row.entry === "comment"
    || row.entry === "final";

  /** Head label of one row, Antigravity vocabulary. */
  function rowLabel(row) {
    if (isAgentRow(row)) return `Started ${row.agent}`;
    return row.title ?? "";
  }

  function rowHeadHtml(row, now, expanded) {
    const caret = `<span class="caret">${expanded ? "\u25BE" : "\u25B8"}</span>`;
    const task = isAgentRow(row) && row.task
      ? ` <span class="who-task muted">${esc(row.task)}</span>` : "";
    const spawned = isAgentRow(row) && row.parentAgent
      ? ` <span class="muted">spawned by ${esc(row.parentAgent)}</span>` : "";
    return `${caret}<span class="status-icon spin-${row.status === "running"}" title="${
      esc(STATUS_WORD[row.status] ?? row.status)}">${
      STATUS_ICON[row.status] ?? "\u2022"}</span>`
      + `<span class="type-icon">${ICONS[row.type] ?? "\u2022"}</span>`
      + `<span class="row-title">${esc(rowLabel(row))}${task}${spawned}</span>`
      + `<span class="duration">${duration(row, now)}</span>`;
  }

  /** Collapse body: specifics, full message, honest limits. */
  function rowBodyHtml(row) {
    const target = row.target && !row.specs?.files && !row.specs?.url
      ? `<button class="target" data-open="${esc(row.id)}">${
          esc(row.target.kind === "file" ? fileLabel(row.target)
            : row.target.url)}</button>`
      : "";
    const detail = row.detail && row.detail !== row.title
      ? `<div class="detail md">${toolCallsHtml(row.detail)
          || jsonHtml(row.detail) || bodyHtml(row.detail)}</div>` : "";
    const message = isAgentRow(row)
      ? `<p class="agent-message-head muted">Message from ${
          esc(row.agent)}</p>` : "";
    const note = isAgentRow(row) ? NOT_FROM_SOURCE : "";
    return `${target}${specsHtml(row)}${message}${detail}`
      + `${originHtml(row)}${note}`;
  }

  function rowLineHtml(row, now, expanded) {
    return rowHeadHtml(row, now, expanded)
      + (expanded ? rowBodyHtml(row) : "");
  }

  /** Response body as real Markdown (safe renderer), raw-text
   * fallback when the markdown script is absent. */
  function bodyHtml(text) {
    const md = window.MusePanelMarkdown;
    return md ? md.mdHtml(text) : esc(text);
  }

  const inlineHtml = (text) => window.MusePanelMarkdown?.inlineHtml
    ? window.MusePanelMarkdown.inlineHtml(text) : esc(text);
  // Editor agent tags (<USER_REQUEST> + ADDITIONAL_METADATA /
  // USER_SETTINGS_CHANGE blocks) never render: user text only.
  const AGENT_BLOCK = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE|SYSTEM_INFORMATION|WORKSPACE_INFORMATION|USER_INFORMATION|ENVIRONMENT_DETAILS|SYSTEM_REMINDER|additional_metadata|user_settings_change|system-reminder)[^>]*>[\s\S]*?<\/\1>/gi;
  function cleanPrompt(text) {
    let s = String(text ?? "");
    const reqs = [...s.matchAll(
      /<USER_REQUEST[^>]*>([\s\S]*?)<\/USER_REQUEST>/gi)];
    if (reqs.length) {
      s = reqs.map((m) => m[1].trim()).filter(Boolean).join("\n\n");
    } else {
      s = s.replace(AGENT_BLOCK, "")
        .replace(/<\/?USER_REQUEST[^>]*>/gi, "");
    }
    return s.trim();
  }

  /** Comment / final report entry: Markdown, always visible. */
  function commentHtml(row) {
    const label = row.entry === "final" && row.title
      && row.title !== "Final report"
      ? `<p class="entry-label muted">${esc(row.title)}</p>` : "";
    return `${label}<div class="comment-text md">${bodyHtml(row.detail ?? row.title ?? "")}</div>${clockHtml(row)}`;
  }

  function rowSig(row, expanded) {
    return JSON.stringify([row.status, row.type, row.title, row.task,
      row.agent, row.parentAgent, row.target, row.specs, row.detail,
      row.entry, row.startedAt, row.endedAt, row.origin, expanded]);
  }

  function stageSig(stage, collapsed, summary) {
    return JSON.stringify([stage.status, stage.title,
      stage.startedAt, stage.endedAt, collapsed, summary ?? ""]);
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

  // ---- Timeline model (owner's screenshots, 2026-12-28) ----
  // Header badge + task title, vertical timeline (Started,
  // Launched subagent..., Completed / Working...), then one
  // SUBAGENT NN section per worker with its real steps. Every
  // item is collapsible by itself: its details render directly
  // under it, inline, as Markdown (JSON arguments highlighted).
  // Only data the source actually sent.
  const badgeText = (turn) => turn?.status === "done" ? "Complete"
    : turn?.status === "error" ? "Failed"
    : turn?.status === "canceled" ? "Canceled" : "In Progress";

  const GENERIC = /^(working|muse is working|muse|done|not working|final report|sending your request to muse|muse received the request|muse is writing the reply|started \d+ subagents?|online|is working|is responding|is thinking)[.!]?$/i;
  function turnTitle(turn, rows, tabTitle) {
    if (tabTitle && !GENERIC.test(tabTitle.trim())) return tabTitle;
    for (const r of rows ?? []) {
      if (r.task && !GENERIC.test(String(r.task).trim())) {
        return String(r.task);
      }
    }
    const first = cleanPrompt(turn?.prompt).split("\n")
      .map((s) => s.trim()).find(Boolean);
    return first ? (first.length > 64 ? first.slice(0, 63) + "\u2026" : first)
      : "Muse";
  }

  const orderOf = (r) => r.order ?? r.startedAt ?? 0;
  const byOrder = (a, b) => orderOf(a) - orderOf(b);
  const launchedLabel = (row) => row.task
    ? `Launched subagent to ${row.task}` : `Launched ${row.agent}`;

  /** Sidebar items: main timeline, then one section per agent
   * nested under its parent agent. Count and depth are unlimited;
   * cycles in bad data are cut by the visited set. `expanded` is
   * a Set/array of open agent row ids; null/undefined opens the
   * first two agents (depth-first order) and collapses the rest,
   * so a long agent list never fills the screen. A collapsed
   * agent shows only its section header; clicking it (panel.js)
   * opens it, its inline detail and its steps under it. */
  const DEFAULT_OPEN_AGENTS = 2;
  function sidebarItems(turn, rows, expanded) {
    const all = [...(rows ?? [])].sort(byOrder);
    const agents = all.filter(isAgentRow);
    const byId = new Map(agents.map((r) => [r.id, r]));
    const parentOf = (a) => (a.parentId && a.parentId !== a.id
      && byId.has(a.parentId) ? byId.get(a.parentId) : null);
    const childAgents = new Map(); // parent agent id -> child agents
    const roots = [];
    for (const agent of agents) {
      const parent = parentOf(agent);
      if (parent) {
        if (!childAgents.has(parent.id)) childAgents.set(parent.id, []);
        childAgents.get(parent.id).push(agent);
      } else roots.push(agent);
    }
    // Depth-first numbering: a parent is numbered before its
    // children, siblings in creation order. Leftovers are cycle
    // members; they surface as roots instead of vanishing.
    const numbering = new Map();
    const counted = new Set();
    const countWalk = (agent) => {
      if (counted.has(agent.id)) return;
      counted.add(agent.id);
      numbering.set(agent.id, numbering.size + 1);
      for (const child of childAgents.get(agent.id) ?? []) {
        countWalk(child);
      }
    };
    for (const agent of roots) countWalk(agent);
    const reachable = new Set(counted);
    for (const agent of agents) countWalk(agent);
    const dfsOrder = [...numbering.keys()];
    const open = expanded == null
      ? new Set(dfsOrder.slice(0, DEFAULT_OPEN_AGENTS))
      : new Set(expanded);
    const final = all.find((r) => r.entry === "final");
    const items = [{ id: "__started", kind: "started",
      label: "Prompt sent", status: "done",
      startedAt: turn?.startedAt ?? null, depth: 0,
      detailTitle: "Prompt sent",
      detail: cleanPrompt(turn?.prompt) }];
    // Main timeline: main-agent steps, comments and root launches
    // in creation order. An agent's own steps and its nested
    // launches live inside its section, under the agent.
    for (const row of all) {
      if (row.entry === "final") continue;
      if (row.parentId && byId.has(row.parentId)) continue;
      if (isAgentRow(row)) {
        items.push({ id: `launch:${row.id}`, kind: "launched",
          label: launchedLabel(row), status: row.status, row, depth: 0,
          startedAt: row.startedAt });
      } else if (!row.parentId
          && !GENERIC.test(String(row.title ?? "").trim())) {
        items.push({ id: `row:${row.id}`, kind: "step",
          label: row.title ?? "", status: row.status, row, depth: 0,
          startedAt: row.startedAt });
      }
    }
    const running = !turn || turn.status === "running";
    if (running) {
      items.push({ id: "__working", kind: "working", label: "Working…",
        status: "running", startedAt: turn?.startedAt ?? null, depth: 0,
        detailTitle: "Working…",
        detail: [...all].reverse().find((r) => r.status === "running")
          ?.title ?? "" });
    } else {
      items.push({ id: "__completed", kind: "completed",
        label: turn.status === "done" ? "Completed \u00b7 Final response"
          : turn.status === "error" ? "Failed \u00b7 Final response"
          : "Canceled",
        status: turn.status === "done" ? "done" : turn.status, depth: 0,
        startedAt: turn.endedAt ?? final?.startedAt ?? null,
        row: final ?? null, detailTitle: "Final response",
        detail: final?.detail ?? final?.title ?? "" });
    }
    const emitted = new Set();
    const emitAgent = (agent, depth) => {
      if (emitted.has(agent.id)) return;
      emitted.add(agent.id);
      const section = `SUBAGENT ${String(numbering.get(agent.id))
        .padStart(2, "0")}`;
      const collapsed = !open.has(agent.id);
      items.push({ id: `section:${agent.id}`, kind: "section", section,
        sectionId: agent.id, agentId: agent.id, depth, collapsed,
        label: `${section} · ${agent.agent}`, status: agent.status,
        row: agent, startedAt: agent.startedAt,
        detailTitle: agent.task || agent.agent });
      if (collapsed) return;
      const steps = all.filter((r) => r.parentId === agent.id
        && !isAgentRow(r));
      const kids = childAgents.get(agent.id) ?? [];
      if (!steps.length && !kids.length) {
        items.push({ id: `agent:${agent.id}`, kind: "step", section,
          sectionId: agent.id, depth: depth + 1,
          label: agent.task || agent.agent, status: agent.status,
          row: agent, startedAt: agent.startedAt });
      }
      // Steps and child sections interleaved in creation order,
      // each child section nested under this agent.
      const merged = [...steps.map((row) => ({ row })),
        ...kids.map((child) => ({ child }))].sort((a, b) =>
        orderOf(a.row ?? a.child) - orderOf(b.row ?? b.child));
      for (const entry of merged) {
        if (entry.child) { emitAgent(entry.child, depth + 1); continue; }
        const row = entry.row;
        items.push({ id: `row:${row.id}`, kind: "step", section,
          sectionId: agent.id, depth: depth + 1,
          label: row.title ?? "", status: row.status, row,
          startedAt: row.startedAt });
      }
      if (agent.status === "running") {
        items.push({ id: `working:${agent.id}`, kind: "working", section,
          sectionId: agent.id, depth: depth + 1,
          label: "Working…", status: "running",
          startedAt: agent.startedAt, row: agent,
          detailTitle: "Working…",
          detail: nowText(steps) });
      }
    };
    for (const agent of roots) emitAgent(agent, 0);
    // Cycle leftovers only: descendants of a collapsed agent are
    // reachable and stay hidden until their parent opens.
    for (const agent of agents) {
      if (!reachable.has(agent.id)) emitAgent(agent, 0);
    }
    return items;
  }

  function fileCardsHtml(row) {
    if (!row) return "";
    const files = [...(row.specs?.files ?? [])];
    if (!files.length && row.target?.kind === "file") {
      files.push(row.target);
    }
    return files.map((f, i) => {
      const name = String(f.path).split(/[\\/]/).pop() || f.path;
      const ext = (name.includes(".") ? name.split(".").pop() : "")
        .toUpperCase();
      const preview = row.detail && row.detail.includes("\n")
        ? `<pre class="file-preview">${esc(row.detail.slice(0, 800))}</pre>`
        : "";
      return `<div class="file-card">${preview}<div class="file-meta">`
        + `<span class="file-icon">{ }</span><span class="file-name">`
        + `<button class="target" data-open-file-path="${esc(f.path)}"`
        + (f.line ? ` data-open-line="${esc(f.line)}"` : "")
        + ` title="Open file">${esc(name)}</button>`
        + `<span class="file-ext muted">${esc(ext)}</span></span>`
        + `<span class="file-more muted">\u2026</span></div></div>`;
    }).join("");
  }

  /** JSON body (tool arguments) pretty-printed and highlighted,
   * Antigravity-style. Escaped first; only our spans are markup.
   * Returns "" when the body is not a JSON object/array. */
  function jsonHtml(text) {
    const t = String(text ?? "").trim();
    if (!t.startsWith("{") && !t.startsWith("[")) return "";
    let parsed;
    try { parsed = JSON.parse(t); } catch { return ""; }
    const pretty = esc(JSON.stringify(parsed, null, 2));
    const highlighted = pretty.replace(
      /(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      (m, str, colon, kw) => str
        ? `<span class="${colon ? "json-key" : "json-string"}">${str}</span>${colon ?? ""}`
        : `<span class="${kw ? "json-kw" : "json-num"}">${m}</span>`);
    const linked = highlighted.replace(
      /<span class="json-string">&quot;([^&]*(?:&(?!quot;)[^&]*)*)&quot;<\/span>/g,
      (whole, inner) => {
        const raw = inner.replace(/&amp;/g, "&").replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">").replace(/&#39;/g, "'");
        const ref = window.MusePanelMarkdown?.fileRef?.(raw);
        return ref
          ? `<button class="md-link md-file" data-md-file="${esc(ref.path)}"`
            + (ref.line ? ` data-md-line="${esc(ref.line)}"` : "")
            + ` title="Open file">${whole}</button>`
          : whole;
      });
    return `<p class="detail-label muted">Tool arguments</p>`
      + `<div class="json-card"><span class="json-lang muted">json</span>`
      + `<pre class="json-body">${linked}</pre></div>`;
  }

  const toolCallsHtml = (text) =>
    window.MusePanelCalls?.toolCallsHtml(text) ?? "";

  /** Inline detail under one timeline item. Markdown body (JSON
   * arguments highlighted instead), specs, file cards, honest
   * limits, origin, clock. Inline mode drops the title that
   * would only repeat the item head above it; Prompt sent and
   * Final response keep their headings. */
  function detailHtml(item, opts) {
    if (!item) return "";
    const row = item.row ?? null;
    const title = item.detailTitle
      ?? (item.kind === "launched" ? launchedLabel(row) : item.label);
    const body = item.detail ?? row?.detail ?? row?.task ?? "";
    const clock = clockText(item);
    const showTitle = !opts?.inline || item.kind === "completed"
      || item.kind === "started";
    const json = body
      ? toolCallsHtml(body)
        || (item.kind === "started" || item.kind === "completed"
          ? "" : jsonHtml(body))
      : "";
    const bodyClass = item.kind === "started" ? " prompt-text"
      : item.kind === "completed" ? " response-text" : "";
    const emptyNote = !body && item.kind === "started"
      ? "Prompt not available from the source."
      : !body && item.kind === "completed"
        ? "Final response not available from the source." : "";
    return (showTitle
        ? `<h2 class="detail-title">${esc(title)}</h2>` : "")
      + (json || (body
        ? `<div class="detail-text md${bodyClass}">${bodyHtml(body)}</div>`
        : emptyNote
          ? `<p class="muted">${esc(emptyNote)}</p>` : ""))
      + (row?.specs?.tool
        ? '<p class="detail-label muted">Tool arguments</p>' : "")
      + (row ? specsHtml(row) : "")
      + fileCardsHtml(row)
      + (row && isAgentRow(row) ? NOT_FROM_SOURCE : "")
      + (row ? originHtml(row) : "")
      + (clock ? `<div class="clock muted">${esc(clock)}</div>` : "");
  }

  const itemSig = (item, open) => JSON.stringify([item.kind,
    item.section ?? "", item.sectionId ?? "", item.depth ?? 0,
    item.collapsed ?? false, item.label, item.status, item.startedAt,
    item.detail ?? "", item.row ? rowSig(item.row, false) : "",
    open]);

  window.MusePanelRender = { ICONS, STATUS_ICON, STATUS_WORD, esc,
    duration, clockText, clockHtml, groupSummary, stageHeadText, isAgentRow, isComment,
    rowLabel, rowHeadHtml, rowBodyHtml, rowLineHtml, commentHtml,
    rowSig, stageSig, nowText, badgeText, turnTitle, sidebarItems,
    detailHtml, jsonHtml, toolCallsHtml, cleanPrompt, itemSig,
    launchedLabel, bodyHtml,
    DEFAULT_OPEN_AGENTS };
})();
