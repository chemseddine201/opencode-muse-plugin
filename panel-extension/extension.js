// Muse Panel extension host (0.5.0).
// Watches the opencode-muse-plugin panel bus file with fs.watch
// (event-driven, no polling), keeps the latest turn's stages/rows,
// and forwards them to every open panel webview via postMessage — the
// same surface pattern Antigravity uses for its progress card.
// All rendering code is ours; no Google code or assets.

"use strict";
const host = require("vscode");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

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

const SERVER_CONFIG_KEY = "musePanel.serverConfig";
const DEFAULT_SERVER_CONFIG = { computerUse: true, logPath: "",
  port: "", extendPort: "", computerUsePort: "" };

function cleanServerConfig(raw) {
  const cfg = { ...DEFAULT_SERVER_CONFIG, ...(raw ?? {}) };
  cfg.computerUse = cfg.computerUse !== false;
  cfg.logPath = String(cfg.logPath ?? "").trim().slice(0, 500);
  for (const k of ["port", "extendPort", "computerUsePort"]) {
    const n = Number(cfg[k]);
    cfg[k] = Number.isInteger(n) && n > 0 && n < 65536 ? String(n) : "";
  }
  return cfg;
}

function serverArgs(cfg) {
  const args = ["serve-extend"];
  if (cfg.computerUse) args.push("--computer-use");
  if (cfg.logPath) args.push("--log", cfg.logPath);
  if (cfg.port) args.push("--port", cfg.port);
  if (cfg.extendPort) args.push("--extend-port", cfg.extendPort);
  if (cfg.computerUse && cfg.computerUsePort) {
    args.push("--computer-use-port", cfg.computerUsePort);
  }
  return args;
}

function portListening(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(400, () => done(false));
  });
}

/**
 * The plugin server, included in the extension: install-panel
 * bundles the plugin runtime under plugin/, and the panel's
 * Start/Stop button runs serve-extend as a child process -- no
 * command line needed in Antigravity. The CLI path stays for
 * OpenCode (plugin only, no extension); this button is additive.
 * A server already running externally is reported, never killed:
 * Stop only ever stops the child this extension started.
 */
class ServerManager {
  constructor(context, broadcast) {
    this.context = context;
    this.broadcast = broadcast;
    this.child = null;
    this.status = "stopped"; // stopped|starting|running|external|error
    this.detail = "";
    this.log = [];
    this.config = cleanServerConfig(
      context.globalState.get(SERVER_CONFIG_KEY));
    if (!this.config.logPath) {
      this.config.logPath = path.join(path.dirname(eventsFile()),
        "muse-turns.log");
    }
  }

  state() {
    return { type: "server", status: this.status,
      pid: this.child?.pid ?? null, detail: this.detail,
      config: this.config, log: this.log.slice(-6) };
  }

  set(status, detail = "") {
    this.status = status;
    this.detail = detail;
    this.broadcast(this.state());
  }

  async probe() {
    if (this.child) return;
    const port = Number(this.config.extendPort) || 8788;
    const proxy = Number(this.config.port) || 8787;
    const up = await portListening(port) || await portListening(proxy);
    if (up && this.status !== "external") {
      this.set("external",
        "Server already running (started outside the panel)");
    } else if (!up && this.status === "external") {
      this.set("stopped");
    }
  }

  saveConfig(raw) {
    this.config = cleanServerConfig(raw);
    if (!this.config.logPath) {
      this.config.logPath = path.join(path.dirname(eventsFile()),
        "muse-turns.log");
    }
    void this.context.globalState.update(
      SERVER_CONFIG_KEY, this.config);
    this.broadcast(this.state());
    void this.probe();
  }

  pluginBin() {
    const configured = host.workspace
      .getConfiguration("musePanel").get("pluginDir");
    const dir = configured
      || path.join(this.context.extensionPath, "plugin");
    return path.join(dir, "bin", "opencode-muse-plugin.js");
  }

  async start() {
    if (this.child || this.status === "starting") return;
    await this.probe();
    if (this.status === "external") return; // never double-start
    const bin = this.pluginBin();
    if (!fs.existsSync(bin)) {
      this.set("error", "Bundled plugin missing at " + bin
        + " -- reinstall with install-panel");
      return;
    }
    const nodePath = host.workspace
      .getConfiguration("musePanel").get("nodePath");
    const exe = nodePath || process.execPath;
    const env = { ...process.env };
    if (!nodePath) env.ELECTRON_RUN_AS_NODE = "1";
    this.log = [];
    this.set("starting", "Starting serve-extend...");
    let child;
    try {
      child = spawn(exe, [bin, ...serverArgs(this.config)], {
        cwd: path.dirname(path.dirname(bin)), env,
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      this.set("error", String(e?.message ?? e));
      return;
    }
    this.child = child;
    let ready = false;
    const onData = (d) => {
      for (const line of String(d).split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        this.log.push(clean.slice(0, 240));
        if (/extend proxy listening|proxy listening/.test(clean)
            && !ready) {
          ready = true;
          this.set("running", clean);
        }
      }
      this.log = this.log.slice(-12);
      if (!ready) this.broadcast(this.state());
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => {
      if (this.child === child) this.child = null;
      this.set("error", String(e?.message ?? e));
    });
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.status === "stopping") this.set("stopped");
      else this.set(code === 0 ? "stopped" : "error",
        "Server exited (code " + code + ")"
        + (this.log.length ? ": " + this.log[this.log.length - 1] : ""));
    });
    setTimeout(() => {
      if (this.child === child && !ready) {
        this.set("error", "Server did not report listening in 25s"
          + (this.log.length
            ? ": " + this.log[this.log.length - 1] : ""));
      }
    }, 25_000).unref?.();
  }

  stop() {
    const child = this.child;
    if (!child) return; // external servers are never killed here
    this.set("stopping", "Stopping...");
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"],
        { windowsHide: true });
    } else {
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* gone */ }
      }, 5_000).unref?.();
    }
  }

  dispose() { if (this.child) this.stop(); }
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
    this.server = new ServerManager(context, (msg) => {
      for (const view of this.views) {
        try { view.webview.postMessage(msg); }
        catch { this.views.delete(view); }
      }
    });
    this.readTail(true);
    this.watch();
    void this.server.probe();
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
      view.webview.postMessage(this.server.state());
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
        void this.server.probe();
      } else if (msg?.type === "serverStart") {
        if (msg.config) this.server.saveConfig(msg.config);
        await this.server.start();
      } else if (msg?.type === "serverStop") {
        this.server.stop();
      } else if (msg?.type === "serverConfig") {
        this.server.saveConfig(msg.config);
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

  dispose() { this.watcher?.close(); this.server.dispose(); }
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
    host.commands.registerCommand("muse.panel.server.start", () =>
      provider.server.start()),
    host.commands.registerCommand("muse.panel.server.stop", () =>
      provider.server.stop()),
    provider,
  );
}

function deactivate() {}

module.exports = { activate, deactivate,
  _test: { createState, applyEvent, snapshot, eventsFile,
    cleanServerConfig, serverArgs } };
