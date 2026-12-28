// Muse Panel markdown: responses render as real Markdown
// (headings, lists, code, tables, links) with safe escaping --
// a response can never inject markup or a javascript: URL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { panelSourceDir } from "../src/panel-install.js";

function load() {
  const win = {};
  for (const file of ["panel-markdown.js", "panel-calls.js", "panel-render.js"]) {
    vm.runInNewContext(readFileSync(
      join(panelSourceDir(), "media", file), "utf8"),
    { window: win });
  }
  return win;
}

test("markdown: headings, lists, code, table, links render", () => {
  const { MusePanelMarkdown: md } = load();
  const html = md.mdHtml([
    "# Result",
    "",
    "Done **now** with `npm test` and [docs](https://example.com/a).",
    "",
    "- first",
    "- second",
    "  - nested",
    "- [x] shipped",
    "",
    "1. one",
    "2. two",
    "",
    "```js",
    "const x = 1 < 2;",
    "```",
    "",
    "| Name | Count |",
    "| --- | ---: |",
    "| tasks | 4 |",
    "",
    "> quoted *line*",
    "",
    "---",
  ].join("\n"));
  assert.match(html, /<h3 class="md-h">Result<\/h3>/);
  assert.match(html, /<strong>now<\/strong>/);
  assert.match(html, /<code>npm test<\/code>/);
  assert.match(html,
    /<button class="md-link" data-md-url="https:\/\/example\.com\/a">docs<\/button>/);
  assert.match(html, /<ul><li>first<\/li><li>second<ul><li>nested<\/li><\/ul><\/li>/);
  assert.match(html, /md-task">\u2611<\/span> shipped/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html,
    /<pre class="md-code"><code>const x = 1 &lt; 2;<\/code><\/pre>/);
  assert.match(html, /<table>/);
  assert.match(html, /<th style="text-align:left">Name<\/th>/);
  assert.match(html, /<td style="text-align:right">4<\/td>/);
  assert.match(html, /<blockquote class="md-quote"><p>quoted <em>line<\/em><\/p><\/blockquote>/);
  assert.match(html, /<hr class="md-hr">/);
});

test("markdown: escaping is safe against injection", () => {
  const { MusePanelMarkdown: md } = load();
  const html = md.mdHtml([
    '<script>alert(1)</script>',
    "",
    '[click](javascript:alert(1)) and ![x](https://e.com/i.png" onerror="alert(1))',
    "",
    "`<b>literal</b>` and **<i>bold</i>**",
  ].join("\n"));
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /onerror="/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<code>&lt;b&gt;literal&lt;\/b&gt;<\/code>/);
  assert.match(html, /<strong>&lt;i&gt;bold&lt;\/i&gt;<\/strong>/);
});

test("markdown: summary/details body renders Markdown, not raw text", () => {
  const win = load();
  const R = win.MusePanelRender;
  const html = R.detailHtml({ kind: "completed",
    detailTitle: "Summary", startedAt: 1000,
    detail: "## Done\n\n- panel 0.8.2\n- **four** task boxes" });
  assert.match(html, /<h2 class="detail-title">Summary<\/h2>/);
  assert.match(html, /<div class="detail-text md response-text">/);
  assert.match(html, /<h4 class="md-h">Done<\/h4>/);
  assert.match(html, /<li>panel 0\.8\.2<\/li>/);
  assert.match(html, /<strong>four<\/strong>/);
  assert.doesNotMatch(html, /## Done/);
  // Inline under a step: Markdown rendered, no repeated title.
  const inline = R.detailHtml({ kind: "step", label: "Report",
    status: "done", startedAt: 0,
    detail: "## Done\n\n- **inline** markdown" }, { inline: true });
  assert.doesNotMatch(inline, /detail-title/);
  assert.match(inline, /<h4 class="md-h">Done<\/h4>/);
  assert.match(inline, /<strong>inline<\/strong>/);
});

test("markdown: local file links and code paths open in editor", () => {
  const { MusePanelMarkdown: md } = load();
  const html = md.mdHtml([
    "See [panel](panel-extension/media/panel.js:42) and",
    "`src/panel-events.js#L9` plus [win](D:/work/a.js:3).",
    "",
    "[evil](javascript:alert(1)) and `npm test` stay inert.",
  ].join("\n"));
  assert.match(html,
    /data-md-file="panel-extension\/media\/panel\.js" data-md-line="42"/);
  assert.match(html,
    /data-md-file="src\/panel-events\.js" data-md-line="9"/);
  assert.match(html, /data-md-file="D:\/work\/a\.js" data-md-line="3"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<code>npm test<\/code>/);
  assert.equal(md.fileRef("https://example.com/a.js"), null);
  assert.equal(md.fileRef("just words"), null);
});

test("prompt: agent tags hidden, only the user's text renders", () => {
  const win = load();
  const R = win.MusePanelRender;
  const raw = "<USER_REQUEST>\nFix src/panel.js please\n</USER_REQUEST>\n"
    + "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-28\n"
    + "open documents: g:\\xampp\\a.php (LANGUAGE_UNSPECIFIED)\n"
    + "</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel x\n"
    + "</USER_SETTINGS_CHANGE>";
  assert.equal(R.cleanPrompt(raw), "Fix src/panel.js please");
  const items = R.sidebarItems(
    { status: "done", prompt: raw, startedAt: 0, endedAt: 1 }, []);
  assert.equal(items[0].detail, "Fix src/panel.js please");
  const html = R.detailHtml(items[0], { inline: true });
  assert.doesNotMatch(html, /USER_REQUEST|ADDITIONAL_METADATA|LANGUAGE/);
  assert.match(html, /data-md-file="src\/panel\.js"/);
  assert.equal(R.cleanPrompt("plain text"), "plain text");
});

test("markdown: plain-text file paths become open-file links", () => {
  const { MusePanelMarkdown: md } = load();
  const html = md.mdHtml(
    "Open panel-extension/media/panel.js:42 and D:\\work\\a.php, "
    + "see package.json. Version 0.8.5 and/or words stay text.");
  assert.match(html,
    /data-md-file="panel-extension\/media\/panel\.js" data-md-line="42"/);
  assert.match(html, /data-md-file="D:\\work\\a\.php"/);
  assert.match(html, /data-md-file="package\.json"/);
  assert.doesNotMatch(html, /data-md-file="0\.8/);
  assert.doesNotMatch(html, /data-md-file="and/);
});

test("final response: tool_calls JSON renders readable entries", () => {
  const win = load();
  const R = win.MusePanelRender;
  const body = JSON.stringify({ type: "tool_calls", calls: [
    { name: "update_focus", input: { steps: [
      { step: "Inventory src", status: "in_progress" },
      { step: "Report", status: "pending" } ] } },
    { name: "invoke_subagent", input: {
      Role: "Src Inventory Auditor", Prompt: "Audit **src/** now" } },
    { name: "read_file", input: { path: "src/panel-events.js" } },
  ] });
  const html = R.detailHtml({ kind: "completed",
    detailTitle: "Final response", startedAt: 0, detail: body },
    { inline: true });
  assert.match(html, /call-name">update_focus</);
  assert.match(html, /Inventory src/);
  assert.match(html, /call-name">invoke_subagent</);
  assert.match(html, /Src Inventory Auditor/);
  assert.match(html, /<strong>src\/<\/strong>/);
  assert.match(html, /data-md-file="src\/panel-events\.js"/);
  assert.doesNotMatch(html, /"type":\s*"tool_calls"/);
  assert.doesNotMatch(html, /\{&quot;/);
  assert.equal(R.toolCallsHtml('{"hello":1}'), "");
  assert.equal(R.toolCallsHtml("plain"), "");
});

test("final response: type text envelope renders Markdown text", () => {
  const win = load();
  const R = win.MusePanelRender;
  // Exact screenshot shape: raw {"type":"text","text":"## ...\n\n..."}
  const body = JSON.stringify({ type: "text", text:
    "## Inventory report (read-only)\n\n"
    + "Base: `g:\\\\xampp-httpdocs\\\\vrsily2`\n\n"
    + "| Item | Result |\n|---|---|\n"
    + "| Largest file | ui-v2/package.json |\n\n"
    + "Nothing was modified.\nREALTIME-DONE" });
  const html = R.detailHtml({ kind: "completed",
    detailTitle: "Final response", startedAt: 0, detail: body },
    { inline: true });
  assert.match(html, /<h4 class="md-h">Inventory report \(read-only\)<\/h4>/);
  assert.match(html, /<table>/);
  assert.match(html, /REALTIME-DONE/);
  assert.doesNotMatch(html, /\{"type":\s*"text"/);
  assert.doesNotMatch(html, /\\n/, "no literal backslash-n escapes");
  // Intermediate Response rows unwrap the same envelope.
  const row = R.detailHtml({ kind: "step", detailTitle: "Response",
    startedAt: 0, detail: body }, { inline: true });
  assert.match(row, /Inventory report/);
  assert.doesNotMatch(row, /\{"type":/);
});

test("prompt: system wrapper shows only the content payload", () => {
  const win = load();
  const R = win.MusePanelRender;
  const raw = "The following is a <SYSTEM_MESSAGE> not actually sent "
    + "by the user. It is provided by the system as important "
    + "information to pay attention to.\n\n<SYSTEM_MESSAGE>\n"
    + "[Message] timestamp=2026-12-28T21:28:50Z "
    + "sender=7b32d295-eed1-47ec-98b0-a0b2d6a46ec8 "
    + "priority=MESSAGE_PRIORITY_HIGH content=Read-only task, "
    + "inventory src/ under the base.\n</SYSTEM_MESSAGE>";
  assert.equal(R.cleanPrompt(raw),
    "Read-only task, inventory src/ under the base.");
  const items = R.sidebarItems(
    { status: "done", prompt: raw, startedAt: 0, endedAt: 1 }, []);
  assert.equal(items[0].detail,
    "Read-only task, inventory src/ under the base.");
  assert.doesNotMatch(R.detailHtml(items[0], { inline: true }),
    /SYSTEM_MESSAGE|The following is a|sender=/);
});
