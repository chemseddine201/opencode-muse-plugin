// Muse Panel webview: an Antigravity-style timeline of one turn.
// User bubble first, then in creation order: "Worked for Xs"
// collapses holding the actions (Explored file / Ran command
// summary, Analyzed <file> #L rows, each row its own collapse),
// main-agent comments between segments, "Started <worker>"
// entries whose collapse holds the worker's message and steps
// (a worker spawned by a worker nests under its parent), and the
// final report last. Running segments/workers are open, finished
// ones collapse; a click overrides either way.
// Rendering is atomic: the skeleton is built once; a message names
// the items that changed and only those elements are touched. The
// 1s tick touches only duration text of running items and stops
// while the panel is hidden. A tab per recent turn sits on top
// when several editor chats run at once. All code is ours; only
// details the source actually sent are shown.
(function () {
  "use strict";
  const R = window.MusePanelRender;
  const host = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  const userChoice = new Map(); // item id -> expanded (click wins)
  let turn = null;
  let turnId = null;
  const stagesById = new Map();
  const rowsById = new Map();
  const childrenOf = new Map(); // parent row id -> [row ids]
  const waiting = new Map(); // missing parent id -> [row ids]
  const stageEls = new Map();
  const rowEls = new Map();
  let tickTimer = null;

  // Static skeleton, built exactly once.
  app.innerHTML = `
    <div class="turns" id="turns" hidden></div>
    <p class="empty" id="empty">Waiting for a Muse turn\u2026</p>
    <div class="user-bubble" id="user-bubble" hidden>
      <div class="user-text" id="user-text"></div>
      <div class="user-time muted" id="user-time"></div></div>
    <div class="timeline" id="timeline"></div>
    <p class="working-line muted" id="working-line" hidden>Working\u2026</p>`;
  const $ = (id) => document.getElementById(id);
  const emptyEl = $("empty");
  const bubbleEl = $("user-bubble");
  const userTextEl = $("user-text");
  const userTimeEl = $("user-time");
  const timelineEl = $("timeline");
  const workingEl = $("working-line");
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

  const orderOf = (item) => item.order ?? item.startedAt ?? 0;
  // Insert once, in timeline order; a known item never moves.
  function insertOrdered(container, el, order) {
    el.dataset.order = String(order);
    for (const child of container.children) {
      if (Number(child.dataset.order ?? 0) > order) {
        container.insertBefore(el, child);
        return;
      }
    }
    container.appendChild(el);
  }

  // Running items open, finished items collapse, click wins.
  const expandedOf = (item) => userChoice.has(item.id)
    ? userChoice.get(item.id) : item.status === "running";

  function stageRows(stageId) {
    return [...rowsById.values()]
      .filter((r) => r.stageId === stageId && !r.parentId
        && !R.isAgentRow(r) && !R.isComment(r));
  }

  function upsertStage(stage, now) {
    let rec = stageEls.get(stage.id);
    if (!rec) {
      const el = document.createElement("section");
      el.innerHTML = `
        <button class="stage-head">
          <span class="caret"></span>
          <span class="stage-title"></span>
          <span class="stage-summary muted"></span>
        </button>
        <div class="clock muted"></div>
        <div class="stage-body"><div class="rows"></div></div>`;
      el.querySelector(".stage-head").dataset.toggleStage = stage.id;
      rec = { el, sig: null, placed: false,
        caretEl: el.querySelector(".caret"),
        titleEl: el.querySelector(".stage-title"),
        summaryEl: el.querySelector(".stage-summary"),
        clockEl: el.querySelector(".clock"),
        bodyEl: el.querySelector(".stage-body"),
        rowsEl: el.querySelector(".rows") };
      stageEls.set(stage.id, rec);
    }
    const summary = R.groupSummary(stageRows(stage.id));
    const expanded = expandedOf(stage);
    const sig = R.stageSig(stage, !expanded, summary);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `stage status-${stage.status}`;
      rec.caretEl.textContent = expanded ? "\u25BE" : "\u25B8";
      rec.titleEl.textContent = R.stageHeadText(stage, now);
      rec.summaryEl.textContent = summary;
      rec.clockEl.textContent = R.clockText(stage);
      rec.bodyEl.hidden = !expanded;
    }
    return rec;
  }

  // One row: head button + collapse body. Nested children live in
  // their own container inside the body, never rebuilt.
  function upsertRow(row, now) {
    let rec = rowEls.get(row.id);
    if (!rec) {
      const el = document.createElement("div");
      const headEl = document.createElement("button");
      headEl.className = "row-head";
      const clockEl = document.createElement("div");
      clockEl.className = "clock muted";
      const bodyEl = document.createElement("div");
      bodyEl.className = "row-body";
      const detailEl = document.createElement("div");
      const childrenEl = document.createElement("div");
      childrenEl.className = "children";
      bodyEl.append(detailEl, childrenEl);
      el.append(headEl, clockEl, bodyEl);
      rec = { el, headEl, clockEl, bodyEl, detailEl, childrenEl, sig: null,
        placed: false };
      rowEls.set(row.id, rec);
    }
    const comment = R.isComment(row);
    const expanded = comment || expandedOf(row);
    const sig = R.rowSig(row, expanded);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `row status-${row.status} type-${row.type}`
        + (row.parentId ? " nested" : "")
        + (comment ? " entry-comment" : "");
      rec.el.dataset.row = row.id;
      rec.clockEl.textContent = comment ? "" : R.clockText(row);
      rec.clockEl.hidden = comment || !R.clockText(row);
      if (comment) {
        rec.headEl.hidden = true;
        rec.detailEl.innerHTML = R.commentHtml(row);
        rec.bodyEl.hidden = false;
      } else {
        rec.headEl.hidden = false;
        rec.headEl.dataset.toggleRow = row.id;
        rec.headEl.innerHTML = R.rowHeadHtml(row, now, expanded);
        rec.detailEl.innerHTML = R.rowBodyHtml(row);
        rec.bodyEl.hidden = !expanded;
      }
    }
    return rec;
  }

  function placeRow(row, rec) {
    if (rec.placed) return;
    const parent = row.parentId ? rowEls.get(row.parentId) : null;
    if (row.parentId && !parent) {
      if (!waiting.has(row.parentId)) waiting.set(row.parentId, []);
      waiting.get(row.parentId).push(row.id);
    }
    // Comments, final report and Started-worker entries stand on
    // the timeline; plain actions sit inside their work segment.
    const topLevel = R.isComment(row) || R.isAgentRow(row);
    const stage = !topLevel && row.stageId
      ? stageEls.get(row.stageId) : null;
    const container = parent?.childrenEl ?? stage?.rowsEl ?? timelineEl;
    insertOrdered(container, rec.el, orderOf(row));
    rec.placed = true;
    if (row.parentId && parent) {
      if (!childrenOf.has(row.parentId)) childrenOf.set(row.parentId, []);
      childrenOf.get(row.parentId).push(row.id);
    }
    for (const childId of waiting.get(row.id) ?? []) {
      const child = rowEls.get(childId);
      if (!child) continue;
      insertOrdered(rec.childrenEl, child.el,
        orderOf(rowsById.get(childId) ?? {}));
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
      if (!rec.placed) {
        insertOrdered(timelineEl, rec.el, orderOf(stage));
        rec.placed = true;
      }
    }
    const touchedStages = new Set();
    for (const row of rows ?? []) {
      rowsById.set(row.id, row);
      const rec = upsertRow(row, now);
      placeRow(row, rec);
      if (row.stageId) touchedStages.add(row.stageId);
    }
    // A segment's summary follows its rows; touch only its head.
    for (const id of touchedStages) {
      const stage = stagesById.get(id);
      if (stage) upsertStage(stage, now);
    }
    const hasContent = Boolean(turn?.prompt)
      || stagesById.size > 0 || rowsById.size > 0;
    emptyEl.hidden = hasContent;
    if (turn?.prompt) {
      bubbleEl.hidden = false;
      if (userTextEl.textContent !== turn.prompt) {
        userTextEl.textContent = turn.prompt;
      }
      userTimeEl.textContent = turn.startedAt
        ? new Date(turn.startedAt).toLocaleTimeString([], {
          hour: "2-digit", minute: "2-digit" }) : "";
    } else bubbleEl.hidden = true;
    const anyStageRunning = [...stagesById.values()]
      .some((s) => s.status === "running");
    workingEl.hidden = !(turn?.status === "running" && !anyStageRunning);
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
    for (const stage of stagesById.values()) {
      if (stage.status !== "running") continue;
      const rec = stageEls.get(stage.id);
      if (rec) rec.titleEl.textContent = R.stageHeadText(stage, now);
    }
    for (const row of rowsById.values()) {
      if (row.status !== "running" || R.isComment(row)) continue;
      const rec = rowEls.get(row.id);
      const el = rec?.headEl.querySelector(".duration");
      if (el) el.textContent = R.duration(row, now);
    }
    updateTick();
  }

  function reset() {
    turn = null;
    stagesById.clear();
    rowsById.clear();
    childrenOf.clear();
    waiting.clear();
    userChoice.clear();
    for (const map of [stageEls, rowEls]) {
      for (const rec of map.values()) rec.el.remove();
      map.clear();
    }
  }

  function applySnapshot(data) {
    reset();
    turn = data.turn ?? null;
    turnId = turn?.turnId ?? data.turnId ?? null;
    // Snapshot sends stages and rows separately; order rebuilds
    // the timeline, stages first so rows find their segment.
    applyItems(data.stages, []);
    applyItems([], [...(data.rows ?? [])]
      .sort((a, b) => orderOf(a) - orderOf(b)));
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

  function toggle(id, item, upsert) {
    userChoice.set(id, !expandedOf(item));
    const rec = (stageEls.get(id) ?? rowEls.get(id));
    if (rec) rec.sig = null; // re-render this item only
    upsert(item, Date.now());
  }

  app.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-show-turn]");
    if (tab) {
      if (host) host.postMessage({ type: "showTurn", turnId: tab.dataset.showTurn });
      return;
    }
    const stageBtn = event.target.closest("[data-toggle-stage]");
    if (stageBtn && stagesById.has(stageBtn.dataset.toggleStage)) {
      toggle(stageBtn.dataset.toggleStage,
        stagesById.get(stageBtn.dataset.toggleStage), upsertStage);
      return;
    }
    const rowBtn = event.target.closest("[data-toggle-row]");
    if (rowBtn && rowsById.has(rowBtn.dataset.toggleRow)) {
      toggle(rowBtn.dataset.toggleRow,
        rowsById.get(rowBtn.dataset.toggleRow), upsertRow);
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
