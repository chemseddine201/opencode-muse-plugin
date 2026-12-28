// Muse Panel extension host (0.8.0).
// Two inputs, one state, every event applied once (by its eid):
//   - live: SSE from the standalone plugin server (live-client.js),
//     each event the moment it is published;
//   - durable: the panel bus file, watched with fs.watch (event-driven,
//     no polling); it covers reloads and processes without the server.
// Keeps the last few turns (independent editor chats now run at the
// same time), shows one, offers the others as tabs, and forwards only
// changed items to every open panel webview via postMessage.
// All rendering code is ours; no Google code or assets.
// The plugin server runs separately, outside this extension;
// the panel only renders progress and never starts or stops it.

"use strict";
const host = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLiveClient } = require("./live-client.js");

const MAX_TURNS = 6;
const MAX_TABS = 6;
// Generic heartbeat titles never name a tab; the tab carries the
// real task name instead.
const GENERIC_TITLE = /^(muse is working|working|muse is thinking|muse|done|not working|started \d+ subagents?|muse is writing the reply|sending your request to muse|muse received the request|final report|later report from muse|turn failed)[.!]?$/i;

function tabTitle(st) {
  const stages = [...st.stages.values()].reverse();
  for (const s of stages) {
    if (s.title && !GENERIC_TITLE.test(s.title.trim())) return s.title;
  }
  const rows = [...st.rows.values()].reverse();
  for (const r of rows) {
    const name = r.task || r.title;
    if (name && !GENERIC_TITLE.test(String(name).trim())) return String(name);
  }
  const at = st.turn?.startedAt;
  if (at) {
    const d = new Date(at);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `Muse \u00b7 ${hh}:${mm}`;
  }
  return "Muse";
}
const MAX_EIDS = 20_000;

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

/**
 * Apply one bus event. Returns the key of the item it changed
 * ("turn", "stage:<id>", "row:<id>"), "reset" for a new turn, or
 * false when the event does not belong to the shown turn.
 */
function applyEvent(state, ev) {
  if (!ev || ev.v !== 1) return false;
  let reset = false;
  if (ev.kind === "turn" && ev.status === "running"
      && ev.turnId !== state.turnId) {
    state.turnId = ev.turnId;
    state.turn = null;
    state.stages.clear();
    state.rows.clear();
    reset = true;
  }
  if (ev.turnId !== state.turnId) return false;
  let key;
  if (ev.kind === "turn") { state.turn = ev; key = "turn"; }
  else if (ev.kind === "stage") {
    state.stages.set(ev.id, ev);
    key = `stage:${ev.id}`;
  } else if (ev.kind === "row") {
    state.rows.set(ev.id, ev);
    key = `row:${ev.id}`;
  } else return false;
  return reset ? "reset" : key;
}

function snapshot(state) {
  return { type: "snapshot", turn: state.turn,
    stages: [...state.stages.values()], rows: [...state.rows.values()] };
}

class PanelProvider {
  constructor(context) {
    this.context = context;
    this.turns = new Map(); // turnId -> state, oldest first
    this.state = createState(); // the shown turn's state
    this.pinned = false; // the user picked a tab
    this.eids = new Set();
    this.turnsSig = "";
    this.offset = 0;
    this.leftover = "";
    this.views = new Set();
    this.dirty = new Set(); // keys changed since the last post
    this.sent = new Map(); // kind:id -> signature last broadcast
    this.sentTurnId = null;
    this.watcher = null;
    this.file = eventsFile();
    this.readTail(true);
    this.watch();
    this.live = createLiveClient({
      onEvent: (ev) => { this.ingest(ev); this.flush(); } });
    this.live.connect();
  }

  /** Apply one event once, to its own turn. */
  ingest(ev) {
    if (!ev || ev.v !== 1 || !ev.turnId) return;
    if (ev.eid) {
      if (this.eids.has(ev.eid)) return;
      this.eids.add(ev.eid);
      if (this.eids.size > MAX_EIDS) this.eids = new Set([...this.eids].slice(-MAX_EIDS / 2));
    }
    let st = this.turns.get(ev.turnId);
    if (!st) {
      if (!(ev.kind === "turn" && ev.status === "running")) return;
      st = createState();
      this.turns.set(ev.turnId, st);
      // Evict the oldest turns except the shown one. Breaking out
      // when the shown turn was oldest let finished chats pile up
      // without bound (dozens of "Working" tabs).
      while (this.turns.size > MAX_TURNS) {
        const oldest = [...this.turns.keys()]
          .find((id) => id !== this.state.turnId);
        if (!oldest) break;
        this.turns.delete(oldest);
      }
      // Follow the newest turn unless the user picked one, or the one
      // shown is still running (two chats at once: the new one is a tab).
      const shownRunning = this.state.turn?.status === "running";
      if (!this.pinned && (!shownRunning || this.replaying)) this.show(ev.turnId);
    }
    const key = applyEvent(st, ev);
    if (st === this.state && key) {
      if (key === "reset") this.dirty.clear();
      else this.dirty.add(key);
    }
  }

  show(turnId) {
    const st = this.turns.get(turnId);
    if (!st) return;
    this.state = st;
    this.dirty.clear();
  }

  /** Post changed items of the shown turn, and the tab list if it changed. */
  flush() {
    if (this.dirty.size || this.state.turnId !== this.sentTurnId) this.post();
    // Tabs: running chats, the shown chat, and the newest finished
    // one. Older finished chats stay in memory (capped) but are not
    // displayed as rows of tabs.
    const entries = [...this.turns.entries()];
    const newestFinished = [...entries].reverse()
      .find(([, st]) => (st.turn?.status ?? "running") !== "running")?.[0];
    let tabs = entries
      .filter(([turnId, st]) => turnId === this.state.turnId
        || turnId === newestFinished
        || (st.turn?.status ?? "running") === "running")
      .map(([turnId, st]) => ({ turnId,
        status: st.turn?.status ?? "running",
        startedAt: st.turn?.startedAt ?? null,
        title: tabTitle(st) }));
    if (tabs.length > MAX_TABS) {
      const shownTab = tabs.find((t) => t.turnId === this.state.turnId);
      tabs = tabs.slice(-MAX_TABS);
      if (shownTab && !tabs.includes(shownTab)) tabs[0] = shownTab;
    }
    const sig = JSON.stringify([tabs, this.state.turnId]);
    if (sig === this.turnsSig) return;
    this.turnsSig = sig;
    for (const view of this.views) {
      try { view.webview.postMessage({ type: "turns", turns: tabs, shown: this.state.turnId }); }
      catch { this.views.delete(view); }
    }
  }

  watch() {
    const dir = path.dirname(this.file);
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* read-only */ }
    const onChange = () => { this.readTail(false); this.live?.poke(); };
    try {
      this.watcher = fs.watch(dir, (_event, name) => {
        if (!name || name === path.basename(this.file)) onChange();
      });
    } catch { this.watcher = null; }
  }

  /** Read only appended bytes; truncation/rotation resets offset. */
  readTail(initial) {
    this.replaying = initial;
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
    for (const line of lines) {
      if (!line.trim()) continue;
      try { this.ingest(JSON.parse(line)); }
      catch { /* one malformed line never breaks the panel */ }
    }
    this.flush();
  }

  // Broadcast only what changed since the last post (atomic
  // updates end to end): only the items named in the dirty set
  // are looked at, never the whole turn. A new turn resets every
  // view. A view that just opened gets one full snapshot, then
  // deltas.
  post() {
    const { turnId, turn, stages, rows } = this.state;
    const dirty = this.dirty;
    this.dirty = new Set();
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
      const turnSig = turn && dirty.has("turn")
        ? JSON.stringify(turn) : this.sent.get("turn") ?? null;
      const turnChanged = turnSig !== this.sent.get("turn");
      if (turnChanged) this.sent.set("turn", turnSig);
      const pick = (kind, map) => [...dirty]
        .filter((k) => k.startsWith(`${kind}:`))
        .map((k) => map.get(k.slice(kind.length + 1)))
        .filter(Boolean);
      message = { type: "delta", turnId,
        turn: turnChanged ? turn : null,
        stages: changed("stage", pick("stage", stages)),
        rows: changed("row", pick("row", rows)) };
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
    this.turns.clear();
    this.pinned = false;
    this.turnsSig = "";
    this.state = createState();
    this.dirty.clear();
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
      } else if (msg?.type === "clear") {
        this.clear();
      } else if (msg?.type === "ready" && view) {
        this.postSnapshot(view);
        this.turnsSig = "";
        this.flush();
      } else if (msg?.type === "showTurn" && this.turns.has(msg.turnId)) {
        this.pinned = msg.turnId !== [...this.turns.keys()].pop();
        this.show(msg.turnId);
        this.flush();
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
<script nonce="${nonce}" src="${media("panel-render.js")}"></script>
<script nonce="${nonce}" src="${media("panel.js")}"></script>
</body></html>`;
  }

  dispose() { this.watcher?.close(); this.live?.close(); }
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
  _test: { createState, applyEvent, snapshot, eventsFile, PanelProvider } };
