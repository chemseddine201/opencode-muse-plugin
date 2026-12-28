// Muse Panel host: every event applied once (live channel and
// file both bring it), and several tasks stack as their own boxes
// in chronological order, each delta scoped to its own task.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { panelSourceDir } from "../src/panel-install.js";

const tmp = () => mkdtempSync(join(tmpdir(), "panel-live-"));

function loadHost() {
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const fake = {
    workspace: { getConfiguration: () => ({ get: () => join(tmp(), "none.ndjson") }) },
    Uri: { joinPath: (...x) => x.join("/"), file: (p) => p },
    version: "1.107.0",
  };
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === "vscode" ? fake : orig.call(this, req, ...rest);
  };
  try {
    return require(join(panelSourceDir(), "extension.js"));
  } finally { Module._load = orig; }
}

function provider(ext, posted) {
  const p = Object.create(ext._test.PanelProvider.prototype);
  Object.assign(p, { turns: new Map(), eids: new Set(), orderSig: "",
    dirty: new Map(), sent: new Map(), seq: 0, turnGroup: new Map(),
    lastLegacyGroup: null,
    panelState: { clearedAt: 0, clearedTurnIds: [], deleted: {} },
    views: new Set([{ webview: { postMessage: (m) => posted.push(m) } }]) });
  return p;
}
const ev = (turnId, n, extra) =>
  ({ v: 1, eid: `${turnId}:${n}`, turnId, ...extra });

test("panel host: four tasks, chronological boxes, scoped deltas", () => {
  const ext = loadHost();
  const posted = [];
  const p = provider(ext, posted);
  for (let i = 1; i <= 4; i++) {
    p.ingest(ev(`t${i}`, 1, { kind: "turn", status: "running",
      startedAt: i * 1000, prompt: `Task ${i}` }));
    p.ingest(ev(`t${i}`, 2, { kind: "row", id: `row-${i}`,
      title: `Step of task ${i}`, status: "running",
      startedAt: i * 1000 + 1 }));
    p.ingest(ev(`t${i}`, 2, { kind: "row", id: `row-${i}`,
      title: `Step of task ${i}`, status: "running" })); // file copy
    if (i < 4) {
      p.ingest(ev(`t${i}`, 3, { kind: "turn", status: "done",
        startedAt: i * 1000, endedAt: i * 1000 + 500 }));
    }
    p.flush();
  }
  const order = posted.filter((m) => m.type === "order").at(-1);
  assert.deepEqual(order.turnIds, ["t1", "t2", "t3", "t4"],
    "tasks stack in chronological order");
  const deltas = posted.filter((m) => m.type === "delta");
  for (const d of deltas) {
    for (const row of d.rows) {
      assert.equal(row.id, `${d.turnId}:row-${d.turnId.slice(1)}`,
        "a delta never carries another task's rows");
    }
  }
  const rowsPosted = deltas.flatMap((m) => m.rows);
  assert.equal(rowsPosted.length, 4,
    "duplicate (live + file) applied once per task");
  // A fresh view gets every box at once, in order.
  const snap = [];
  p.postSnapshot({ webview: { postMessage: (m) => snap.push(m) } });
  assert.equal(snap[0].type, "snapshotAll");
  assert.deepEqual(snap[0].tasks.map((t) => t.turnId),
    ["t1", "t2", "t3", "t4"]);
  assert.equal(snap[0].tasks[3].rows[0].title, "Step of task 4");
});

test("panel host: box title is the real task name, cap evicts finished", () => {
  const ext = loadHost();
  const posted = [];
  const p = provider(ext, posted);
  p.ingest(ev("shown", 1, { kind: "turn", status: "running",
    startedAt: 1 }));
  p.ingest(ev("shown", 2, { kind: "stage", id: "s1",
    title: "Working", status: "running" }));
  p.ingest(ev("shown", 3, { kind: "stage", id: "s2",
    title: "Fix the task boxes", status: "running" }));
  for (let i = 0; i < 30; i++) {
    const id = "old-" + i;
    p.ingest(ev(id, 1, { kind: "turn", status: "running",
      startedAt: 10 + i }));
    p.ingest(ev(id, 2, { kind: "turn", status: "done",
      startedAt: 10 + i, endedAt: 20 + i }));
  }
  assert.ok(p.turns.size <= 20, "boxes capped, got " + p.turns.size);
  assert.ok(p.turns.has("shown"),
    "the running task is never evicted under the user");
  p.flush();
  const order = posted.filter((m) => m.type === "order").at(-1);
  assert.equal(order.turnIds[0], "shown");
  assert.ok(order.turnIds.length <= 20);
  const delta = posted.filter((m) => m.type === "delta"
    && m.turnId === "shown").at(-1);
  assert.equal(delta.title, "Fix the task boxes",
    "box carries the real task name, not Working");
});
