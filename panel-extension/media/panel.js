// Muse Panel webview: one column of task boxes. Every task has
// its own box; its content lives directly under it, inside the
// box -- a timeline (Started, Launched subagent..., steps,
// Completed / Working..., SUBAGENT NN sections with nested
// workers). EVERY timeline item is collapsible by itself:
// clicking Started / Working... / any step opens its details
// directly under that item, inline (Summary, Markdown text, file
// cards, clock); clicking again closes it. No side pane, no
// separate detail column. Clicking a task head opens/closes its
// box; several tasks (2, 3, 4...) stack in chronological order
// without mixing. Running tasks and the newest task open by
// default, older finished ones collapse.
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
      <button class="close clear-all" id="close"
        title="Clear all tasks" aria-label="Clear all tasks">Clear all</button>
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
      <div class="task-head">
        <button class="task-toggle" data-toggle-task=""
          aria-expanded="false">
          <span class="task-chevron">\u25b8</span>
          <span class="status-dot" role="img"></span>
          <span class="task-heading">
            <span class="task-title"></span>
            <span class="task-clock muted"></span>
          </span>
          <span class="task-duration muted"></span>
        </button>
        <button class="task-action task-cancel" data-cancel-task=""
          title="Cancel this task" aria-label="Cancel this task"
          hidden>\u2298</button>
        <button class="task-action task-delete" data-delete-task=""
          title="Delete this message" aria-label="Delete this message">\u2715</button>
      </div>
      <div class="task-body" hidden>
        <nav class="side" aria-label="Progress"></nav>
      </div>`;
    const task = {
      turnId, turn: null, title: "",
      stagesById: new Map(), rowsById: new Map(),
      expanded: null, // null: running/newest open, rest collapsed
      expandedSections: null, // null: first two agents open
      openItems: new Map(), // itemId -> user open/closed override
      lastItems: [], itemEls: new Map(), headSig: null,
      el, headEl: el.querySelector(".task-toggle"),
      chevronEl: el.querySelector(".task-chevron"),
      badgeEl: el.querySelector(".status-dot"),
      cancelEl: el.querySelector(".task-cancel"),
      deleteEl: el.querySelector(".task-delete"),
      titleEl: el.querySelector(".task-title"),
      clockEl: el.querySelector(".task-clock"),
      durationEl: el.querySelector(".task-duration"),
      bodyEl: el.querySelector(".task-body"),
      sideEl: el.querySelector(".side"),
    };
    task.headEl.dataset.toggleTask = turnId;
    task.cancelEl.dataset.cancelTask = turnId;
    task.deleteEl.dataset.deleteTask = turnId;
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
    task.badgeEl.textContent = "";
    task.badgeEl.className = `status-dot dot-${status}`;
    task.badgeEl.title = R.badgeText(task.turn);
    task.badgeEl.setAttribute("aria-label", R.badgeText(task.turn));
    task.cancelEl.hidden = status !== "running";
    const shownTitle = R.truncateTitle(title);
    task.titleEl.textContent = shownTitle;
    // Full title on hover when the top title was truncated.
    task.titleEl.title = shownTitle !== title ? title : "";
    task.titleEl.setAttribute("aria-label", title);
    task.clockEl.textContent = R.dateClockText(task.turn);
    task.bodyEl.hidden = !expanded;
  }

  function itemIcon(item) {
    if (item.kind === "section") return item.collapsed ? "\u25b8" : "\u25be";
    if (item.kind === "started") return "\u2022";
    if (item.kind === "working") return "\u25d0";
    return R.STATUS_ICON[item.status] ?? "\u2022";
  }

  // Is this item's inline detail open? User override wins;
  // otherwise Prompt sent / Completed (final response) /
  // Working... / a running step start open so the sent prompt
  // and the final response are always clearly visible, a
  // SUBAGENT section follows its children, and everything else
  // (finished steps, launches) starts collapsed until clicked.
  function isItemOpen(task, item) {
    if (item.kind === "section") return !item.collapsed;
    if (task.openItems.has(item.id)) return task.openItems.get(item.id);
    return item.kind === "started" || item.kind === "completed"
      || item.kind === "working" || item.status === "running";
  }

  function upsertItem(task, item) {
    let rec = task.itemEls.get(item.id);
    if (!rec) {
      const el = document.createElement("div");
      el.className = "side-item-wrap";
      const safeId = String(item.id).replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;").replace(/</g, "&lt;");
      el.innerHTML = `<button class="side-item" data-select-item="${safeId}"
          aria-expanded="false">
          <span class="side-icon"></span>
          <span class="side-label"></span>
          <span class="side-clock muted"></span>
          <span class="side-caret muted"></span>
        </button>
        <div class="item-detail" hidden></div>`;
      rec = { el, sig: null,
        headEl: el.querySelector(".side-item"),
        iconEl: el.querySelector(".side-icon"),
        labelEl: el.querySelector(".side-label"),
        clockEl: el.querySelector(".side-clock"),
        caretEl: el.querySelector(".side-caret"),
        detailEl: el.querySelector(".item-detail") };
      task.itemEls.set(item.id, rec);
    }
    const open = isItemOpen(task, item);
    const sig = R.itemSig(item, open);
    if (rec.sig !== sig) {
      rec.sig = sig;
      rec.headEl.className = `side-item kind-${item.kind} status-${item.status}`
        + (open ? " open" : "");
      rec.headEl.setAttribute("aria-expanded", String(open));
      rec.iconEl.textContent = itemIcon(item);
      rec.iconEl.className = "side-icon spin-"
        + (item.status === "running" && item.kind === "working");
      rec.labelEl.textContent = item.label;
      rec.clockEl.textContent = R.clockText(item);
      rec.caretEl.textContent = open ? "\u25be" : "\u25b8";
      // Hierarchy indent; capped visually so deep nesting keeps
      // the label readable, depth itself is unlimited.
      const indent = Math.min(item.depth ?? 0, 6) * 10;
      rec.el.style.marginLeft = `${indent}px`;
      rec.el.style.width = `calc(100% - ${indent}px)`;
      // Detail directly under this item, inline. Closed items
      // hold no detail markup at all.
      rec.detailEl.hidden = !open;
      rec.detailEl.innerHTML = open
        ? R.detailHtml(item, { inline: true }) : "";
    }
    return rec;
  }

  function renderTask(task) {
    renderHead(task);
    if (!isExpanded(task)) return; // collapsed: head only
    const items = R.sidebarItems(task.turn,
      [...task.rowsById.values()], task.expandedSections);
    task.lastItems = items;
    const seen = new Set();
    for (const item of items) {
      seen.add(item.id);
      task.sideEl.append(upsertItem(task, item).el);
    }
    for (const [id, rec] of task.itemEls) {
      if (!seen.has(id)) { rec.el.remove(); task.itemEls.delete(id); }
    }
  }

  function render() {
    // Newest task on top (owner decision): re-appending in
    // reverse order moves each box without rebuilding it. The
    // timeline inside a task stays chronological.
    for (const turnId of [...order].reverse()) {
      const task = tasks.get(turnId);
      if (task) tasksEl.append(task.el);
    }
    for (const task of tasks.values()) renderTask(task);
    emptyEl.hidden = tasks.size > 0;
    const running = [...tasks.values()]
      .filter((t) => statusOf(t) === "running").length;
    const count = tasks.size
      ? `${tasks.size} main task${tasks.size === 1 ? "" : "s"}`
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
      if (!ids.includes(turnId)) {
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
      // Confirmable, never auto-executed: the host shows a
      // modal first; nothing clears until it is confirmed.
      if (host) host.postMessage({ type: "clear" });
      return;
    }
    const cancelBtn = event.target.closest("[data-cancel-task]");
    if (cancelBtn && host) {
      // Host confirms in a modal before canceling; the button
      // stays usable if the dialog is dismissed.
      host.postMessage({ type: "cancelTask",
        turnId: cancelBtn.dataset.cancelTask });
      return;
    }
    const deleteBtn = event.target.closest("[data-delete-task]");
    if (deleteBtn && host) {
      // No optimistic removal: host confirms in a modal first,
      // then its snapshot removes the box.
      host.postMessage({ type: "deleteTask",
        turnId: deleteBtn.dataset.deleteTask });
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
      // Every item collapses/uncollapses by itself: its detail
      // opens directly under it, inline. A SUBAGENT section
      // header toggles its children with it.
      const item = task.lastItems
        .find((i) => i.id === itemBtn.dataset.selectItem);
      if (item?.kind === "section") {
        if (task.expandedSections == null) {
          task.expandedSections = new Set(task.lastItems
            .filter((i) => i.kind === "section" && !i.collapsed)
            .map((i) => i.agentId));
        }
        if (task.expandedSections.has(item.agentId)) {
          task.expandedSections.delete(item.agentId);
        } else task.expandedSections.add(item.agentId);
      } else if (item) {
        task.openItems.set(item.id, !isItemOpen(task, item));
      }
      render();
      return;
    }
    const mdBtn = event.target.closest("[data-md-url]");
    if (mdBtn && host) {
      host.postMessage({ type: "openUrl", url: mdBtn.dataset.mdUrl });
      return;
    }
    const mdFile = event.target.closest("[data-md-file]");
    if (mdFile && host) {
      host.postMessage({ type: "openFile",
        path: mdFile.dataset.mdFile,
        line: Number(mdFile.dataset.mdLine) || undefined });
      return;
    }
    const pathBtn = event.target.closest("[data-open-file-path]");
    if (pathBtn && host) {
      host.postMessage({ type: "openFile",
        path: pathBtn.dataset.openFilePath,
        line: Number(pathBtn.dataset.openLine) || undefined });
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
