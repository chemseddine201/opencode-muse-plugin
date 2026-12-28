import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPanelMapper, extractTargets, redactSecrets }
  from "../src/panel-events.js";
import { createPanelTurn, panelEnabled } from "../src/panel-bus.js";

function mapper() {
  let t = 1000;
  return createPanelMapper({ turnId: "turn-test", now: () => (t += 1000) });
}

test("commentary opens stages; previous stage closes done", () => {
  const m = mapper();
  const start = m.turnStart();
  assert.equal(start[0].kind, "turn");
  assert.equal(start[1].kind, "stage");
  const evs = m.push({ kind: "commentary", text: "Checking the workspace" });
  assert.ok(evs.some((e) => e.kind === "stage" && e.status === "done"));
  assert.ok(evs.some((e) => e.kind === "stage"
    && e.title === "Checking the workspace" && e.status === "running"));
});

test("file detail becomes Analyzed row with clickable target", () => {
  const m = mapper();
  m.turnStart();
  const [row] = m.push({ kind: "presentation",
    text: "Checking files — Analyzed `src/progress.js#L12` · tool: read" });
  assert.equal(row.type, "view_file");
  assert.equal(row.title, "Analyzed src/progress.js #L12");
  assert.deepEqual(row.target,
    { kind: "file", path: "src/progress.js", line: 12 });
  assert.match(row.detail, /Checking files/);
});

test("command and query rows carry type and title", () => {
  const m = mapper();
  m.turnStart();
  const [cmd] = m.push({ kind: "watch",
    text: "Running tests — command: `npm test`" });
  assert.equal(cmd.type, "run_command");
  assert.equal(cmd.title, "Ran npm test");
  assert.equal(cmd.status, "running");
  const evs = m.push({ kind: "watch",
    text: "Searching — query: dotMix JavaScript framework" });
  // Previous running row closes done when the next action starts.
  assert.ok(evs.some((e) => e.id === cmd.id && e.status === "done"));
  const search = evs.find((e) => e.title.startsWith("Searched"));
  assert.equal(search.type, "search_web");
});

test("subagent status changes update the same row id", () => {
  const m = mapper();
  m.turnStart();
  const [a] = m.push({ kind: "subagent", text: "worker-1: running" });
  const [b] = m.push({ kind: "subagent", text: "worker-1: completed" });
  assert.equal(a.id, b.id);
  assert.equal(a.type, "subagent");
  assert.equal(b.status, "done");
  assert.ok(b.endedAt);
});

test("finish closes stage, adds final report row and done turn", () => {
  const m = mapper();
  m.turnStart();
  m.push({ kind: "commentary", text: "Working" });
  const evs = m.finish("All done. token=supersecretvalue");
  assert.ok(evs.some((e) => e.kind === "stage" && e.status === "done"));
  const report = evs.find((e) => e.type === "planner");
  assert.equal(report.title, "Final report");
  assert.doesNotMatch(report.detail, /supersecretvalue/);
  assert.equal(evs.at(-1).kind, "turn");
  assert.equal(evs.at(-1).status, "done");
});

test("fail adds error row; secrets redacted, labels kept", () => {
  assert.equal(redactSecrets("Reading token file"), "Reading token file");
  assert.match(redactSecrets("token=abc123"), /\[redacted\]/);
  const m = mapper();
  m.turnStart();
  const evs = m.fail("boom password=hunter2");
  const err = evs.find((e) => e.type === "error");
  assert.doesNotMatch(err.detail, /hunter2/);
  assert.equal(evs.at(-1).status, "error");
});

test("extractTargets parses url and tool", () => {
  const t = extractTargets(
    "Result — tool: browser · [https://example.com/a](https://example.com/a)");
  assert.equal(t.tool, "browser");
  assert.equal(t.url, "https://example.com/a");
});

test("panel bus appends NDJSON and taps onProgress unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-panel-"));
  const file = join(dir, "panel-events.ndjson");
  const env = { OPENCODE_MUSE_PLUGIN_PANEL_FILE: file };
  const turn = createPanelTurn({ env });
  const seen = [];
  const wrapped = turn.wrap((ev) => seen.push(ev));
  wrapped({ kind: "commentary", text: "Searching Google" });
  wrapped({ kind: "subagent", text: "worker-1: running" });
  turn.finish("Final answer");
  assert.equal(seen.length, 2);
  const lines = readFileSync(file, "utf8").trim().split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(lines[0].kind, "turn");
  assert.ok(lines.some((e) => e.kind === "row" && e.type === "subagent"));
  assert.ok(lines.some((e) => e.type === "planner"));
  assert.equal(lines.at(-1).status, "done");
  assert.ok(lines.every((e) => e.v === 1 && e.turnId));
});

test("panel disabled by env is a pure pass-through", () => {
  assert.equal(panelEnabled({ OPENCODE_MUSE_PLUGIN_PANEL: "off" }), false);
  const turn = createPanelTurn(
    { env: { OPENCODE_MUSE_PLUGIN_PANEL: "off" } });
  const fn = () => {};
  assert.equal(turn.wrap(fn), fn);
  turn.finish("x");
  turn.close(new Error("y"));
});

test("subagent row: identity, task, detail, under current step", () => {
  const m = mapper();
  m.turnStart();
  m.push({ kind: "commentary", text: "Searching both engines" });
  const out = m.push({ kind: "subagent",
    text: "worker-1: running \u2014 task: Search Google for dotMix "
      + "\u00b7 tool: browser \u00b7 query: dotMix JavaScript framework" });
  const row = out.find((e) => e.kind === "row");
  assert.match(row.title, /Subagent: worker-1/);
  assert.match(row.title, /Search Google for dotMix/);
  assert.match(row.detail, /query: dotMix JavaScript framework/);
  assert.equal(row.stageId, "stage-2");
  // History-enriched update upgrades detail, never downgrades.
  const out2 = m.push({ kind: "action",
    text: "Reading \u2014 tool: read \u00b7 Analyzed `src/a.js`" });
  const row2 = out2.find((e) => e.kind === "row"
    && /tool: read/.test(e.detail ?? ""));
  assert.equal(row2.target.path, "src/a.js");
  assert.match(row2.detail, /tool: read/);
});

test("each agent nests its own in-progress under itself", () => {
  const m = mapper();
  m.turnStart();
  m.push({ kind: "commentary", agent: "main",
    text: "Delegating the search" });
  const out = m.push({ kind: "action", agent: "worker-1",
    text: "Searching \u2014 tool: browser \u00b7 query: dotMix" });
  const parent = out.find((e) => e.type === "subagent");
  const child = out.find((e) => e.parentId);
  assert.equal(parent.title, "Subagent: worker-1");
  assert.equal(child.parentId, parent.id);
  assert.equal(child.agent, "worker-1");
  assert.match(child.detail, /query: dotMix/);
  const main = m.push({ kind: "action", agent: "main",
    text: "Reading \u2014 Analyzed `src/a.js`" })
    .find((e) => e.agent === "main" && e.kind === "row");
  assert.equal(main.parentId, undefined);
  assert.equal(main.target.path, "src/a.js");
});
