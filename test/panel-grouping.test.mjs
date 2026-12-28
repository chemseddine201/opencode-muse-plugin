// Panel 0.8.8: one main task per editor chat. One user message
// whose tool loop runs twenty plugin turns is ONE box with the
// sub-turns under it; a later "continue" in the same chat joins
// the same main task. Delete/clear are remembered across
// reloads; cancel aborts the real running turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";
import { createPanelTurn, groupIdFor } from "../src/panel-bus.js";
import { cancelTurn, linkAbort, registerTurn }
  from "../src/turn-registry.js";
import { panelSourceDir } from "../src/panel-install.js";

function loadExtension(eventsFile, confirmChoice) {
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const fake = { workspace: {
      getConfiguration: () => ({ get: () => eventsFile }) },
    window: { showWarningMessage: async () => confirmChoice } };
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === "vscode" ? fake : orig.call(this, req, ...rest);
  };
  try {
    delete require.cache[join(panelSourceDir(), "extension.js")];
    return require(join(panelSourceDir(), "extension.js"));
  } finally { Module._load = orig; }
}

const ev = (kind, turnId, extra = {}) => ({ v: 1, kind, turnId,
  eid: `${turnId}:${Math.random()}`, at: Date.now(), ...extra });

test("groupId: same chat one group, other chat another", () => {
  assert.equal(groupIdFor({ threadId: "abc" }),
    groupIdFor({ threadId: "abc" }));
  assert.notEqual(groupIdFor({ threadId: "abc" }),
    groupIdFor({ threadId: "xyz" }));
  assert.equal(groupIdFor({ useMainChat: true }),
    groupIdFor({ threadId: "main" }));
  assert.equal(groupIdFor({}), null);
});

test("panel events carry the groupId of their chat", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const file = join(dir, "p.ndjson");
  const turn = createPanelTurn({ threadId: "chat-1",
    panelPrompt: "hello",
    env: { OPENCODE_MUSE_PLUGIN_PANEL_FILE: file } });
  turn.finish("done");
  const lines = readFileSync(file, "utf8").trim().split("\n")
    .map((l) => JSON.parse(l));
  assert.ok(lines.length >= 2);
  for (const line of lines) {
    assert.equal(line.groupId, groupIdFor({ threadId: "chat-1" }));
  }
  assert.equal(turn.groupId, lines[0].groupId);
});

test("twenty turns of one message merge into one main task", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const ext = loadExtension(join(dir, "panel-events.ndjson"));
  const provider = new ext._test.PanelProvider({});
  const gid = "grp-one";
  for (let i = 0; i < 20; i++) {
    const turnId = `turn-${i}`;
    provider.ingest(ev("turn", turnId, { groupId: gid,
      status: "running", startedAt: 1000 + i,
      ...(i === 0 ? { prompt: "Do the big task" } : {}) }));
    provider.ingest(ev("row", turnId, { groupId: gid, id: "row-1",
      type: "generic", agent: "main", status: "done",
      title: `Step ${i}`, startedAt: 1000 + i }));
    provider.ingest(ev("turn", turnId, { groupId: gid,
      status: "done", startedAt: 1000 + i, endedAt: 1001 + i,
      ...(i === 0 ? { prompt: "Do the big task" } : {}) }));
  }
  assert.equal(provider.turns.size, 1, "one main task, not twenty");
  const snap = ext._test.snapshot(provider.turns.get(gid));
  assert.equal(snap.turn.turnCount, 20);
  assert.equal(snap.turn.status, "done");
  assert.equal(snap.turn.prompt, "Do the big task");
  assert.equal(snap.rows.length, 20, "row ids namespaced per turn");
  assert.equal(snap.title, "Do the big task");
  // Continue in the same chat: same main task, second prompt.
  provider.ingest(ev("turn", "turn-20", { groupId: gid,
    status: "running", startedAt: 2000, prompt: "Continue please" }));
  assert.equal(provider.turns.size, 1);
  const snap2 = ext._test.snapshot(provider.turns.get(gid));
  assert.equal(snap2.turn.status, "running");
  assert.deepEqual(snap2.turn.prompts.map((p) => p.prompt),
    ["Do the big task", "Continue please"]);
  provider.dispose();
});

test("legacy events: continuations attach to the prompt group", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const ext = loadExtension(join(dir, "panel-events.ndjson"));
  const provider = new ext._test.PanelProvider({});
  provider.ingest(ev("turn", "t1", { status: "running",
    prompt: "First message", startedAt: 1 }));
  provider.ingest(ev("turn", "t1", { status: "done",
    prompt: "First message", startedAt: 1, endedAt: 2 }));
  for (let i = 2; i <= 5; i++) {
    provider.ingest(ev("turn", `t${i}`, { status: "running",
      startedAt: i }));
    provider.ingest(ev("turn", `t${i}`, { status: "done",
      startedAt: i, endedAt: i + 1 }));
  }
  assert.equal(provider.turns.size, 1);
  assert.equal([...provider.turns.values()][0].turnIds.size, 5);
  provider.dispose();
});

test("delete and clear stay deleted across a reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const file = join(dir, "panel-events.ndjson");
  const at = Date.now() - 60_000;
  const lines = [
    { v: 1, kind: "turn", turnId: "t1", groupId: "grp-a",
      status: "running", prompt: "A", startedAt: at, at, eid: "t1:1" },
    { v: 1, kind: "turn", turnId: "t1", groupId: "grp-a",
      status: "done", prompt: "A", startedAt: at, endedAt: at,
      at, eid: "t1:2" },
    { v: 1, kind: "turn", turnId: "t2", groupId: "grp-b",
      status: "running", prompt: "B", startedAt: at, at, eid: "t2:1" },
    { v: 1, kind: "turn", turnId: "t2", groupId: "grp-b",
      status: "done", prompt: "B", startedAt: at, endedAt: at,
      at, eid: "t2:2" },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const ext = loadExtension(file);
  const first = new ext._test.PanelProvider({});
  assert.equal(first.turns.size, 2);
  first.deleteGroup("grp-a");
  assert.equal(first.turns.size, 1);
  first.dispose();
  const second = new ext._test.PanelProvider({});
  assert.deepEqual([...second.turns.keys()], ["grp-b"],
    "deleted main task does not come back from old events");
  second.clear();
  assert.equal(second.turns.size, 0);
  second.dispose();
  const third = new ext._test.PanelProvider({});
  assert.equal(third.turns.size, 0, "clear is remembered too");
  // A continue after the clear (new turn, newer event) shows.
  third.ingest(ev("turn", "t3", { groupId: "grp-b",
    status: "running", prompt: "Continue B", startedAt: Date.now() }));
  assert.equal(third.turns.size, 1);
  third.dispose();
});

test("cancel aborts the registered turn by group id", () => {
  const linked = linkAbort(null);
  const unregister = registerTurn({ turnId: "turn-x",
    groupId: "grp-x", controller: linked.controller });
  assert.equal(cancelTurn("grp-unknown"), 0);
  assert.equal(linked.signal.aborted, false);
  assert.equal(cancelTurn("grp-x"), 1);
  assert.equal(linked.signal.aborted, true);
  assert.equal(linked.signal.reason.code, "canceled");
  unregister();
  assert.equal(cancelTurn("grp-x"), 0);
});

test("date only in top title clock; internal clock is time only", () => {
  const win = {};
  vm.runInNewContext(readFileSync(
    join(panelSourceDir(), "media", "panel-render.js"), "utf8"),
  { window: win });
  const R = win.MusePanelRender;
  const item = { startedAt: new Date(2026, 11, 28, 21, 52, 7).getTime() };
  const internal = R.clockText(item);
  assert.match(internal, /52:07/);
  assert.doesNotMatch(internal, /2026|\(/,
    "subagent/sub-prompt clock carries no date");
  assert.match(R.dateClockText(item), /\(2026-12-28\)$/,
    "top title clock carries date and time");
  assert.match(R.dateClockText(item), /52:07/);
  const long = "x".repeat(140);
  const shown = R.truncateTitle(long);
  assert.equal(shown.length, 110);
  assert.ok(shown.endsWith("\u2026"));
  assert.equal(R.truncateTitle("short"), "short");
});

test("sidebar: prompts and responses inside one main task", () => {
  const win = {};
  vm.runInNewContext(readFileSync(
    join(panelSourceDir(), "media", "panel-render.js"), "utf8"),
  { window: win });
  const R = win.MusePanelRender;
  const turn = { status: "done", prompt: "First", startedAt: 1,
    endedAt: 99, prompts: [
      { turnId: "t1", prompt: "First", startedAt: 1, order: 1 },
      { turnId: "t3", prompt: "Continue", startedAt: 50, order: 50 }] };
  const rows = [
    { id: "t1:row-9", entry: "final", type: "planner", agent: "main",
      status: "done", title: "Final report", detail: "tool calls",
      order: 10, startedAt: 10 },
    { id: "t3:row-9", entry: "final", type: "planner", agent: "main",
      status: "done", title: "Final report", detail: "the answer",
      order: 60, startedAt: 60 },
  ];
  const items = R.sidebarItems(turn, rows, null);
  assert.deepEqual([...items].map((i) => i.label),
    ["Prompt sent", "Response", "Prompt sent",
      "Completed \u00b7 Final response"]);
  assert.equal(items[3].detail, "the answer");
});

test("clear/delete/cancel need confirmation, never auto-run",
  async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const file = (name) => join(dir, name + ".ndjson");
  const seed = (provider) => {
    provider.ingest(ev("turn", "t1", { groupId: "grp-a",
      status: "running", prompt: "A", startedAt: 1 }));
    provider.ingest(ev("turn", "t2", { groupId: "grp-b",
      status: "running", prompt: "B", startedAt: 2 }));
    provider.ingest(ev("turn", "t2", { groupId: "grp-b",
      status: "done", prompt: "B", startedAt: 2, endedAt: 3 }));
  };
  // Dialog dismissed: nothing is deleted, cleared or canceled.
  const dismissed = loadExtension(file('a'), undefined);
  const p1 = new dismissed._test.PanelProvider({});
  seed(p1);
  let cancelCalls = 0;
  p1.live?.close();
  p1.live = { cancel: async () => { cancelCalls++; return 1; },
    close() {} };
  await p1.onMessage({ type: "deleteTask", turnId: "grp-b" });
  await p1.onMessage({ type: "cancelTask", turnId: "grp-a" });
  await p1.onMessage({ type: "clear" });
  assert.equal(p1.turns.size, 2, "dismissed dialog deletes nothing");
  assert.equal(cancelCalls, 0, "dismissed dialog cancels nothing");
  p1.dispose();
  // Confirmed: the action runs.
  const yesDelete = loadExtension(file('b'), "Delete");
  const p2 = new yesDelete._test.PanelProvider({});
  seed(p2);
  await p2.onMessage({ type: "deleteTask", turnId: "grp-b" });
  assert.deepEqual([...p2.turns.keys()], ["grp-a"]);
  p2.dispose();
  const yesCancel = loadExtension(file('c'), "Cancel task");
  const p3 = new yesCancel._test.PanelProvider({});
  seed(p3);
  p3.live?.close();
  p3.live = { cancel: async () => { cancelCalls++; return 1; },
    close() {} };
  await p3.onMessage({ type: "cancelTask", turnId: "grp-a" });
  assert.equal(cancelCalls, 1, "confirmed cancel reaches server");
  p3.dispose();
  const yesClear = loadExtension(file('d'), "Clear all");
  const p4 = new yesClear._test.PanelProvider({});
  seed(p4);
  await p4.onMessage({ type: "clear" });
  assert.equal(p4.turns.size, 0, "confirmed clear empties panel");
  p4.dispose();
});

test("subagent system chats merge under the running main task", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const ext = loadExtension(join(dir, "panel-events.ndjson"));
  const provider = new ext._test.PanelProvider({});
  const sys = (task) => "The following is a <SYSTEM_MESSAGE> not "
    + "actually sent by the user. It is provided by the system as "
    + "important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n"
    + "[Message] timestamp=2026-12-28T21:28:50Z sender=abc "
    + "priority=MESSAGE_PRIORITY_HIGH content=" + task
    + "\n</SYSTEM_MESSAGE>";
  // Main task from the screenshot, still running.
  provider.ingest(ev("turn", "t-main", { groupId: "grp-main",
    status: "running", startedAt: 1000,
    prompt: "<USER_REQUEST>\nRead-only task, do not modify "
      + "anything. Delegate one subagent to inventory src/."
      + "\n</USER_REQUEST>" }));
  // Subagent chat and nested subagent chat: own groups, system
  // wrapper prompts, started while the main task runs.
  provider.ingest(ev("turn", "t-sub", { groupId: "grp-sub",
    status: "running", startedAt: 2000,
    prompt: sys("Inventory the src/ directory.") }));
  provider.ingest(ev("row", "t-sub", { groupId: "grp-sub",
    id: "row-1", type: "generic", agent: "main", status: "done",
    title: "Inventorying directories", startedAt: 2100 }));
  provider.ingest(ev("turn", "t-nested", { groupId: "grp-nested",
    status: "running", startedAt: 3000,
    prompt: sys("Inventory panel-extension/.") }));
  provider.ingest(ev("turn", "t-nested", { groupId: "grp-nested",
    status: "done", startedAt: 3000, endedAt: 4000,
    prompt: sys("Inventory panel-extension/.") }));
  provider.ingest(ev("turn", "t-sub", { groupId: "grp-sub",
    status: "done", startedAt: 2000, endedAt: 5000,
    prompt: sys("Inventory the src/ directory.") }));
  assert.equal(provider.turns.size, 1,
    "no independent SYSTEM_MESSAGE main tasks");
  const snap = ext._test.snapshot(provider.turns.get("grp-main"));
  assert.match(snap.title, /^Read-only task/);
  assert.doesNotMatch(snap.title, /SYSTEM_MESSAGE/);
  assert.equal(snap.turn.prompts.length, 3,
    "subagent prompts are sub-messages of the main task");
  assert.equal(snap.rows.length, 1);
  provider.dispose();
  // Orphan system chat (no main task yet): own box, clean title.
  const orphan = new ext._test.PanelProvider({});
  orphan.ingest(ev("turn", "t-orphan", { groupId: "grp-orphan",
    status: "running", startedAt: 1000,
    prompt: sys("Inventory the src/ directory.") }));
  assert.equal(orphan.turns.size, 1);
  const osnap = ext._test.snapshot(orphan.turns.get("grp-orphan"));
  assert.equal(osnap.title, "Inventory the src/ directory.");
  assert.doesNotMatch(osnap.title, /SYSTEM_MESSAGE|The following/);
  orphan.dispose();
});
