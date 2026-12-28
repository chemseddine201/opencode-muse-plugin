// Muse Panel webview: one column of task boxes, Muse sidebar
// model. Every task has its own box; its content lives directly
// under it, inside the box -- timeline (Started, Launched
// subagent..., Completed / Working..., SUBAGENT NN sections with
// nested workers), then the selected item's details (Summary,
// step text, file cards, clock) below the timeline. Clicking a
// task head opens/closes its box; several tasks (2, 3, 4...)
// stack in chronological order without mixing. Running tasks and
// the newest task open by default, older finished ones collapse.
// Rendering is atomic per task: a message names the task and the
// items that changed, and only those elements are touched
// (signatures gate every rewrite). The 1s tick touches only
// duration text of running items.
(function () {
  "use strict";
  const R = window.MusePanelRender;
  const host = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi() : null;
  const app = document.getElementById("app");
  const tasks = new Map(); // turnId -> task record
  let order = []; // turnIds, chronological (host order)
  let tickTimer = null;

  app.innerHTML = `
    <header class="top">
      <span class="top-title">Progress</span>
      <span class="top-count muted" id="top-count"></span>
      <button class="close" id="close" title="Clear"
        aria-label="Clear">\u00d7</button>
    </header>
    <p class="empty" id="empty">Waiting for a Muse turn\u2026</p>
    <main class="tasks" id="tasks"></main>`;
  const $ = (id) => document.getElementById(id);
  const emptyEl = $("empty");
  const tasksEl = $("tasks");
  const countEl = $("top-count");

  function newTask(turnId) {
    const el = document.createElement("section");
    el.className = "task-box";
    el.dataset.turnId = turnId;
    el.innerHTML = `
      <button class="task-head" data-toggle-task=""
        aria-expanded="false">
        <span class="task-chevron">\u25b8</span>
        <span class="badge"></span>
        <span class="task-heading">
          <span class="task-title"></span>
          <span class="task-clock muted"></span>
        </span>
        <span class="task-duration muted"></span>
      </button>
      <div class="task-body" hidden>
        <nav class="side" aria-label="Progress"></nav>
        <div class="detail-pane"></div>
      </div>`;
    const task = {
      turnId, turn: null, title: "",
      stagesById: new Map(), rowsById: new Map(),
      expanded: null, // null: running/newest open, rest collapsed
      expandedSections: null, // null: first two agents open
      selectedId: null, userSelected: false, detailSig: null,
      lastItems: [], itemEls: new Map(), headSig: null,
      el, headEl: el.querySelector(".task-head"),
      chevronEl: el.querySelector(".task-chevron"),
      badgeEl: el.querySelector(".badge"),
      titleEl: el.querySelector(".task-title"),
      clockEl: el.querySelector(".task-clock"),
      durationEl: el.querySelector(".task-duration"),
      bodyEl: el.querySelector(".task-body"),
      sideEl: el.querySelector(".side"),
      detailEl: el.querySelector(".detail-pane"),
    };
    task.headEl.dataset.toggleTask = turnId;
    tasks.set(turnId, task);
    if (!order.includes(turnId)) order.push(turnId);
    return task;
  }

  const statusOf = (task) => task.turn?.status ?? "running";
  const isNewest = (task) => order[order.length - 1] === task.turnId;
  const isExpanded = (task) => task.expanded
    ?? (statusOf(task) === "running" || isNewest(task));

  function renderHead(task) {
    const status = statusOf(task);
    const expanded = isExpanded(task);
    const title = R.turnTitle(task.turn,
      [...task.rowsById.values()], task.title);
    const sig = JSON.stringify([status, title, expanded,
      task.turn?.startedAt ?? null]);
    if (task.headSig === sig) return;
    task.headSig = sig;
    task.el.className = `task-box status-${status}`
      + (expanded ? " open" : " collapsed");
    task.headEl.setAttribute("aria-expanded", String(expanded));
    task.chevronEl.textContent = expanded ? "\u25be" : "\u25b8";
    task.badgeEl.textContent = R.badgeText(task.turn);
    task.badgeEl.className = `badge badge-${status}`;
    task.titleEl.textContent = title;
    task.clockEl.textContent = R.clockText(task.turn);
    task.bodyEl.hidden = !expanded;
  }

  function itemIcon(item) {
    if (item.kind === "section") return item.collapsed ? "\u25b8" : "\u25be";
    if (item.kind === "started") return "\u2022";
    if (item.kind === "working") return "\u25d0";
    return R.STATUS_ICON[item.status] ?? "\u2022";
  }

  function upsertItem(task, item, selected) {
    let rec = task.itemEls.get(item.id);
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
      task.itemEls.set(item.id, rec);
    }
    const sig = R.itemSig(item, selected);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.el.className = `side-item kind-${item.kind} status-${item.status}`
        + (selected ? " selected" : "");
      rec.iconEl.textContent = itemIcon(item);
      rec.iconEl.className = "side-icon spin-"
        + (item.status === "running" && item.kind === "working");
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

  function renderTask(task) {
    renderHead(task);
    if (!isExpanded(task)) return; // collapsed: head only
    const items = R.sidebarItems(task.turn,
      [...task.rowsById.values()], task.expandedSections);
    task.lastItems = items;
    if (!task.userSelected
        || !items.some((i) => i.id === task.selectedId)) {
      const done = items.find((i) => i.kind === "completed");
      const live = [...items].reverse()
        .find((i) => i.status === "running" && i.kind === "step");
      task.selectedId = done?.id ?? live?.id
        ?? items.find((i) => i.kind === "working")?.id
        ?? items[items.length - 1]?.id ?? null;
    }
    const seen = new Set();
    for (const item of items) {
      seen.add(item.id);
      task.sideEl.append(
        upsertItem(task, item, item.id === task.selectedId).el);
    }
    for (const [id, rec] of task.itemEls) {
      if (!seen.has(id)) { rec.el.remove(); task.itemEls.delete(id); }
    }
    const selected = items.find((i) => i.id === task.selectedId)
      ?? null;
    const sig = selected ? R.itemSig(selected, true) : "";
    if (sig !== task.detailSig) {
      task.detailSig = sig;
      task.detailEl.innerHTML = R.detailHtml(selected);
    }
  }

  function render() {
    // Chronological stack: re-appending in order moves each box
    // to its place without rebuilding it.
    for (const turnId of order) {
      const task = tasks.get(turnId);
      if (task) tasksEl.append(task.el);
    }
    for (const task of tasks.values()) renderTask(task);
    emptyEl.hidden = tasks.size > 0;
    const running = [...tasks.values()]
      .filter((t) => statusOf(t) === "running").length;
    const count = tasks.size
      ? `${tasks.size} task${tasks.size === 1 ? "" : "s"}`
        + (running ? ` \u00b7 ${running} running` : "")
      : "";
    if (countEl.textContent !== count) countEl.textContent = count;
    updateDurations();
    updateTick();
  }

  function applyTaskData(task, data) {
    if (data.turn) task.turn = data.turn;
    if (data.title != null) task.title = data.title;
    for (const stage of data.stages ?? []) {
      task.stagesById.set(stage.id, stage);
    }
    for (const row of data.rows ?? []) task.rowsById.set(row.id, row);
  }

  function applySnapshotAll(data) {
    for (const task of tasks.values()) task.el.remove();
    tasks.clear();
    order = [];
    for (const entry of data.tasks ?? []) {
      if (!entry?.turnId) continue;
      applyTaskData(newTask(entry.turnId), entry);
    }
    render();
  }

  function applyDelta(data) {
    if (!data.turnId) return;
    const task = tasks.get(data.turnId) ?? newTask(data.turnId);
    applyTaskData(task, data);
    render();
  }

  function applyOrder(data) {
    const ids = data.turnIds ?? [];
    // Evicted tasks leave the stack; unknown ids arrive by delta.
    for (const [turnId, task] of tasks) {
      if (ids.length && !ids.includes(turnId)) {
        task.el.remove();
        tasks.delete(turnId);
      }
    }
    order = [...ids.filter((id) => tasks.has(id)),
      ...[...tasks.keys()].filter((id) => !ids.includes(id))];
    render();
  }

  function anyRunning() {
    for (const task of tasks.values()) {
      if (statusOf(task) === "running") return true;
    }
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

  // Tick updates only running duration / Working... text.
  function updateDurations() {
    const now = Date.now();
    for (const task of tasks.values()) {
      task.durationEl.textContent = task.turn?.startedAt
        ? R.duration(task.turn, now) : "";
      if (!isExpanded(task)) continue;
      for (const [id, rec] of task.itemEls) {
        if (!id.startsWith("__working")
            && !id.startsWith("working:")) continue;
        if (task.turn?.startedAt) {
          rec.labelEl.textContent = `Working\u2026 ${R.duration(
            { startedAt: task.turn.startedAt }, now)}`;
        }
      }
    }
    updateTick();
  }

  app.addEventListener("click", (event) => {
    if (event.target.closest("#close")) {
      applySnapshotAll({ tasks: [] });
      if (host) host.postMessage({ type: "clear" });
      return;
    }
    const head = event.target.closest("[data-toggle-task]");
    if (head) {
      const task = tasks.get(head.dataset.toggleTask);
      if (task) {
        task.expanded = !isExpanded(task);
        render();
      }
      return;
    }
    const box = event.target.closest(".task-box");
    const task = box ? tasks.get(box.dataset.turnId) : null;
    const itemBtn = event.target.closest("[data-select-item]");
    if (itemBtn && task) {
      task.selectedId = itemBtn.dataset.selectItem;
      task.userSelected = true;
      // A section header toggles its agent open/collapsed and
      // selects it, so its details show under the timeline.
      const item = task.lastItems
        .find((i) => i.id === task.selectedId);
      if (item?.kind === "section") {
        if (task.expandedSections == null) {
          task.expandedSections = new Set(task.lastItems
            .filter((i) => i.kind === "section" && !i.collapsed)
            .map((i) => i.agentId));
        }
        if (task.expandedSections.has(item.agentId)) {
          task.expandedSections.delete(item.agentId);
        } else task.expandedSections.add(item.agentId);
      }
      render();
      return;
    }
    const mdBtn = event.target.closest("[data-md-url]");
    if (mdBtn && host) {
      host.postMessage({ type: "openUrl", url: mdBtn.dataset.mdUrl });
      return;
    }
    if (!host || !task) return;
    const fileBtn = event.target.closest("[data-open-file]");
    if (fileBtn) {
      const row = task.rowsById.get(fileBtn.dataset.openFile);
      const files = row?.specs?.files
        ?? (row?.target?.kind === "file" ? [row.target] : []);
      const f = files[Number(fileBtn.dataset.index)];
      if (f) host.postMessage({ type: "openFile", path: f.path, line: f.line });
      return;
    }
    const urlBtn = event.target.closest("[data-open-url]");
    if (urlBtn) {
      const row = task.rowsById.get(urlBtn.dataset.openUrl);
      if (row?.specs?.url) {
        host.postMessage({ type: "openUrl", url: row.specs.url });
      }
    }
  });

  window.addEventListener("message", (event) => {
    if (event.data?.type === "snapshotAll") applySnapshotAll(event.data);
    else if (event.data?.type === "delta") applyDelta(event.data);
    else if (event.data?.type === "order") applyOrder(event.data);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateDurations();
    else updateTick();
  });

  render();
  if (host) host.postMessage({ type: "ready" });
})();
