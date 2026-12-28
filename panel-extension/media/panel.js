// Muse Panel webview (0.7.0): renders a turn Antigravity-style:
// stage checklist on top, collapsible stage cards, the main agent's
// own in-progress, and every subagent as a row of its own (who it
// is, its task, what it is doing now) with its steps nested under
// it, a subagent spawned by a subagent nested under its parent.
// Each row shows its specifics (tool, files, command, query, URL,
// task) and its full message on demand.
// Rendering is atomic: the skeleton is built once; a message names
// the items that changed and only those elements are touched (plus
// the one "Now" line of the agent they belong to). The 1s tick
// touches only duration text of running items and stops while the
// panel is hidden. 0.7.0: a tab per recent turn (independent editor
// chats run at once); a tab is touched only when its own status or
// title changes. All code and styling are ours.
(function () {
  "use strict";
  const R = window.MusePanelRender;
  const host = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  const expandedStages = new Set(); // stages collapsed by default
  const expandedRows = new Set();
  let turn = null;
  let turnId = null;
  const stagesById = new Map();
  const rowsById = new Map();
  const childrenOf = new Map(); // parent row id -> [row ids]
  const waiting = new Map(); // missing parent id -> [row ids]
  const checkEls = new Map(); // stage id -> { el, sig, ... }
  const stageEls = new Map(); // stage id -> { el, sig, rowsEl, ... }
  const rowEls = new Map(); // row id -> { el, lineEl, childrenEl, sig }
  let tickTimer = null;

  // Static skeleton, built exactly once.
  app.innerHTML = `
    <div class="turns" id="turns" hidden></div>
    <p class="empty" id="empty">Waiting for a Muse turn\u2026</p>
    <div class="turn-head" id="turn-head" hidden>
      <span class="turn-title">Muse</span>
      <span class="turn-status" id="turn-status"></span>
      <span class="duration" id="turn-duration"></span></div>
    <p class="main-now" id="main-now" hidden></p>
    <div class="checklist" id="checklist" hidden></div>
    <div id="stages"></div>
    <section class="stage" id="orphans" hidden>
      <div class="rows" id="orphan-rows"></div></section>`;
  const $ = (id) => document.getElementById(id);
  const emptyEl = $("empty");
  const turnHeadEl = $("turn-head");
  const turnStatusEl = $("turn-status");
  const turnDurationEl = $("turn-duration");
  const mainNowEl = $("main-now");
  const checklistEl = $("checklist");
  const stagesEl = $("stages");
  const orphansEl = $("orphans");
  const orphanRowsEl = $("orphan-rows");
  const turnsEl = $("turns");
  const tabEls = new Map(); // turnId -> { el, sig }

  // One button per recent turn; only changed tabs are rewritten.
  function updateTurns(list, shown) {
    const ids = new Set();
    // Hard cap in the view too: at most 6 tabs, shown one kept.
    let items = Array.isArray(list) ? list : [];
    if (items.length > 6) {
      const shownTab = items.find((t) => t.turnId === shown);
      items = items.slice(-6);
      if (shownTab && !items.includes(shownTab)) items[0] = shownTab;
    }
    for (const t of items) {
      ids.add(t.turnId);
      let rec = tabEls.get(t.turnId);
      if (!rec) {
        const el = document.createElement("button");
        el.className = "turn-tab";
        el.dataset.showTurn = t.turnId;
        rec = { el, sig: null };
        tabEls.set(t.turnId, rec);
        turnsEl.append(el);
      }
      const sig = JSON.stringify([t.status, t.title, t.turnId === shown]);
      if (rec.sig !== sig) {
        rec.sig = sig;
        rec.el.className = `turn-tab status-${t.status}`
          + (t.turnId === shown ? " shown" : "");
        rec.el.innerHTML = `<span class="status-icon spin-${t.status === "running"}">${
          R.STATUS_ICON[t.status] ?? "\u2022"}</span> ${R.esc(t.title)}`;
      }
    }
    for (const [id, rec] of tabEls) {
      if (!ids.has(id)) { rec.el.remove(); tabEls.delete(id); }
    }
    turnsEl.hidden = tabEls.size < 2;
  }

  const isAgentRow = (row) => row.type === "subagent" && row.agent
    && row.agent !== "main";
  // Threads collapsed by default; a click opens one thread.
  const rowExpanded = (row) => expandedRows.has(row.id);

  function rowSig(row) { return R.rowSig(row, rowExpanded(row)); }
  function stageSig(stage) {
    return R.stageSig(stage, !expandedStages.has(stage.id));
  }

  // Re-render one row's own line only; its nested children live in
  // a separate container that is never rebuilt.
  function upsertRow(row, now) {
    let rec = rowEls.get(row.id);
    if (!rec) {
      const el = document.createElement("div");
      const lineEl = document.createElement("div");
      lineEl.className = "row-line";
      const childrenEl = document.createElement("div");
      childrenEl.className = "children";
      el.append(lineEl, childrenEl);
      rec = { el, lineEl, childrenEl, sig: null, durationEl: null,
        nowEl: null, placed: false };
      rowEls.set(row.id, rec);
    }
    const sig = rowSig(row);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `row status-${row.status} type-${row.type}`
        + (row.parentId ? " nested" : "");
      rec.el.dataset.row = row.id;
      rec.lineEl.innerHTML = R.rowLineHtml(row, now, rowExpanded(row));
      rec.childrenEl.hidden = isAgentRow(row) && !rowExpanded(row);
      rec.durationEl = rec.lineEl.querySelector(".duration");
      rec.nowEl = rec.lineEl.querySelector(".now");
      if (rec.nowEl) updateNow(row.id);
    }
    return rec;
  }

  function upsertStage(stage, now) {
    let rec = stageEls.get(stage.id);
    if (!rec) {
      const el = document.createElement("section");
      el.innerHTML = `
        <button class="stage-head">
          <span class="stage-caret"></span>
          <span class="stage-title"></span>
          <span class="duration"></span>
        </button>
        <p class="stage-detail" hidden></p>
        <div class="rows"></div>
        <p class="empty stage-empty">\u2026</p>`;
      el.querySelector(".stage-head").dataset.toggleStage = stage.id;
      rec = { el, sig: null, placed: false,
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
      const collapsed = !expandedStages.has(stage.id);
      rec.el.className = `stage status-${stage.status}`;
      rec.caretEl.textContent = collapsed ? "\u25B8" : "\u25BE";
      rec.titleEl.textContent = stage.title ?? "";
      rec.detailEl.hidden = collapsed || !stage.detail;
      rec.detailEl.textContent = stage.detail ?? "";
      rec.durationEl.textContent = R.duration(stage, now);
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
      rec = { el, sig: null, placed: false,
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
      rec.iconEl.textContent = R.STATUS_ICON[stage.status] ?? "\u2022";
      rec.titleEl.textContent = stage.title ?? "";
      rec.durationEl.textContent = R.duration(stage, now);
    }
    return rec;
  }

  /** The agent's own "Now" line, from its children; text only. */
  function updateNow(parentId) {
    const rec = rowEls.get(parentId);
    if (!rec?.nowEl) return;
    const kids = (childrenOf.get(parentId) ?? [])
      .map((id) => rowsById.get(id)).filter(Boolean);
    const text = R.nowText(kids);
    if (rec.nowEl.textContent !== text) rec.nowEl.textContent = text;
  }

  /** Main agent's own in-progress: its newest running action. */
  function updateMainNow() {
    let live = null;
    for (const row of rowsById.values()) {
      if (!row.parentId && row.agent === "main"
          && row.status === "running" && !isAgentRow(row)) live = row;
    }
    const text = live ? `Main agent \u00b7 now: ${live.title}`
      : turn?.status === "running" ? "Main agent \u00b7 working" : "";
    mainNowEl.hidden = !text;
    if (mainNowEl.textContent !== text) mainNowEl.textContent = text;
  }

  function stageEmpty(stageId) {
    const rec = stageEls.get(stageId);
    if (rec) {
      rec.emptyEl.hidden = !expandedStages.has(stageId)
        || rec.rowsEl.children.length > 0;
    }
  }

  // New items are appended once, in arrival order; a known item
  // never moves, so nothing else in the tree is touched.
  function placeRow(row, rec) {
    if (rec.placed) return;
    const parent = row.parentId ? rowEls.get(row.parentId) : null;
    if (row.parentId && !parent) {
      if (!waiting.has(row.parentId)) waiting.set(row.parentId, []);
      waiting.get(row.parentId).push(row.id);
    }
    const stage = stageEls.get(row.stageId);
    const container = parent?.childrenEl ?? stage?.rowsEl ?? orphanRowsEl;
    container.appendChild(rec.el);
    rec.placed = true;
    if (row.parentId && parent) {
      if (!childrenOf.has(row.parentId)) childrenOf.set(row.parentId, []);
      childrenOf.get(row.parentId).push(row.id);
    }
    if (container === orphanRowsEl) orphansEl.hidden = false;
    if (stage) stageEmpty(row.stageId);
    // Children that arrived before this row move under it now.
    for (const childId of waiting.get(row.id) ?? []) {
      const child = rowEls.get(childId);
      if (!child) continue;
      rec.childrenEl.appendChild(child.el);
      if (!childrenOf.has(row.id)) childrenOf.set(row.id, []);
      childrenOf.get(row.id).push(childId);
    }
    waiting.delete(row.id);
  }

  function applyItems(stages, rows) {
    const now = Date.now();
    for (const stage of stages ?? []) {
      stagesById.set(stage.id, stage);
      const rec = upsertStage(stage, now);
      if (!rec.placed) { stagesEl.appendChild(rec.el); rec.placed = true; }
    }
    const touchedParents = new Set();
    for (const row of rows ?? []) {
      rowsById.set(row.id, row);
      const rec = upsertRow(row, now);
      placeRow(row, rec);
      if (row.parentId) touchedParents.add(row.parentId);
    }
    for (const id of touchedParents) updateNow(id);
    const hasContent = stagesById.size > 0 || rowsById.size > 0;
    emptyEl.hidden = hasContent;
    turnHeadEl.hidden = !hasContent;
    checklistEl.hidden = true; // no repeated top checklist
    if (turn) {
      const status = turn.status ?? "running";
      const word = status === "running" ? "Working" : "Not working";
      if (turnStatusEl.textContent !== word) {
        turnStatusEl.textContent = word;
        turnStatusEl.className = `turn-status status-${status}`;
      }
      turnDurationEl.textContent = R.duration(turn, now);
    }
    updateMainNow();
    updateTick();
  }

  function anyRunning() {
    if (turn?.status === "running") return true;
    for (const r of rowsById.values()) if (r.status === "running") return true;
    return false;
  }

  function updateTick() {
    const want = anyRunning() && !document.hidden;
    if (want && !tickTimer) {
      // Tick updates only duration text of running items.
      tickTimer = setInterval(updateDurations, 1000);
    } else if (!want && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateDurations() {
    const now = Date.now();
    if (turn?.status === "running") {
      turnDurationEl.textContent = R.duration(turn, now);
    }
    for (const stage of stagesById.values()) {
      if (stage.status !== "running") continue;
      const text = R.duration(stage, now);
      const check = checkEls.get(stage.id);
      if (check) check.durationEl.textContent = text;
      const rec = stageEls.get(stage.id);
      if (rec) rec.durationEl.textContent = text;
    }
    for (const row of rowsById.values()) {
      if (row.status !== "running") continue;
      const rec = rowEls.get(row.id);
      if (rec?.durationEl) rec.durationEl.textContent = R.duration(row, now);
    }
    updateTick();
  }

  function reset() {
    turn = null;
    stagesById.clear();
    rowsById.clear();
    childrenOf.clear();
    waiting.clear();
    expandedStages.clear();
    expandedRows.clear();
    for (const map of [checkEls, stageEls, rowEls]) {
      for (const rec of map.values()) rec.el.remove();
      map.clear();
    }
    orphansEl.hidden = true;
  }

  function applySnapshot(data) {
    reset();
    turn = data.turn ?? null;
    turnId = turn?.turnId ?? data.turnId ?? null;
    applyItems(data.stages, data.rows);
  }

  function applyDelta(data) {
    if (data.reset || (data.turnId && turnId
        && data.turnId !== turnId)) {
      applySnapshot(data);
      return;
    }
    if (data.turnId) turnId = data.turnId;
    if (data.turn) turn = data.turn;
    applyItems(data.stages, data.rows);
  }

  function rerenderRow(id) {
    const rec = rowEls.get(id);
    const row = rowsById.get(id);
    if (!rec || !row) return;
    rec.sig = null; // re-render this row only
    upsertRow(row, Date.now());
  }

  app.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-show-turn]");
    if (tab) {
      if (host) host.postMessage({ type: "showTurn", turnId: tab.dataset.showTurn });
      return;
    }
    const stageBtn = event.target.closest("[data-toggle-stage]");
    if (stageBtn) {
      const id = stageBtn.dataset.toggleStage;
      expandedStages.has(id) ? expandedStages.delete(id)
        : expandedStages.add(id);
      const rec = stageEls.get(id);
      if (rec) rec.sig = null; // re-render this stage only
      if (stagesById.has(id)) upsertStage(stagesById.get(id), Date.now());
      stageEmpty(id);
      return;
    }
    const rowBtn = event.target.closest("[data-toggle-row]");
    if (rowBtn) {
      const id = rowBtn.dataset.toggleRow;
      const row = rowsById.get(id);
      expandedRows.has(id) ? expandedRows.delete(id)
        : expandedRows.add(id);
      rerenderRow(id);
      return;
    }
    if (!host) return;
    const fileBtn = event.target.closest("[data-open-file]");
    if (fileBtn) {
      const row = rowsById.get(fileBtn.dataset.openFile);
      const f = row?.specs?.files?.[Number(fileBtn.dataset.index)];
      if (f) host.postMessage({ type: "openFile", path: f.path, line: f.line });
      return;
    }
    const urlBtn = event.target.closest("[data-open-url]");
    if (urlBtn) {
      const row = rowsById.get(urlBtn.dataset.openUrl);
      if (row?.specs?.url) host.postMessage({ type: "openUrl", url: row.specs.url });
      return;
    }
    const openBtn = event.target.closest("[data-open]");
    if (openBtn) {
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
    else if (event.data?.type === "turns") updateTurns(event.data.turns, event.data.shown);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateDurations();
    else updateTick();
  });

  applyItems([], []);
  if (host) host.postMessage({ type: "ready" });
})();
