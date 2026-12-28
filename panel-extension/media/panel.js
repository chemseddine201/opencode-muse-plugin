// Muse Panel webview (0.6.0): renders stages + action rows from
// structured panel events, Antigravity-style: stage checklist on
// top, collapsible stage cards, one row per action with status
// icon, expandable detail, clickable file/URL targets, live
// durations. Rendering is atomic: the skeleton is built once and
// each stage/row element is keyed by id and re-rendered only when
// its own signature changes; the 1s tick touches only duration
// text nodes of running items. All code and styling are ours.
(function () {
  "use strict";
  const host = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  const collapsedStages = new Set();
  const expandedRows = new Set();
  let turn = null;
  let turnId = null;
  const stageOrder = [];
  const rowOrder = [];
  const stagesById = new Map();
  const rowsById = new Map();
  const checkEls = new Map(); // stage id -> { el, sig, durationEl }
  const stageEls = new Map(); // stage id -> { el, sig, rowsEl, durationEl }
  const rowEls = new Map(); // row id -> { el, sig, durationEl }
  let tickTimer = null;

  const ICONS = { view_file: "\u{1F4C4}", edit_file: "\u270F\uFE0F",
    run_command: "\u25B6", search_web: "\u{1F50D}",
    browser: "\u{1F310}", subagent: "\u{1F916}", planner: "\u{1F4AC}",
    error: "\u26A0", generic: "\u2022" };
  const STATUS_ICON = { pending: "\u25CB", running: "\u25D0",
    done: "\u2713", error: "\u2715", canceled: "\u2298" };

  // Static skeleton, built exactly once.
  app.innerHTML = `
    <p class="empty" id="empty">Waiting for a Muse turn\u2026</p>
    <div class="turn-head" id="turn-head" hidden>
      <span class="turn-title">Muse</span>
      <span class="turn-status" id="turn-status"></span>
      <span class="duration" id="turn-duration"></span></div>
    <div class="checklist" id="checklist" hidden></div>
    <div id="stages"></div>
    <section class="stage" id="orphans" hidden>
      <div class="rows" id="orphan-rows"></div></section>`;
  const emptyEl = document.getElementById("empty");
  const turnHeadEl = document.getElementById("turn-head");
  const turnStatusEl = document.getElementById("turn-status");
  const turnDurationEl = document.getElementById("turn-duration");
  const checklistEl = document.getElementById("checklist");
  const stagesEl = document.getElementById("stages");
  const orphansEl = document.getElementById("orphans");
  const orphanRowsEl = document.getElementById("orphan-rows");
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

  function place(container, el, index) {
    if (container.children[index] !== el) {
      container.insertBefore(el, container.children[index] ?? null);
    }
  }

  function rowHtml(row, now) {
    const expanded = expandedRows.has(row.id)
      || (row.type === "subagent" && !expandedRows.has("!" + row.id));
    const target = row.target
      ? `<button class="target" data-open="${esc(row.id)}">${
          esc(row.target.kind === "file"
            ? row.target.path + (row.target.line
              ? ` #L${row.target.line}` : "")
            : row.target.url)}</button>`
      : "";
    const detail = row.detail
      ? `<button class="toggle" data-toggle-row="${esc(row.id)}">${
          expanded ? "\u25BE" : "\u25B8"} Tool Output</button>`
        + (expanded
          ? `<pre class="detail">${esc(row.detail)}</pre>` : "")
      : "";
    return `
      <span class="status-icon spin-${row.status === "running"}">${
        STATUS_ICON[row.status] ?? "\u2022"}</span>
      <span class="type-icon">${ICONS[row.type] ?? "\u2022"}</span>
      <span class="row-main"><span class="row-title">${esc(row.title)}</span>
      ${target}${detail}</span>
      <span class="duration">${duration(row, now)}</span>`;
  }

  function rowSig(row) {
    return JSON.stringify([row.status, row.type, row.title,
      row.target, row.detail, row.startedAt, row.endedAt,
      expandedRows.has(row.id)]);
  }

  // Re-render one row element only, and only if it changed.
  function upsertRow(row, now) {
    let rec = rowEls.get(row.id);
    if (!rec) {
      const el = document.createElement("div");
      rec = { el, sig: null, durationEl: null };
      rowEls.set(row.id, rec);
    }
    const sig = rowSig(row);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `row status-${row.status} type-${row.type}`
        + (row.parentId ? " nested" : "");
      rec.el.dataset.row = row.id;
      rec.el.innerHTML = rowHtml(row, now);
      rec.durationEl = rec.el.querySelector(".duration");
    }
    return rec.el;
  }

  function stageSig(stage) {
    return JSON.stringify([stage.status, stage.title,
      stage.detail, stage.startedAt, stage.endedAt,
      collapsedStages.has(stage.id)]);
  }

  function upsertStage(stage, now) {
    let rec = stageEls.get(stage.id);
    if (!rec) {
      const el = document.createElement("section");
      el.innerHTML = `
        <button class="stage-head" data-toggle-stage="${esc(stage.id)}">
          <span class="stage-caret"></span>
          <span class="stage-title"></span>
          <span class="duration"></span>
        </button>
        <p class="stage-detail" hidden></p>
        <div class="rows"></div>
        <p class="empty stage-empty">\u2026</p>`;
      rec = { el, sig: null,
        caretEl: el.querySelector(".stage-caret"),
        titleEl: el.querySelector(".stage-title"),
        durationEl: el.querySelector(".duration"),
        rowsEl: el.querySelector(".rows"),
        detailEl: el.querySelector(".stage-detail"),
        emptyEl: el.querySelector(".stage-empty") };
      stageEls.set(stage.id, rec);
    }
    const sig = stageSig(stage);
    if (rec.sig !== sig) {
      rec.sig = sig;
      const collapsed = collapsedStages.has(stage.id);
      rec.el.className = `stage status-${stage.status}`;
      rec.caretEl.textContent = collapsed ? "\u25B8" : "\u25BE";
      rec.titleEl.textContent = stage.title ?? "";
      rec.detailEl.hidden = collapsed || !stage.detail;
      rec.detailEl.textContent = stage.detail ?? "";
      rec.durationEl.textContent = duration(stage, now);
      rec.rowsEl.hidden = collapsed;
      rec.emptyEl.hidden = collapsed || rec.rowsEl.children.length > 0;
    }
    return rec;
  }

  function upsertCheck(stage, now) {
    let rec = checkEls.get(stage.id);
    if (!rec) {
      const el = document.createElement("div");
      el.innerHTML = `<span class="status-icon"></span>
        <span class="check-title"></span>
        <span class="duration"></span>`;
      rec = { el, sig: null,
        iconEl: el.querySelector(".status-icon"),
        titleEl: el.querySelector(".check-title"),
        durationEl: el.querySelector(".duration") };
      checkEls.set(stage.id, rec);
    }
    const sig = JSON.stringify([stage.status, stage.title,
      stage.startedAt, stage.endedAt]);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `check status-${stage.status}`;
      rec.iconEl.textContent = STATUS_ICON[stage.status] ?? "\u2022";
      rec.titleEl.textContent = stage.title ?? "";
      rec.detailEl.hidden = collapsed || !stage.detail;
      rec.detailEl.textContent = stage.detail ?? "";
      rec.durationEl.textContent = duration(stage, now);
    }
    return rec.el;
  }

  function prune(map, keepIds) {
    for (const [id, rec] of map) {
      if (!keepIds.has(id)) {
        rec.el.remove();
        map.delete(id);
      }
    }
  }

  // Reconcile structure; unchanged items keep their DOM untouched.
  function reconcile() {
    const now = Date.now();
    const hasContent = stageOrder.length > 0 || rowOrder.length > 0;
    emptyEl.hidden = hasContent;
    turnHeadEl.hidden = !hasContent;
    checklistEl.hidden = stageOrder.length === 0;
    if (turn) {
      const status = turn.status ?? "running";
      if (turnStatusEl.textContent !== status) {
        turnStatusEl.textContent = status;
        turnStatusEl.className = `turn-status status-${status}`;
      }
      turnDurationEl.textContent = duration(turn, now);
    }
    stageOrder.forEach((id, i) => {
      const stage = stagesById.get(id);
      place(checklistEl, upsertCheck(stage, now), i);
      place(stagesEl, upsertStage(stage, now).el, i);
    });
    prune(checkEls, new Set(stageOrder));
    prune(stageEls, new Set(stageOrder));
    const perStage = new Map(stageOrder.map((id) => [id, 0]));
    let orphanIndex = 0;
    for (const id of rowOrder) {
      const row = rowsById.get(id);
      const el = upsertRow(row, now);
      const rec = stageEls.get(row.stageId);
      if (rec) {
        place(rec.rowsEl, el, perStage.get(row.stageId));
        perStage.set(row.stageId, perStage.get(row.stageId) + 1);
      } else {
        place(orphanRowsEl, el, orphanIndex++);
      }
    }
    prune(rowEls, new Set(rowOrder));
    orphansEl.hidden = orphanIndex === 0;
    for (const rec of stageEls.values()) {
      rec.emptyEl.hidden = collapsedStages.has(
        rec.el.querySelector(".stage-head").dataset.toggleStage)
        || rec.rowsEl.children.length > 0;
    }
    updateTick();
  }

  function anyRunning() {
    return turn?.status === "running"
      || [...rowsById.values()].some((r) => r.status === "running");
  }

  function updateTick() {
    if (anyRunning() && !tickTimer) {
      // Tick updates only duration text of running items.
      tickTimer = setInterval(updateDurations, 1000);
    } else if (!anyRunning() && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateDurations() {
    const now = Date.now();
    if (turn?.status === "running") {
      turnDurationEl.textContent = duration(turn, now);
    }
    for (const stage of stagesById.values()) {
      if (stage.status !== "running") continue;
      const text = duration(stage, now);
      const check = checkEls.get(stage.id);
      if (check) check.durationEl.textContent = text;
      const rec = stageEls.get(stage.id);
      if (rec) rec.durationEl.textContent = text;
    }
    for (const row of rowsById.values()) {
      if (row.status !== "running") continue;
      const rec = rowEls.get(row.id);
      if (rec?.durationEl) {
        rec.durationEl.textContent = duration(row, now);
      }
    }
    updateTick();
  }

  function reset() {
    turn = null;
    stageOrder.length = 0;
    rowOrder.length = 0;
    stagesById.clear();
    rowsById.clear();
    collapsedStages.clear();
    expandedRows.clear();
    for (const map of [checkEls, stageEls, rowEls]) {
      for (const rec of map.values()) rec.el.remove();
      map.clear();
    }
  }

  function upsertItems(stages, rows) {
    for (const stage of stages ?? []) {
      if (!stagesById.has(stage.id)) stageOrder.push(stage.id);
      stagesById.set(stage.id, stage);
    }
    for (const row of rows ?? []) {
      if (!rowsById.has(row.id)) rowOrder.push(row.id);
      rowsById.set(row.id, row);
    }
  }

  function applySnapshot(data) {
    reset();
    turn = data.turn ?? null;
    turnId = turn?.turnId ?? data.turnId ?? null;
    upsertItems(data.stages, data.rows);
    reconcile();
  }

  function applyDelta(data) {
    if (data.reset || (data.turnId && turnId
        && data.turnId !== turnId)) {
      applySnapshot(data);
      return;
    }
    if (data.turnId) turnId = data.turnId;
    if (data.turn) turn = data.turn;
    upsertItems(data.stages, data.rows);
    reconcile();
  }

  app.addEventListener("click", (event) => {
    const stageBtn = event.target.closest("[data-toggle-stage]");
    if (stageBtn) {
      const id = stageBtn.dataset.toggleStage;
      collapsedStages.has(id) ? collapsedStages.delete(id)
        : collapsedStages.add(id);
      const rec = stageEls.get(id);
      if (rec) rec.sig = null; // re-render this stage only
      reconcile();
      return;
    }
    const rowBtn = event.target.closest("[data-toggle-row]");
    if (rowBtn) {
      const id = rowBtn.dataset.toggleRow;
      expandedRows.has(id) ? expandedRows.delete(id)
        : expandedRows.add(id);
      const rec = rowEls.get(id);
      if (rec) rec.sig = null; // re-render this row only
      reconcile();
      return;
    }
    const openBtn = event.target.closest("[data-open]");
    if (openBtn && host) {
      const row = rowsById.get(openBtn.dataset.open);
      if (row?.target?.kind === "file") {
        host.postMessage({ type: "openFile", path: row.target.path,
          line: row.target.line });
      } else if (row?.target?.kind === "url") {
        host.postMessage({ type: "openUrl", url: row.target.url });
      }
    }
  });

  window.addEventListener("message", (event) => {
    if (event.data?.type === "snapshot") applySnapshot(event.data);
    else if (event.data?.type === "delta") applyDelta(event.data);
  });

  reconcile();
  if (host) host.postMessage({ type: "ready" });
})();
