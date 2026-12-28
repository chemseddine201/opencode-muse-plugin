// Muse Panel 0.7.0 host: every event applied once (live channel and
// file both bring it), and a second running chat becomes a tab
// instead of taking the view away.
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
    Uri: { joinPath: (...x) => x.join("/") }, version: "1.107.0",
  };
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === "vscode" ? fake : orig.call(this, req, ...rest);
  };
  try {
    return require(join(panelSourceDir(), "extension.js"));
  } finally { Module._load = orig; }
}

test("panel host: each event applied once, a second running chat becomes a tab", () => {
  const ext = loadHost();
  const posted = [];
  const p = Object.create(ext._test.PanelProvider.prototype);
  Object.assign(p, { turns: new Map(), state: ext._test.createState(), pinned: false,
    eids: new Set(), turnsSig: "", dirty: new Set(), sent: new Map(), sentTurnId: null,
    views: new Set([{ webview: { postMessage: (m) => posted.push(m) } }]) });
  const ev = (turnId, n, extra) => ({ v: 1, eid: `${turnId}:${n}`, turnId, ...extra });
  p.ingest(ev("t1", 1, { kind: "turn", status: "running", startedAt: 1 }));
  p.ingest(ev("t1", 2, { kind: "row", id: "row-1", title: "A", status: "running" }));
  p.ingest(ev("t1", 2, { kind: "row", id: "row-1", title: "A", status: "running" })); // file copy
  p.flush();
  assert.equal(p.state.turnId, "t1");
  p.ingest(ev("t2", 1, { kind: "turn", status: "running", startedAt: 2 }));
  p.flush();
  assert.equal(p.state.turnId, "t1", "the running chat stays shown");
  const tabs = posted.filter((m) => m.type === "turns").at(-1);
  assert.deepEqual(tabs.turns.map((t) => t.turnId), ["t1", "t2"]);
  p.onMessage({ type: "showTurn", turnId: "t2" });
  assert.equal(p.state.turnId, "t2");
  const rowsPosted = posted.filter((m) => m.rows).flatMap((m) => m.rows)
    .filter((r) => r.id === "row-1");
  assert.equal(rowsPosted.length, 1, "duplicate (live + file) applied once");
});

test("panel host: finished chats do not pile up as Working tabs", () => {
  const ext = loadHost();
  const posted = [];
  const p = Object.create(ext._test.PanelProvider.prototype);
  Object.assign(p, { turns: new Map(), state: ext._test.createState(), pinned: false,
    eids: new Set(), turnsSig: "", dirty: new Set(), sent: new Map(), sentTurnId: null,
    views: new Set([{ webview: { postMessage: (m) => posted.push(m) } }]) });
  const ev = (turnId, n, extra) => ({ v: 1, eid: `${turnId}:${n}`, turnId, ...extra });
  // Shown chat stays running (oldest); 30 more chats come and finish.
  p.ingest(ev("shown", 1, { kind: "turn", status: "running", startedAt: 1 }));
  p.ingest(ev("shown", 2, { kind: "stage", id: "s1", title: "Working", status: "running" }));
  p.ingest(ev("shown", 3, { kind: "stage", id: "s2", title: "Fix the tabs pile-up", status: "running" }));
  for (let i = 0; i < 30; i++) {
    const id = "old-" + i;
    p.ingest(ev(id, 1, { kind: "turn", status: "running", startedAt: 10 + i }));
    p.ingest(ev(id, 2, { kind: "stage", id: "s1", title: "Working", status: "done" }));
    p.ingest(ev(id, 3, { kind: "turn", status: "done", endedAt: 20 + i }));
  }
  assert.ok(p.turns.size <= 6, "turns capped, got " + p.turns.size);
  p.flush();
  const tabs = posted.filter((m) => m.type === "turns").at(-1).turns;
  assert.ok(tabs.length <= 3, "only shown + newest finished (+running), got " + tabs.length);
  assert.equal(tabs.find((t) => t.turnId === "shown").title, "Fix the tabs pile-up",
    "tab carries the real task name, not Working");
  assert.ok(!tabs.some((t) => /^(muse is working|working)$/i.test(t.title)),
    "no generic Working tab titles");
});
