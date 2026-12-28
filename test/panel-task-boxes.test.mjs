// Muse Panel webview: one column of task boxes. Several tasks
// stack newest firstly, each box holds its own timeline and
// details under the task, click opens/collapses. Minimal DOM stub
// (no jsdom in this repo) covering what panel.js touches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { panelSourceDir } from "../src/panel-install.js";

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = []; this.parent = null;
    this.className = ""; this.dataset = {}; this.style = {};
    this.attrs = {}; this.hidden = false; this.id = "";
    this._text = ""; this._html = ""; this.listeners = {};
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set innerHTML(html) {
    this._html = html; this.children = []; this._text = "";
    const stack = [this];
    const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      if (m[4] != null) {
        if (m[4].trim()) stack.at(-1)._text += m[4];
        continue;
      }
      if (m[1] === "/") { if (stack.length > 1) stack.pop(); continue; }
      const el = new El(m[2]);
      for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        if (a[1] === "class") el.className = a[2] ?? "";
        else if (a[1] === "id") el.id = a[2] ?? "";
        else if (a[1] === "hidden") el.hidden = true;
        else if (a[1].startsWith("data-")) {
          const key = a[1].slice(5).replace(/-(\w)/g,
            (_, c) => c.toUpperCase());
          el.dataset[key] = a[2] ?? "";
        } else el.attrs[a[1]] = a[2] ?? "";
      }
      stack.at(-1).append(el);
      stack.push(el);
    }
  }
  get innerHTML() { return this._html; }
  append(child) {
    child.remove();
    child.parent = this;
    this.children.push(child);
  }
  remove() {
    if (!this.parent) return;
    const i = this.parent.children.indexOf(this);
    if (i >= 0) this.parent.children.splice(i, 1);
    this.parent = null;
  }
  matches(sel) {
    if (sel.startsWith(".")) {
      return this.className.split(/\s+/).includes(sel.slice(1));
    }
    if (sel.startsWith("#")) return this.id === sel.slice(1);
    const data = sel.match(/^\[data-([\w-]+)\]$/);
    if (data) {
      const key = data[1].replace(/-(\w)/g, (_, c) => c.toUpperCase());
      return key in this.dataset;
    }
    return this.tagName === sel.toUpperCase();
  }
  querySelector(sel) {
    for (const child of this.children) {
      if (child.matches(sel)) return child;
      const found = child.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
  closest(sel) {
    let el = this;
    while (el) {
      if (el.matches?.(sel)) return el;
      el = el.parent;
    }
    return null;
  }
  setAttribute(name, value) { this.attrs[name] = value; }
  getAttribute(name) { return this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
}

function loadPanel() {
  const app = new El("div");
  app.id = "app";
  const document = {
    hidden: false,
    createElement: (tag) => new El(tag),
    getElementById: (id) => (id === "app" ? app
      : app.querySelector("#" + id)),
    addEventListener: () => {},
  };
  const win = { listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; } };
  const ctx = { window: win, document, console,
    setInterval: () => 1, clearInterval: () => {} };
  for (const file of ["panel-markdown.js", "panel-calls.js", "panel-render.js"]) {
    vm.runInNewContext(readFileSync(join(panelSourceDir(),
      "media", file), "utf8"), ctx);
  }
  vm.runInNewContext(readFileSync(join(panelSourceDir(),
    "media", "panel.js"), "utf8"), ctx);
  const send = (data) => win.listeners.message({ data });
  const click = (el) => app.listeners.click({ target: el });
  return { app, send, click };
}

const task = (n, status) => ({
  turnId: `t${n}`, title: `Task ${n} title`,
  turn: { status, prompt: `Do task ${n}`, startedAt: n * 10000,
    endedAt: status === "done" ? n * 10000 + 5000 : null },
  stages: [],
  rows: [
    { id: `a${n}`, type: "subagent", agent: `worker-${n}`,
      task: `work on task ${n}`, status, order: 2,
      startedAt: n * 10000 + 1000, title: `Subagent: worker-${n}` },
    { id: `s${n}`, type: "view_file", agent: `worker-${n}`,
      parentId: `a${n}`, status, order: 3,
      startedAt: n * 10000 + 2000, title: `Read file-${n}.js` },
    ...(status === "done" ? [{ id: `f${n}`, entry: "final",
      type: "generic", agent: "main", status: "done", order: 4,
      startedAt: n * 10000 + 4000, title: "Final report",
      detail: `Summary of task ${n}.` }] : []),
  ],
});

test("webview: four task boxes, content inside, click toggles", () => {
  const { app, send, click } = loadPanel();
  send({ type: "snapshotAll", tasks: [
    task(1, "done"), task(2, "done"),
    task(3, "running"), task(4, "done"),
  ] });
  const boxes = () => app.querySelector(".tasks").children;
  assert.deepEqual(boxes().map((b) => b.dataset.turnId),
    ["t4", "t3", "t2", "t1"], "newest first stack, one column");
  const [b4, b3, b2, b1] = boxes(); // newest on top
  // Running + newest open by default, older finished collapsed.
  assert.equal(b1.querySelector(".task-body").hidden, true);
  assert.equal(b2.querySelector(".task-body").hidden, true);
  assert.equal(b3.querySelector(".task-body").hidden, false);
  assert.equal(b4.querySelector(".task-body").hidden, false);
  assert.match(b4.querySelector(".status-dot").className, /dot-done/);
  assert.equal(b4.querySelector(".status-dot").title, "Complete");
  assert.match(b3.querySelector(".status-dot").className, /dot-running/);
  assert.equal(b3.querySelector(".status-dot").title, "In Progress");
  assert.equal(b3.querySelector(".task-cancel").hidden, false,
    "running task offers cancel");
  assert.equal(b4.querySelector(".task-cancel").hidden, true);
  assert.ok(b4.querySelector(".task-delete"), "delete per message");
  // Content lives inside its own box, never another task's.
  assert.match(b4.querySelector(".side").textContent,
    /SUBAGENT 01/);
  assert.match(b4.querySelector(".side").textContent,
    /Read file-4\.js/);
  assert.doesNotMatch(b4.querySelector(".side").textContent,
    /file-3/);
  assert.equal(b4.querySelector(".detail-pane"), null,
    "no separate detail pane");
  assert.match(b4.querySelector(".side").textContent,
    /Summary of task 4/, "Completed detail inline under Completed");
  // Prompt sent and final response are clearly visible by
  // default; each still collapses/uncollapses by itself.
  const wraps4 = b4.querySelector(".side").children;
  const started4 = wraps4.find((w) =>
    w.querySelector(".side-label")?.textContent === "Prompt sent");
  assert.ok(started4, "Prompt sent item exists");
  assert.equal(started4.querySelector(".item-detail").hidden, false);
  assert.match(started4.querySelector(".item-detail").innerHTML,
    /Prompt sent/);
  assert.match(started4.querySelector(".item-detail").innerHTML,
    /Do task 4/, "sent prompt directly under Prompt sent");
  const completed4 = wraps4.find((w) =>
    /Final response/.test(
      w.querySelector(".side-label")?.textContent ?? ""));
  assert.ok(completed4, "Final response item exists");
  assert.equal(completed4.querySelector(".item-detail").hidden, false);
  assert.match(completed4.querySelector(".item-detail").innerHTML,
    /Final response/);
  click(started4.querySelector(".side-item"));
  assert.equal(started4.querySelector(".item-detail").hidden, true);
  assert.doesNotMatch(b4.querySelector(".side").textContent,
    /Do task 4/);
  click(started4.querySelector(".side-item"));
  assert.equal(started4.querySelector(".item-detail").hidden, false);
  assert.equal(started4.querySelector(".side-item")
    .getAttribute("aria-expanded"), "true");
  // A finished step starts collapsed; click opens it inline.
  const step4 = wraps4.find((w) =>
    /Read file-4/.test(w.querySelector(".side-label")?.textContent ?? ""));
  assert.equal(step4.querySelector(".item-detail").hidden, true);
  click(step4.querySelector(".side-item"));
  assert.equal(step4.querySelector(".item-detail").hidden, false);
  // Working... on the running task starts open, click collapses.
  const working3 = b3.querySelector(".side").children.find((w) =>
    /^Working/.test(w.querySelector(".side-label")?.textContent ?? ""));
  assert.ok(working3, "Working item exists");
  assert.equal(working3.querySelector(".item-detail").hidden, false);
  click(working3.querySelector(".side-item"));
  assert.equal(working3.querySelector(".item-detail").hidden, true);
  // Click a collapsed head: box opens with its own content.
  click(b1.querySelector(".task-toggle"));
  assert.equal(b1.querySelector(".task-body").hidden, false);
  assert.equal(b1.querySelector(".task-toggle")
    .getAttribute("aria-expanded"), "true");
  assert.match(b1.querySelector(".side").textContent,
    /Read file-1\.js/);
  assert.match(b1.querySelector(".side").textContent,
    /Summary of task 1/);
  // Click again: collapses, others untouched.
  click(b1.querySelector(".task-toggle"));
  assert.equal(b1.querySelector(".task-body").hidden, true);
  assert.equal(b4.querySelector(".task-body").hidden, false);
  // A delta for t2 updates only t2.
  send({ type: "delta", turnId: "t2", title: "Task 2 renamed",
    turn: null, stages: [], rows: [] });
  assert.match(b2.querySelector(".task-title").textContent,
    /Task 2 renamed/);
  assert.match(b1.querySelector(".task-title").textContent,
    /work on task 1|Task 1/);
  // Long top title: truncated for display, full text in tooltip.
  const longTitle = "Long task title ".repeat(10).trim();
  send({ type: "delta", turnId: "t2", title: longTitle,
    turn: null, stages: [], rows: [] });
  const titleEl = b2.querySelector(".task-title");
  assert.equal(titleEl.textContent.length, 110);
  assert.ok(titleEl.textContent.endsWith("\u2026"));
  assert.equal(titleEl.title, longTitle,
    "hover tooltip carries the full title");
  // Order message evicts a box from the stack.
  send({ type: "order", turnIds: ["t4", "t3", "t2"] });
  assert.deepEqual(boxes().map((b) => b.dataset.turnId),
    ["t2", "t3", "t4"]);
});
