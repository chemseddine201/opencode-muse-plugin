// Muse Panel extension host (0.8.4).
// Two inputs, one state, every event applied once (by its eid):
//   - live: SSE from the standalone plugin server (live-client.js),
//     each event the moment it is published;
//   - durable: the panel bus file, watched with fs.watch (event-driven,
//     no polling); it covers reloads and processes without the server.
// Keeps the recent turns (independent editor chats now run at the
// same time) in chronological order; the webview renders one box
// per task in a single column, content under its own task. Only
// changed items are forwarded to every open panel webview.
// All rendering code is ours; no Google code or assets.
// The plugin server runs separately, outside this extension;
// the panel only renders progress and never starts or stops it.

"use strict";
const host = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLiveClient } = require("./live-client.js");

const MAX_TURNS = 20;
// Generic heartbeat titles never name a task box; the box carries
// the real task name instead.
const GENERIC_TITLE = /^(muse is working|working|muse is thinking|muse|done|not working|started \d+ subagents?|muse is writing the reply|sending your request to muse|muse received the request|final report|later report from muse|turn failed)[.!]?$/i;

function taskTitle(st) {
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

/** One task's state: stages and rows keyed by id, order preserved. */
function createState(turnId = null) {
  return { turnId, turn: null, stages: new Map(), rows: new Map() };
}

/**
 * Apply one bus event to its own task. Returns the key of the item
 * it changed ("turn", "stage:<id>", "row:<id>"), or false when the
 * event does not belong to this task.
 */
function applyEvent(state, ev) {
  if (!ev || ev.v !== 1) return false;
  if (state.turnId == null && ev.kind === "turn"
      && ev.status === "running") state.turnId = ev.turnId;
  if (ev.turnId !== state.turnId) return false;
  if (ev.kind === "turn") { state.turn = ev; return "turn"; }
  if (ev.kind === "stage") {
    state.stages.set(ev.id, ev);
    return `stage:${ev.id}`;
  }
  if (ev.kind === "row") {
    state.rows.set(ev.id, ev);
    return `row:${ev.id}`;
  }
  return false;
}

function snapshot(state) {
  return { turnId: state.turnId, title: taskTitle(state),
    turn: state.turn, stages: [...state.stages.values()],
    rows: [...state.rows.values()] };
}


/**
 * Parse a file reference from the webview: plain path, file://
 * URL, optional #L<line>[-<end>] and :<line>[:<column>] suffixes.
 * Returns { path, line, column } or null for anything unsafe or
 * not a file reference (other schemes, device paths, NUL).
 */
function parseFileRef(raw, line, column) {
  if (typeof raw !== "string") return null;
  let ref = raw.trim();
  if (!ref || ref.includes("\0") || ref.length > 4096) return null;
  let ln = Number.isInteger(line) ? line : null;
  let col = Number.isInteger(column) ? column : null;
  const hash = ref.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hash) { ln ??= Number(hash[1]); ref = ref.slice(0, hash.index); }
  if (/^file:/i.test(ref)) {
    try {
      const url = new URL(ref);
      if (url.hostname && url.hostname !== "localhost") return null;
      ref = decodeURIComponent(url.pathname);
      if (/^\/[a-zA-Z]:\//.test(ref)) ref = ref.slice(1);
    } catch { return null; }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)
      && !/^[a-zA-Z]:[\\/]/.test(ref)) {
    return null; // http:, javascript:, data:, ... never files
  } else {
    try { ref = decodeURIComponent(ref); } catch { /* keep raw */ }
  }
  const suffix = ref.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (suffix && !/^[a-zA-Z]:$/.test(suffix[1])) {
    ref = suffix[1];
    ln ??= Number(suffix[2]);
    col ??= suffix[3] ? Number(suffix[3]) : null;
  }
  if (!ref || /^\\\\[?.]\\/.test(ref)) return null; // device paths
  const clamp = (n) => (Number.isFinite(n) && n > 0
    ? Math.min(Math.floor(n), 10_000_000) : null);
  return { path: ref, line: clamp(ln), column: clamp(col) };
}

const isFile = (p) => {
  try { return fs.statSync(p).isFile(); } catch { return false; }
};

/**
 * Resolve a parsed reference to a real file on disk. Absolute
 * paths must exist as files; relative paths resolve inside the
 * open workspace folders only (no escaping them), then by a
 * unique workspace search for the same relative tail.
 */
async function resolveFile(ref) {
  if (!ref) return null;
  const folders = (host.workspace.workspaceFolders ?? [])
    .map((f) => f.uri.fsPath);
  if (path.isAbsolute(ref.path) || /^[a-zA-Z]:[\\/]/.test(ref.path)) {
    return isFile(ref.path) ? ref.path : null;
  }
  const rel = ref.path.replace(/^\.[\\/]/, "");
  for (const root of folders) {
    const candidate = path.resolve(root, rel);
    const inside = candidate === root
      || candidate.startsWith(root + path.sep);
    if (inside && isFile(candidate)) return candidate;
  }
  if (typeof host.workspace.findFiles === "function"
      && !rel.includes("..")) {
    const glob = "**/" + rel.replace(/\\/g, "/")
      .replace(/[{}\[\]*?]/g, "\\$&");
    try {
      const found = await host.workspace.findFiles(glob, null, 2);
      const files = found.map((u) => u.fsPath).filter(isFile);
      if (files.length === 1) return files[0];
    } catch { /* search unavailable; stay unresolved */ }
  }
  return null;
}

class PanelProvider {
  constructor(context) {
    this.context = context;
    this.turns = new Map(); // turnId -> state, chronological
    this.eids = new Set();
    this.orderSig = "";
    this.offset = 0;
    this.leftover = "";
    this.views = new Set();
    this.dirty = new Map(); // turnId -> Set of changed keys
    this.sent = new Map(); // turnId -> Map kind:id -> signature
    this.watcher = null;
    this.file = eventsFile();
    this.readTail(true);
    this.watch();
    this.live = createLiveClient({
      onEvent: (ev) => { this.ingest(ev); this.flush(); } });
    this.live.connect();
  }

  /** Apply one event once, to its own task box. */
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
      st = createState(ev.turnId);
      this.turns.set(ev.turnId, st);
      // Cap retained boxes: evict the oldest finished task first,
      // so running tasks are never dropped from under the user.
      while (this.turns.size > MAX_TURNS) {
        const entries = [...this.turns.entries()];
        const victim = entries.find(([, t]) =>
          (t.turn?.status ?? "running") !== "running")?.[0]
          ?? entries[0][0];
        this.turns.delete(victim);
        this.dirty.delete(victim);
        this.sent.delete(victim);
      }
    }
    const key = applyEvent(st, ev);
    if (key) {
      if (!this.dirty.has(ev.turnId)) {
        this.dirty.set(ev.turnId, new Set());
      }
      this.dirty.get(ev.turnId).add(key);
    }
  }

  /** Post the task order if it changed, then each task's delta. */
  flush() {
    const turnIds = [...this.turns.keys()];
    const sig = JSON.stringify(turnIds);
    if (sig !== this.orderSig) {
      this.orderSig = sig;
      this.broadcast({ type: "order", turnIds });
    }
    for (const turnId of [...this.dirty.keys()]) this.post(turnId);
  }

  broadcast(message) {
    for (const view of this.views) {
      try { view.webview.postMessage(message); }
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

  // Broadcast only what changed in this task since the last post
  // (atomic updates end to end): only the items named in its dirty
  // set are looked at, never the whole task, and never another
  // task. A view that just opened gets one full snapshot of every
  // task box, then deltas.
  post(turnId) {
    const st = this.turns.get(turnId);
    const dirty = this.dirty.get(turnId) ?? new Set();
    this.dirty.delete(turnId);
    if (!st) return;
    if (!this.sent.has(turnId)) this.sent.set(turnId, new Map());
    const sent = this.sent.get(turnId);
    const changed = (kind, map) => [...dirty]
      .filter((k) => k.startsWith(`${kind}:`))
      .map((k) => map.get(k.slice(kind.length + 1)))
      .filter(Boolean)
      .filter((item) => {
        const itemSig = JSON.stringify(item);
        if (sent.get(`${kind}:${item.id}`) === itemSig) return false;
        sent.set(`${kind}:${item.id}`, itemSig);
        return true;
      });
    const title = taskTitle(st);
    const titleChanged = sent.get("title") !== title;
    if (titleChanged) sent.set("title", title);
    let turn = null;
    if (dirty.has("turn") && st.turn) {
      const turnSig = JSON.stringify(st.turn);
      if (sent.get("turn") !== turnSig) {
        sent.set("turn", turnSig);
        turn = st.turn;
      }
    }
    const message = { type: "delta", turnId, title, turn,
      stages: changed("stage", st.stages),
      rows: changed("row", st.rows) };
    if (!turn && !titleChanged && !message.stages.length
        && !message.rows.length) return;
    this.broadcast(message);
  }

  postSnapshot(view) {
    try {
      view.webview.postMessage({ type: "snapshotAll",
        tasks: [...this.turns.values()].map(snapshot) });
    } catch { this.views.delete(view); }
  }

  clear() {
    this.turns.clear();
    this.orderSig = "";
    this.dirty.clear();
    this.sent.clear();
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
        const ref = parseFileRef(msg.path, msg.line, msg.column);
        const file = await resolveFile(ref);
        if (!file) return; // only real files open, nothing else
        const doc = await host.workspace.openTextDocument(
          host.Uri.file(file));
        const editor = await host.window.showTextDocument(doc,
          { preview: false });
        if (ref.line) {
          const pos = new host.Position(ref.line - 1,
            Math.max(0, (ref.column ?? 1) - 1));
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
        this.orderSig = "";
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
<script nonce="${nonce}" src="${media("panel-markdown.js")}"></script>
<script nonce="${nonce}" src="${media("panel-calls.js")}"></script>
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
  _test: { createState, applyEvent, snapshot, taskTitle, eventsFile, PanelProvider, parseFileRef, resolveFile } };
