// Muse Panel extension host (0.6.0).
// Watches the opencode-muse-plugin panel bus file with fs.watch
// (event-driven, no polling), keeps the latest turn's stages/rows,
// and forwards them to every open panel webview via postMessage — the
// same surface pattern Antigravity uses for its progress card.
// All rendering code is ours; no Google code or assets.
// The plugin server runs separately, outside this extension;
// the panel only renders progress and never starts or stops it.

"use strict";
const host = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function eventsFile() {
  const configured = host.workspace
    .getConfiguration("musePanel").get("eventsFile");
  if (configured) return configured;
  const base = process.env.XDG_CONFIG_HOME
    || path.join(os.homedir(), ".config");
  return path.join(base, "opencode-muse-plugin", "panel-events.ndjson");
}

/** Latest-turn state: stages and rows keyed by id, order preserved. */
function createState() {
  return { turnId: null, turn: null, stages: new Map(), rows: new Map() };
}

function applyEvent(state, ev) {
  if (!ev || ev.v !== 1) return false;
  if (ev.kind === "turn" && ev.status === "running"
      && ev.turnId !== state.turnId) {
    state.turnId = ev.turnId;
    state.stages.clear();
    state.rows.clear();
  }
  if (ev.turnId !== state.turnId) return false;
  if (ev.kind === "turn") state.turn = ev;
  else if (ev.kind === "stage") state.stages.set(ev.id, ev);
  else if (ev.kind === "row") state.rows.set(ev.id, ev);
  else return false;
  return true;
}

function snapshot(state) {
  return { type: "snapshot", turn: state.turn,
    stages: [...state.stages.values()], rows: [...state.rows.values()] };
}

class PanelProvider {
  constructor(context) {
    this.context = context;
    this.state = createState();
    this.offset = 0;
    this.leftover = "";
    this.views = new Set();
    this.sent = new Map(); // kind:id -> signature last broadcast
    this.sentTurnId = null;
    this.watcher = null;
    this.file = eventsFile();
    this.readTail(true);
    this.watch();
  }

  watch() {
    const dir = path.dirname(this.file);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* read-only */ }
    const onChange = () => this.readTail(false);
    try {
      this.watcher = fs.watch(dir, (_event, name) => {
        if (!name || name === path.basename(this.file)) onChange();
      });
    } catch { this.watcher = null; }
  }

  /** Read only appended bytes; truncation/rotation resets offset. */
  readTail(initial) {
    let stat;
    try { stat = fs.statSync(this.file); } catch { return; }
    if (stat.size < this.offset) { this.offset = 0; this.leftover = ""; }
    if (stat.size === this.offset && !initial) return;
    let text = "";
    try {
      const fd = fs.openSync(this.file, "r");
      const len = stat.size - this.offset;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.offset);
      fs.closeSync(fd);
      text = buf.toString("utf8");
    } catch { return; }
    this.offset = stat.size;
    const lines = (this.leftover + text).split("\n");
    this.leftover = lines.pop() ?? "";
    let changed = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      try { changed = applyEvent(this.state, JSON.parse(line)) || changed; }
      catch { /* one malformed line never breaks the panel */ }
    }
    if (changed) this.post();
  }

  // Broadcast only what changed since the last post (atomic
  // updates end to end); a new turn resets every view. A view
  // that just opened gets one full snapshot, then deltas.
  post() {
    const { turnId, turn, stages, rows } = this.state;
    let message;
    if (turnId !== this.sentTurnId) {
      this.sent.clear();
      this.sentTurnId = turnId;
      message = { ...snapshot(this.state), turnId, reset: true };
      for (const s of stages.values()) {
        this.sent.set(`stage:${s.id}`, JSON.stringify(s));
      }
      for (const r of rows.values()) {
        this.sent.set(`row:${r.id}`, JSON.stringify(r));
      }
      if (turn) this.sent.set("turn", JSON.stringify(turn));
    } else {
      const changed = (kind, items) => items.filter((item) => {
        const sig = JSON.stringify(item);
        if (this.sent.get(`${kind}:${item.id}`) === sig) return false;
        this.sent.set(`${kind}:${item.id}`, sig);
        return true;
      });
      const turnSig = turn ? JSON.stringify(turn) : null;
      const turnChanged = turnSig !== this.sent.get("turn");
      if (turnChanged) this.sent.set("turn", turnSig);
      message = { type: "delta", turnId,
        turn: turnChanged ? turn : null,
        stages: changed("stage", [...stages.values()]),
        rows: changed("row", [...rows.values()]) };
      if (!message.turn && !message.stages.length
          && !message.rows.length) return;
    }
    for (const view of this.views) {
      try { view.webview.postMessage(message); }
      catch { this.views.delete(view); }
    }
  }

  postSnapshot(view) {
    try {
      view.webview.postMessage(
        { ...snapshot(this.state), turnId: this.state.turnId });
    } catch { this.views.delete(view); }
  }

  clear() {
    this.state = createState();
    this.sent.clear();
    this.sentTurnId = null;
    for (const view of this.views) this.postSnapshot(view);
  }

  resolveWebviewView(view) {
    this.views.add(view);
    view.onDidDispose(() => this.views.delete(view));
    view.webview.options = { enableScripts: true,
      localResourceRoots: [host.Uri.joinPath(
        this.context.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage(
      (msg) => this.onMessage(msg, view));
  }

  async onMessage(msg, view) {
    try {
      if (msg?.type === "openFile" && msg.path) {
        const doc = await host.workspace.openTextDocument(
          host.Uri.file(msg.path));
        const editor = await host.window.showTextDocument(doc);
        if (msg.line) {
          const pos = new host.Position(Math.max(0, msg.line - 1), 0);
          editor.selection = new host.Selection(pos, pos);
          editor.revealRange(new host.Range(pos, pos),
            host.TextEditorRevealType.InCenter);
        }
      } else if (msg?.type === "openUrl" && /^https?:\/\//.test(msg.url)) {
        await host.env.openExternal(host.Uri.parse(msg.url));
      } else if (msg?.type === "ready" && view) {
        this.postSnapshot(view);
      }
    } catch { /* target may not exist locally; panel stays usable */ }
  }

  html(webview) {
    const nonce = Math.random().toString(36).slice(2)
      + Math.random().toString(36).slice(2);
    const media = (name) => webview.asWebviewUri(host.Uri.joinPath(
      this.context.extensionUri, "media", name));
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${media("panel.css")}">
</head><body>
<div id="app"><p class="empty">Waiting for a Muse turn…</p></div>
<script nonce="${nonce}" src="${media("panel.js")}"></script>
</body></html>`;
  }

  dispose() { this.watcher?.close(); }
}

function activate(context) {
  const provider = new PanelProvider(context);
  // Same provider on every surface; all open views stay in sync.
  // Placement follows the pattern the Claude extension uses here:
  // a secondarySidebar container on editors >= 1.106 (Antigravity
  // included), so Muse sits on the right beside Antigravity's
  // agent panel and the two switch like Claude's; the activity
  // bar container is only the fallback for older editors, gated
  // by the context key below. Contributing into Antigravity's
  // internal agent container does not work -- the editor reports
  // that container does not exist for extensions and dumps the
  // view into Explorer with a warning badge.
  const [major, minor] = host.version.split(".").map(Number);
  if (!(major > 1 || (major === 1 && minor >= 106))) {
    host.commands.executeCommand("setContext",
      "musePanel:doesNotSupportSecondarySidebar", true);
  }
  const viewIds = ["muse.panel", "muse.panel.secondary",
    "muse.panel.bottom"];
  context.subscriptions.push(
    ...viewIds.map((id) => host.window.registerWebviewViewProvider(
      id, provider,
      { webviewOptions: { retainContextWhenHidden: true } })),
    // <view id>.focus is auto-provided by the editor for each view.
    host.commands.registerCommand("muse.panel.clear", () =>
      provider.clear()),
    provider,
  );
}

function deactivate() {}

module.exports = { activate, deactivate,
  _test: { createState, applyEvent, snapshot, eventsFile } };
