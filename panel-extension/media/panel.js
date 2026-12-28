// Muse Panel webview: the Muse sidebar popup, copied as a model.
// Header (badge + task title + X), left vertical timeline
// (Started, Launched subagent..., Completed / Working..., then
// SUBAGENT NN sections with each worker's real steps), right
// detail pane for the selected item (Summary / step title, text,
// file cards, clock under the element). Same design and message
// rendering as the sidebar; only details the source sent.
// Rendering is atomic: the skeleton is built once; a message names
// the items that changed and only those elements are touched
// (rowSig / stageSig signatures gate every rewrite). The 1s tick
// touches only duration text of running items.
(function () {
  "use strict";
  const R = window.MusePanelRender;
  const host = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  let turn = null;
  let turnId = null;
  let tabTitle = "";
  const stagesById = new Map();
  const rowsById = new Map();
  const itemEls = new Map(); // item id -> { el, sig }
  let expandedSections = null; // null: first two open
  let lastItems = [];
  let selectedId = null;
  let userSelected = false;
  let detailSig = null;
  let tickTimer = null;

  // Static skeleton, built exactly once.
  app.innerHTML = `
    <div class="turns" id="turns" hidden></div>
    <header class="head" id="head" hidden>
      <span class="badge" id="badge"></span>
      <div class="head-row">
        <h1 class="task-title" id="task-title"></h1>
        <button class="close" id="close" title="Clear" aria-label="Clear">\u00d7</button>
      </div>
    </header>
    <p class="empty" id="empty">Waiting for a Muse turn\u2026</p>
    <div class="layout" id="layout" hidden>
      <nav class="side" id="side" aria-label="Progress"></nav>
      <main class="detail-pane" id="detail-pane"></main>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const emptyEl = $("empty");
  const headEl = $("head");
  const badgeEl = $("badge");
  const titleEl = $("task-title");
  const layoutEl = $("layout");
  const sideEl = $("side");
  const detailEl = $("detail-pane");
  const turnsEl = $("turns");
  const tabEls = new Map();

  function updateTurns(list, shown) {
    const ids = new Set();
    let items = Array.isArray(list) ? list : [];
    if (items.length > 6) {
      const shownTab = items.find((t) => t.turnId === shown);
      items = items.slice(-6);
      if (shownTab && !items.includes(shownTab)) items[0] = shownTab;
    }
    for (const t of items) {
      ids.add(t.turnId);
      if (t.turnId === shown) tabTitle = t.title ?? "";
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
        rec.el.textContent = t.title;
      }
    }
    for (const [id, rec] of tabEls) {
      if (!ids.has(id)) { rec.el.remove(); tabEls.delete(id); }
    }
    turnsEl.hidden = tabEls.size < 2;
    renderHead();
  }

  const stageSigOf = (stage) => R.stageSig(stage, false, "");
  const rowSigOf = (row) => R.rowSig(row, false);

  function renderHead() {
    const rows = [...rowsById.values()];
    const has = Boolean(turn) || rows.length > 0;
    headEl.hidden = !has;
    layoutEl.hidden = !has;
    emptyEl.hidden = has;
    if (!has) return;
    const badge = R.badgeText(turn);
    if (badgeEl.textContent !== badge) badgeEl.textContent = badge;
    badgeEl.className = `badge badge-${turn?.status ?? "running"}`;
    const title = R.turnTitle(turn, rows, tabTitle);
    if (titleEl.textContent !== title) titleEl.textContent = title;
  }

  function itemIcon(item) {
    if (item.kind === "section") return item.collapsed ? "\u25b8" : "\u25be";
    if (item.kind === "started") return "\u2022";
    if (item.kind === "working") return "\u25d0";
    return R.STATUS_ICON[item.status] ?? "\u2022";
  }

  function upsertItem(item, selected) {
    let rec = itemEls.get(item.id);
    if (!rec) {
      const el = document.createElement("button");
      el.className = "side-item";
      el.dataset.selectItem = item.id;
      el.innerHTML = `<span class="side-icon"></span>`
        + `<span class="side-label"></span>`
        + `<span class="side-clock muted"></span>`;
      rec = { el, sig: null,
        iconEl: el.querySelector(".side-icon"),
        labelEl: el.querySelector(".side-label"),
        clockEl: el.querySelector(".side-clock") };
      itemEls.set(item.id, rec);
    }
    const sig = R.itemSig(item, selected);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `side-item kind-${item.kind} status-${item.status}`
        + (selected ? " selected" : "");
      rec.iconEl.textContent = itemIcon(item);
      rec.iconEl.className = `side-icon spin-${item.status === "running"
        && item.kind === "working"}`;
      rec.labelEl.textContent = item.label;
      rec.clockEl.textContent = R.clockText(item);
      // Hierarchy indent; capped visually so deep nesting keeps
      // the label readable, depth itself is unlimited.
      const indent = Math.min(item.depth ?? 0, 8) * 14;
      rec.el.style.marginLeft = `${indent}px`;
      rec.el.style.width = `calc(100% - ${indent}px)`;
    }
    return rec;
  }

  function render() {
    renderHead();
    const items = R.sidebarItems(turn, [...rowsById.values()],
      expandedSections);
    lastItems = items;
    if (!userSelected || !items.some((i) => i.id === selectedId)) {
      const done = items.find((i) => i.kind === "completed");
      const live = [...items].reverse()
        .find((i) => i.status === "running" && i.kind === "step");
      selectedId = done?.id ?? live?.id
        ?? items.find((i) => i.kind === "working")?.id
        ?? items[items.length - 1]?.id ?? null;
    }
    const seen = new Set();
    for (const item of items) {
      seen.add(item.id);
      sideEl.append(upsertItem(item, item.id === selectedId).el);
    }
    for (const [id, rec] of itemEls) {
      if (!seen.has(id)) { rec.el.remove(); itemEls.delete(id); }
    }
    const selected = items.find((i) => i.id === selectedId) ?? null;
    const sig = selected ? R.itemSig(selected, true) : "";
    if (sig !== detailSig) {
      detailSig = sig;
      detailEl.innerHTML = R.detailHtml(selected);
    }
    updateTick();
  }

  function applyItems(stages, rows) {
    for (const stage of stages ?? []) {
      if (stageSigOf(stage) !== stageSigOf(stagesById.get(stage.id) ?? {})) {
        stagesById.set(stage.id, stage);
      }
    }
    for (const row of rows ?? []) {
      if (rowSigOf(row) !== rowSigOf(rowsById.get(row.id) ?? {})) {
        rowsById.set(row.id, row);
      }
    }
    render();
  }

  function anyRunning() {
    if (turn?.status === "running") return true;
    for (const r of rowsById.values()) if (r.status === "running") return true;
    return false;
  }

  function updateTick() {
    const want = anyRunning() && !document.hidden;
    if (want && !tickTimer) {
      tickTimer = setInterval(updateDurations, 1000);
    } else if (!want && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  // Tick updates only the Working... elapsed text, nothing else.
  function updateDurations() {
    const now = Date.now();
    for (const [id, rec] of itemEls) {
      if (!id.startsWith("__working") && !id.startsWith("working:")) continue;
      const started = turn?.startedAt;
      if (started) {
        rec.labelEl.textContent = `Working\u2026 ${R.duration(
          { startedAt: started }, now)}`;
      }
    }
    updateTick();
  }

  function reset() {
    turn = null;
    tabTitle = "";
    stagesById.clear();
    rowsById.clear();
    selectedId = null;
    userSelected = false;
    detailSig = null;
    for (const rec of itemEls.values()) rec.el.remove();
    itemEls.clear();
    expandedSections = null;
    lastItems = [];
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

  app.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-show-turn]");
    if (tab) {
      if (host) host.postMessage({ type: "showTurn", turnId: tab.dataset.showTurn });
      return;
    }
    if (event.target.closest("#close")) {
      reset();
      render();
      if (host) host.postMessage({ type: "clear" });
      return;
    }
    const itemBtn = event.target.closest("[data-select-item]");
    if (itemBtn) {
      selectedId = itemBtn.dataset.selectItem;
      userSelected = true;
      // A section header toggles its agent open/collapsed and
      // selects it, so its details show on the right either way.
      const item = lastItems.find((i) => i.id === selectedId);
      if (item?.kind === "section") {
        if (expandedSections == null) {
          expandedSections = new Set(lastItems
            .filter((i) => i.kind === "section" && !i.collapsed)
            .map((i) => i.agentId));
        }
        if (expandedSections.has(item.agentId)) {
          expandedSections.delete(item.agentId);
        } else expandedSections.add(item.agentId);
      }
      render();
      return;
    }
    if (!host) return;
    const fileBtn = event.target.closest("[data-open-file]");
    if (fileBtn) {
      const row = rowsById.get(fileBtn.dataset.openFile);
      const files = row?.specs?.files
        ?? (row?.target?.kind === "file" ? [row.target] : []);
      const f = files[Number(fileBtn.dataset.index)];
      if (f) host.postMessage({ type: "openFile", path: f.path, line: f.line });
      return;
    }
    const urlBtn = event.target.closest("[data-open-url]");
    if (urlBtn) {
      const row = rowsById.get(urlBtn.dataset.openUrl);
      if (row?.specs?.url) host.postMessage({ type: "openUrl", url: row.specs.url });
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

  render();
  if (host) host.postMessage({ type: "ready" });
})();
