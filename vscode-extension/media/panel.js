// Muse Panel webview (0.1.0): renders stages + action rows from
// structured panel events, Antigravity-style: stage checklist on
// top, collapsible stage cards, one row per action with status
// icon, expandable detail, clickable file/URL targets, live
// durations. Updates arrive via postMessage snapshots; rows update
// in place by id. All code and styling are ours.
(function () {
  "use strict";
  const vscode = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  const collapsedStages = new Set();
  const expandedRows = new Set();
  let state = { turn: null, stages: [], rows: [] };
  let tickTimer = null;

  const ICONS = { view_file: "◉", edit_file: "✎", run_command: "▶",
    search_web: "⌕", browser: "◎", subagent: "⛓", planner: "✦",
    error: "✕", generic: "•" };
  const STATUS_ICON = { pending: "○", running: "◌", done: "✓",
    error: "✕", canceled: "⊘" };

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

  function rowHtml(row, now) {
    const expanded = expandedRows.has(row.id);
    const target = row.target
      ? `<button class="target" data-open="${esc(row.id)}">${
          esc(row.target.kind === "file"
            ? row.target.path + (row.target.line
              ? ` #L${row.target.line}` : "")
            : row.target.url)}</button>`
      : "";
    const detail = row.detail
      ? `<button class="toggle" data-toggle-row="${esc(row.id)}">${
          expanded ? "▾" : "▸"} Tool Output</button>`
        + (expanded
          ? `<pre class="detail">${esc(row.detail)}</pre>` : "")
      : "";
    return `<div class="row status-${esc(row.status)}" data-row="${esc(row.id)}">
      <span class="status-icon spin-${row.status === "running"}">${
        STATUS_ICON[row.status] ?? "•"}</span>
      <span class="type-icon">${ICONS[row.type] ?? "•"}</span>
      <span class="row-main"><span class="row-title">${esc(row.title)}</span>
      ${target}${detail}</span>
      <span class="duration">${duration(row, now)}</span>
    </div>`;
  }

  function render() {
    const now = Date.now();
    const { turn, stages, rows } = state;
    if (!stages.length && !rows.length) {
      app.innerHTML = `<p class="empty">Waiting for a Muse turn…</p>`;
      return;
    }
    const checklist = stages.map((s) =>
      `<div class="check status-${esc(s.status)}">
        <span class="status-icon">${STATUS_ICON[s.status] ?? "•"}</span>
        <span>${esc(s.title)}</span>
        <span class="duration">${duration(s, now)}</span></div>`).join("");
    const cards = stages.map((stage) => {
      const stageRows = rows.filter((r) => r.stageId === stage.id);
      const collapsed = collapsedStages.has(stage.id);
      return `<section class="stage status-${esc(stage.status)}">
        <button class="stage-head" data-toggle-stage="${esc(stage.id)}">
          <span>${collapsed ? "▸" : "▾"}</span>
          <span class="stage-title">${esc(stage.title)}</span>
          <span class="duration">${duration(stage, now)}</span>
        </button>
        ${collapsed ? "" : `<div class="rows">${
          stageRows.map((r) => rowHtml(r, now)).join("")
          || `<p class="empty">…</p>`}</div>`}
      </section>`;
    }).join("");
    const orphanRows = rows.filter(
      (r) => !stages.some((s) => s.id === r.stageId));
    app.innerHTML = `
      <div class="turn-head"><span class="turn-title">Muse</span>
        <span class="turn-status status-${esc(turn?.status ?? "running")}">${
          esc(turn?.status ?? "running")}</span>
        <span class="duration">${duration(turn, now)}</span></div>
      <div class="checklist">${checklist}</div>
      ${cards}
      ${orphanRows.length ? `<section class="stage"><div class="rows">${
        orphanRows.map((r) => rowHtml(r, now)).join("")}</div></section>` : ""}`;
    const anyRunning = turn?.status === "running"
      || rows.some((r) => r.status === "running");
    if (anyRunning && !tickTimer) {
      // Duration display tick only; data itself is event-driven.
      tickTimer = setInterval(render, 1000);
    } else if (!anyRunning && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  app.addEventListener("click", (event) => {
    const stageBtn = event.target.closest("[data-toggle-stage]");
    if (stageBtn) {
      const id = stageBtn.dataset.toggleStage;
      collapsedStages.has(id) ? collapsedStages.delete(id)
        : collapsedStages.add(id);
      render();
      return;
    }
    const rowBtn = event.target.closest("[data-toggle-row]");
    if (rowBtn) {
      const id = rowBtn.dataset.toggleRow;
      expandedRows.has(id) ? expandedRows.delete(id)
        : expandedRows.add(id);
      render();
      return;
    }
    const openBtn = event.target.closest("[data-open]");
    if (openBtn && vscode) {
      const row = state.rows.find((r) => r.id === openBtn.dataset.open);
      if (row?.target?.kind === "file") {
        vscode.postMessage({ type: "openFile", path: row.target.path,
          line: row.target.line });
      } else if (row?.target?.kind === "url") {
        vscode.postMessage({ type: "openUrl", url: row.target.url });
      }
    }
  });

  window.addEventListener("message", (event) => {
    if (event.data?.type === "snapshot") {
      state = event.data;
      render();
    }
  });

  render();
  if (vscode) vscode.postMessage({ type: "ready" });
})();
