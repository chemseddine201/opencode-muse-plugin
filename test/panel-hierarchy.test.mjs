// Panel 0.6.1: per-agent in-progress, nested subagents, full
// specifics, atomic host deltas, and the webview row builders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";
import { createPanelMapper } from "../src/panel-events.js";
import { clean, cleanDetail, extractTargets } from "../src/panel-targets.js";
import { eventParentAgent, extractProgressEvents } from "../src/progress.js";
import { subagentStatusLines, watchRowToProgress }
  from "../src/progress-events.js";
import { panelSourceDir } from "../src/panel-install.js";

function mapper() {
  let t = 1000;
  return createPanelMapper({ turnId: "turn-h", now: () => (t += 1000) });
}

test("one agent's new action never closes another agent's action", () => {
  const m = mapper();
  m.turnStart();
  const a = m.push({ kind: "watch", agent: "main",
    text: "Running tests \u2014 command: `npm test`" })
    .find((e) => e.kind === "row");
  const out = m.push({ kind: "action", agent: "worker-1",
    text: "Searching \u2014 query: dotMix" });
  assert.ok(!out.some((e) => e.id === a.id),
    "main's running command stays running");
  const out2 = m.push({ kind: "action", agent: "worker-2",
    text: "Searching \u2014 query: other" });
  const sub1 = out.find((e) => e.type === "subagent");
  assert.ok(!out2.some((e) => e.id === sub1.id && e.status === "done"),
    "a sibling subagent's row is never closed by another agent");
});

test("a subagent spawned by a subagent nests under its parent", () => {
  const m = mapper();
  m.turnStart();
  const out = m.push({ kind: "action", agent: "fetcher",
    parentAgent: "researcher", text: "Browsing \u2014 tool: browser" });
  const researcher = out.find((e) => e.agent === "researcher");
  const fetcher = out.find((e) => e.agent === "fetcher"
    && e.type === "subagent");
  const action = out.find((e) => e.type !== "subagent");
  assert.equal(researcher.parentId, undefined);
  assert.equal(fetcher.parentId, researcher.id);
  assert.equal(fetcher.parentAgent, "researcher");
  assert.equal(action.parentId, fetcher.id);
});

test("subagent keeps its task when a later status line omits it", () => {
  const m = mapper();
  m.turnStart();
  m.push({ kind: "subagent", agent: "worker-1",
    text: "worker-1: running \u2014 task: Search for dotMix" });
  const [done] = m.push({ kind: "subagent", agent: "worker-1",
    text: "worker-1: completed" });
  assert.equal(done.task, "Search for dotMix");
  assert.match(done.title, /Search for dotMix/);
  assert.equal(done.status, "done");
});

test("repeated but different actions get their own rows", () => {
  const m = mapper();
  m.turnStart();
  const [first] = m.push({ kind: "watch", agent: "main",
    text: "Ran checks \u2014 command: `npm test` \u00b7 passed" });
  const [second] = m.push({ kind: "watch", agent: "main",
    text: "Ran checks again \u2014 command: `npm test` \u00b7 failed 2" });
  assert.notEqual(first.id, second.id);
  // The same action seen again (richer) still updates in place.
  const [richer] = m.push({ kind: "watch", agent: "main",
    text: "Ran checks again \u2014 command: `npm test` \u00b7 failed 2 \u00b7 tool: bash" });
  assert.equal(richer.id, second.id);
  assert.equal(richer.specs.tool, "bash");
});

test("every file, command, query, url and task is kept as specs", () => {
  const t = extractTargets("Reading \u2014 tool: read \u00b7 Analyzed `a.js#L3`"
    + " \u00b7 Analyzed `b.js` \u00b7 +2 more files \u00b7 task: audit"
    + " \u00b7 [https://x.dev/p](https://x.dev/p)");
  assert.deepEqual(t.files, [{ path: "a.js", line: 3 }, { path: "b.js" }]);
  assert.equal(t.moreFiles, 2);
  const ranged = extractTargets("Analyzed `V3_SEND.md#L1-341`");
  assert.deepEqual(ranged.files,
    [{ path: "V3_SEND.md", line: 1, lineEnd: 341 }]);
  assert.equal(t.task, "audit");
  assert.equal(t.url, "https://x.dev/p");
  const m = mapper();
  m.turnStart();
  const row = m.push({ kind: "action", text: "Reading \u2014 tool: read"
    + " \u00b7 Analyzed `a.js#L3` \u00b7 Analyzed `b.js`" })
    .find((e) => e.kind === "row");
  assert.equal(row.specs.files.length, 2);
  assert.equal(row.title, "Analyzed a.js #L3 (+1 more)");
  assert.equal(row.message, undefined, "internal key is not emitted");
});

test("details keep line breaks and a cut is never silent", () => {
  assert.equal(cleanDetail("line one\nline two"), "line one\nline two");
  const long = "x".repeat(50);
  assert.match(cleanDetail(long, 10), /40 more characters cut/);
  assert.equal(clean("abcdef", 4), "abc\u2026");
});

test("parent agent fields are read only when present", () => {
  assert.equal(eventParentAgent({ parent_agent_name: "lead" }), "lead");
  assert.equal(eventParentAgent({ parent_id: "main" }), "");
  assert.equal(eventParentAgent({}), "");
  const ev = watchRowToProgress(JSON.stringify({ event: "subagent.activity",
    seq: 4, agent_name: "w2", spawned_by: "w1", activity_text: "Reading" }));
  assert.equal(ev.parentAgent, "w1");
  const [line] = subagentStatusLines({ agents: [
    { id: "a1", name: "lead", status: "running" },
    { id: "a2", name: "helper", status: "running", parent_id: "a1" },
  ] }).filter((l) => l.agent === "helper");
  assert.equal(line.parentAgent, "lead", "parent id resolves to its label");
  const [hist] = extractProgressEvents({ chat_events: [{ seq: 9,
    event_name: "subagent.tool", payload: { agent_name: "w3",
      parent_agent: "w1", display_text: "Searching" } }] });
  assert.equal(hist.parentAgent, "w1");
});

test("host posts only the items an event changed", () => {
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const fake = { workspace: { getConfiguration: () => ({ get: () => "" }) } };
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === "vscode" ? fake : orig.call(this, req, ...rest);
  };
  try {
    const ext = require(join(panelSourceDir(), "extension.js"));
    const { createState, applyEvent } = ext._test;
    const s = createState();
    assert.equal(applyEvent(s, { v: 1, kind: "turn", turnId: "t1",
      status: "running" }), "reset");
    assert.equal(applyEvent(s, { v: 1, kind: "row", turnId: "t1",
      id: "row-3" }), "row:row-3");
    assert.equal(applyEvent(s, { v: 1, kind: "row", turnId: "old",
      id: "row-9" }), false);
  } finally { Module._load = orig; }
});

test("webview row builder shows who, task, specifics and full message", () => {
  const win = {};
  vm.runInNewContext(readFileSync(
    join(panelSourceDir(), "media", "panel-render.js"), "utf8"),
  { window: win });
  const R = win.MusePanelRender;
  const agent = R.rowLineHtml({ id: "row-1", type: "subagent",
    agent: "researcher", task: "Find dotMix", parentAgent: "lead",
    status: "running", title: "Subagent: researcher", detail: "full text" },
  0, true);
  assert.match(agent, /researcher/);
  assert.match(agent, /Find dotMix/);
  assert.match(agent, /spawned by lead/);
  assert.match(agent, /Started researcher/);
  assert.match(agent, /Message from researcher/);
  assert.match(agent, /full text/);
  assert.match(agent, /not available from the source/,
    "honest limit for subagent internals");
  const action = R.rowLineHtml({ id: "row-2", type: "run_command",
    agent: "main", status: "done", title: "Ran npm test",
    specs: { command: "npm test <x>", files: [{ path: "a.js", line: 2 }] },
    detail: "Ran npm test \u2014 command: `npm test`" }, 0, false);
  assert.doesNotMatch(action, /Command|<pre/,
    "each action is its own collapse, closed until asked");
  const actionOpen = R.rowLineHtml({ id: "row-2", type: "run_command",
    agent: "main", status: "done", title: "Ran npm test",
    specs: { command: "npm test <x>", files: [{ path: "a.js", line: 2 }] },
    detail: "Ran npm test \u2014 command: `npm test`" }, 0, true);
  assert.match(actionOpen, /Command/);
  assert.match(actionOpen, /npm test &lt;x&gt;/, "escaped, never raw HTML");
  assert.match(actionOpen, /a\.js #L2/);
  const open = R.rowLineHtml({ id: "row-2", type: "run_command",
    agent: "main", status: "done", title: "Ran npm test",
    specs: { command: "npm test" },
    detail: "npm test\nall passed" }, 0, true);
  assert.match(open, /<pre class="detail">npm test\nall passed<\/pre>/,
    "terminal output in the collapse when the source sent it");
  assert.equal(R.nowText([{ title: "A", status: "done" },
    { title: "B", status: "running" }]), "Now: B \u00b7 2 steps");
});

test("webview timeline: worked head, group summary, comment entry", () => {
  const win = {};
  vm.runInNewContext(readFileSync(
    join(panelSourceDir(), "media", "panel-render.js"), "utf8"),
  { window: win });
  const R = win.MusePanelRender;
  assert.equal(R.stageHeadText({ status: "done", startedAt: 0,
    endedAt: 23_000 }, 99_000), "Worked for 23s");
  assert.equal(R.stageHeadText({ status: "running", startedAt: 0 },
    9_000), "Working for 9s");
  assert.equal(R.groupSummary([{ type: "view_file" },
    { type: "run_command" }, { type: "view_file" },
    { type: "generic" }]), "Explored file, ran command");
  assert.equal(R.groupSummary([{ type: "generic" }]), "",
    "generic local lines never invent a group");
  const comment = R.commentHtml({ entry: "comment",
    title: "Checking", detail: "Checking <b>now</b>" });
  assert.match(comment, /Checking &lt;b&gt;now&lt;\/b&gt;/,
    "comment text escaped, never raw HTML");
  // Sidebar model: clock time under every element.
  const at = new Date(2026, 11, 28, 19, 45, 41).getTime();
  assert.match(R.clockText({ startedAt: at }), /19:45:41|7:45:41/);
  assert.match(R.commentHtml({ entry: "comment", title: "x",
    detail: "y", startedAt: at }), /class="clock muted">[^<]*:45:41( [AP]M)?</);
  assert.equal(R.clockText({}), "");
  const src = readFileSync(join(panelSourceDir(), "media", "panel.js"),
    "utf8");
  assert.ok(!src.includes("checklist"),
    "no repeated top checklist remains");
});

test("sidebar model: badge, timeline, subagent section, detail pane", () => {
  const win = {};
  vm.runInNewContext(readFileSync(
    join(panelSourceDir(), "media", "panel-render.js"), "utf8"),
  { window: win });
  const R = win.MusePanelRender;
  const turn = { status: "done", prompt: "Install and reload server",
    startedAt: 1000, endedAt: 9000 };
  const rows = [
    { id: "a1", type: "subagent", agent: "worker-1",
      task: "install panel and reload server", status: "done",
      title: "Subagent: worker-1", order: 2, startedAt: 2000 },
    { id: "s1", type: "view_file", agent: "worker-1", parentId: "a1",
      status: "done", title: "Read workspace/pc.py", order: 3,
      startedAt: 3000, detail: "line one\nline two",
      specs: { files: [{ path: "workspace/pc.py" }] } },
    { id: "s2", type: "run_command", agent: "worker-1", parentId: "a1",
      status: "error", title: "Install-panel failed", order: 4,
      startedAt: 4000 },
    { id: "f1", entry: "final", type: "generic", agent: "main",
      status: "done", title: "Final report", order: 5, startedAt: 8000,
      detail: "The panel was installed and the server was reloaded." },
  ];
  assert.equal(R.badgeText(turn), "Complete");
  assert.equal(R.badgeText({ status: "running" }), "In Progress");
  assert.equal(R.turnTitle(turn, rows, ""), "install panel and reload server");
  const items = R.sidebarItems(turn, rows);
  assert.equal(items.map((i) => i.label).join(" | "), [
    "Started",
    "Launched subagent to install panel and reload server",
    "Completed",
    "Read workspace/pc.py",
    "Install-panel failed",
  ].join(" | "));
  assert.equal(items[3].section, "SUBAGENT 01");
  const summary = R.detailHtml(items.find((i) => i.kind === "completed"));
  assert.match(summary, /<h2 class="detail-title">Summary<\/h2>/);
  assert.match(summary, /server was reloaded/);
  const step = R.detailHtml(items[3]);
  assert.match(step, /Read workspace\/pc\.py/);
  assert.match(step, /file-card/);
  assert.match(step, /pc\.py/);
  assert.match(step, />PY</);
  // Running turn: Working... in the main timeline and the section.
  const live = R.sidebarItems({ status: "running", startedAt: 0 }, [
    { ...rows[0], status: "running" },
    { ...rows[1], status: "running" },
  ]);
  assert.equal(live.filter((i) => i.label === "Working\u2026").length, 2);
  const src = readFileSync(join(panelSourceDir(), "media", "panel.js"),
    "utf8");
  assert.ok(src.includes("badge") && src.includes("detail-pane")
    && src.includes("data-select-item"),
  "header badge, selectable timeline, right detail pane");
  const css = readFileSync(join(panelSourceDir(), "media", "panel.css"),
    "utf8");
  assert.ok(css.includes(".badge-done") && css.includes(".section-head")
    && css.includes(".file-card") && css.includes(".side-item.selected"),
  "sidebar design: badge, sections, file cards, selected item");
});
