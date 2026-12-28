// Muse Panel extension host (0.8.10). Two inputs, one state,
// every event applied once (by its eid): live SSE from the plugin
// server, and the durable panel bus file (fs.watch, no polling).
// One box per main task; only changed items reach the webview.

"use strict";
const host = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLiveClient } = require("./live-client.js");
const { createConfirm } = require("./panel-confirm.js");
const { createGroup, applyGroupEvent, mergedTurn, taskTitle,
  snapshot, systemParentGroup } = require("./panel-groups.js");

const MAX_GROUPS = 20;
const MAX_EIDS = 20_000;

function eventsFile() {
  const configured = host.workspace
    .getConfiguration("musePanel").get("eventsFile");
  if (configured) return configured;
  const base = process.env.XDG_CONFIG_HOME
    || path.join(os.homedir(), ".config");
  return path.join(base, "opencode-muse-plugin", "panel-events.ndjson");
}

/** Parse a webview file reference; null for anything unsafe. */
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
    this.turns = new Map(); // groupId -> group, chronological
    this.eids = new Set();
    this.seq = 0; // global arrival order for merged timelines
    this.turnGroup = new Map(); // legacy events: turnId -> groupId
    this.groupAlias = new Map(); // subagent groupId -> main groupId
    this.lastLegacyGroup = null;
    this.orderSig = "";
    this.offset = 0;
    this.leftover = "";
    this.views = new Set();
    this.dirty = new Map(); // turnId -> Set of changed keys
    this.sent = new Map(); // turnId -> Map kind:id -> signature
    this.watcher = null;
    this.file = eventsFile();
    // Delete/clear memory, beside the events file so both
    // editors share it: deleted main tasks never come back from
    // old events, while a later continue (new turn) still shows.
    this.stateFile = path.join(path.dirname(this.file),
      "panel-state.json");
    this.panelState = { clearedAt: 0, clearedTurnIds: [],
      deleted: {} };
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (saved && typeof saved === "object") {
        this.panelState = { clearedAt: saved.clearedAt ?? 0,
          clearedTurnIds: saved.clearedTurnIds ?? [],
          deleted: saved.deleted ?? {} };
      }
    } catch { /* first run */ }
    this.readTail(true);
    this.watch();
    this.live = createLiveClient({
      onEvent: (ev) => { this.ingest(ev); this.flush(); } });
    this.live.connect();
  }

  /** Group of an event (subagent chats alias to their main). */
  groupOf(ev) {
    if (ev.groupId) {
      const alias = this.groupAlias?.get(ev.groupId);
      if (alias) return alias;
      const parent = systemParentGroup(this.turns, ev);
      if (parent) {
        this.groupAlias.set(ev.groupId, parent);
        return parent;
      }
      return ev.groupId;
    }
    this.turnGroup ??= new Map();
    const known = this.turnGroup.get(ev.turnId);
    if (known) return known;
    let groupId;
    if (ev.kind === "turn" && ev.prompt) groupId = ev.turnId;
    else groupId = this.lastLegacyGroup ?? ev.turnId;
    this.turnGroup.set(ev.turnId, groupId);
    if (ev.kind === "turn" && ev.prompt) {
      this.lastLegacyGroup = groupId;
    }
    return groupId;
  }

  /** Deleted/cleared main tasks stay gone on replay. */
  suppressed(ev, groupId) {
    const at = ev.at ?? ev.startedAt ?? 0;
    const st = this.panelState
      ?? { clearedAt: 0, clearedTurnIds: [], deleted: {} };
    if (st.clearedTurnIds.includes(ev.turnId)) return true;
    if (st.clearedAt && at && at <= st.clearedAt) return true;
    const del = st.deleted[groupId] ?? Object.values(st.deleted)
      .find((d) => d.turnIds?.includes(ev.turnId));
    if (del && (del.turnIds?.includes(ev.turnId)
        || (at && at <= del.at))) return true;
    return false;
  }

  savePanelState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile,
        JSON.stringify(this.panelState));
    } catch { /* panel stays usable without persistence */ }
  }

  /** Apply one event once, to its main task (whole chat). */
  ingest(ev) {
    if (!ev || ev.v !== 1 || !ev.turnId) return;
    if (ev.eid) {
      if (this.eids.has(ev.eid)) return;
      this.eids.add(ev.eid);
      if (this.eids.size > MAX_EIDS) this.eids = new Set([...this.eids].slice(-MAX_EIDS / 2));
    }
    const groupId = this.groupOf(ev);
    if (this.suppressed(ev, groupId)) return;
    let st = this.turns.get(groupId);
    if (!st) {
      if (!(ev.kind === "turn" && ev.status === "running")) return;
      st = createGroup(groupId);
      this.turns.set(groupId, st);
      // Cap retained boxes: evict the oldest finished main task
      // first, so a running one is never dropped under the user.
      while (this.turns.size > MAX_GROUPS) {
        const entries = [...this.turns.entries()];
        const victim = entries.find(([, t]) =>
          (mergedTurn(t)?.status ?? "running") !== "running")?.[0]
          ?? entries[0][0];
        this.turns.delete(victim);
        this.dirty.delete(victim);
        this.sent.delete(victim);
      }
    }
    const key = applyGroupEvent(st, ev, this.seq = (this.seq ?? 0) + 1);
    if (key) {
      if (!this.dirty.has(groupId)) {
        this.dirty.set(groupId, new Set());
      }
      this.dirty.get(groupId).add(key);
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
    if (dirty.has("turn")) {
      const merged = mergedTurn(st);
      const turnSig = JSON.stringify(merged);
      if (merged && sent.get("turn") !== turnSig) {
        sent.set("turn", turnSig);
        turn = merged;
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

  // Clear/delete/cancel: confirmable only (panel-confirm.js).
  confirmations() {
    return createConfirm(host, {
      turns: this.turns,
      titleOf: (id) => this.turns.has(id)
        ? (snapshot(this.turns.get(id)).title || "this task")
        : "this task",
      statusOf: (id) => this.turns.has(id)
        ? snapshot(this.turns.get(id)).turn.status : null,
      clear: () => this.clear(),
      deleteGroup: (id) => this.deleteGroup(id),
      cancelGroup: (id) => this.cancelGroup(id) }); }
  clearConfirmed() { return this.confirmations()
    .clearConfirmed(); }
  deleteConfirmed(id) { return this.confirmations()
    .deleteConfirmed(id); }
  cancelConfirmed(id) { return this.confirmations()
    .cancelConfirmed(id); }

  /** Clear all main tasks; remembered, old events stay gone. */
  clear() {
    const ids = new Set(this.panelState.clearedTurnIds);
    for (const st of this.turns.values()) {
      for (const id of st.turnIds) ids.add(id);
    }
    this.panelState.clearedAt = Date.now();
    this.panelState.clearedTurnIds = [...ids].slice(-500);
    this.savePanelState();
    this.turns.clear();
    this.groupAlias?.clear();
    this.orderSig = "";
    this.dirty.clear();
    this.sent.clear();
    for (const view of this.views) this.postSnapshot(view);
  }

  /** Delete one main task; remembered across reloads. */
  deleteGroup(groupId) {
    const st = this.turns.get(groupId);
    this.panelState.deleted[groupId] = { at: Date.now(),
      turnIds: st ? [...st.turnIds] : [] };
    this.savePanelState();
    this.turns.delete(groupId);
    for (const [k, v] of this.groupAlias ?? []) {
      if (v === groupId) this.groupAlias.delete(k);
    }
    this.dirty.delete(groupId);
    this.sent.delete(groupId);
    this.orderSig = "";
    for (const view of this.views) this.postSnapshot(view);
    this.flush();
  }

  /** Cancel a running main task: the server aborts the real
   * turn; only a confirmed abort marks the box canceled. */
  async cancelGroup(groupId) {
    let canceled = await this.live?.cancel(groupId);
    for (const [k, v] of this.groupAlias ?? []) {
      if (v === groupId) {
        canceled = (canceled ?? 0) + ((await this.live?.cancel(k)) ?? 0);
      }
    }
    if (!canceled) return false;
    const st = this.turns.get(groupId);
    if (st) {
      for (const [turnId, t] of st.turns) {
        if (t.status === "running") {
          st.turns.set(turnId, { ...t, status: "canceled",
            endedAt: Date.now() });
        }
      }
      if (!this.dirty.has(groupId)) {
        this.dirty.set(groupId, new Set());
      }
      this.dirty.get(groupId).add("turn");
      this.flush();
    }
    return true;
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
        await this.clearConfirmed();
      } else if (msg?.type === "deleteTask" && msg.turnId) {
        await this.deleteConfirmed(String(msg.turnId));
      } else if (msg?.type === "cancelTask" && msg.turnId) {
        await this.cancelConfirmed(String(msg.turnId));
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
  // Secondary sidebar on editors >= 1.106; activity bar is the
  // fallback for older editors, gated by the context key below.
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
      provider.clearConfirmed()),
    provider,
  );
}

function deactivate() {}

module.exports = { activate, deactivate,
  _test: { createGroup, applyGroupEvent, mergedTurn, snapshot,
    taskTitle, eventsFile, PanelProvider, parseFileRef, resolveFile } };
