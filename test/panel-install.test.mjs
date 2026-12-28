import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultExtensionsDir, installPanel, panelInstallTarget, panelSourceDir,
} from "../src/panel-install.js";
import { parseArgs } from "../src/installer-cli.js";

// Simulates the editor CLI's own extension list: every editor CLI
// answers --list-extensions --show-versions with id@version lines.
function listed(args) {
  return args.includes("--list-extensions")
    ? { status: 0, stdout: "chemseddine201.muse-panel@0.1.0\n", stderr: "" }
    : null;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "panel-install-"));
  const sourceDir = join(root, "panel-extension");
  mkdirSync(join(sourceDir, "media"), { recursive: true });
  writeFileSync(join(sourceDir, "package.json"), JSON.stringify({
    publisher: "chemseddine201", name: "muse-panel", version: "0.1.0",
  }));
  writeFileSync(join(sourceDir, "extension.js"), "// host\n");
  writeFileSync(join(sourceDir, "media", "panel.js"), "// webview\n");
  return { root, sourceDir, extensionsDir: join(root, "extensions") };
}

test("install-panel copies the extension automatically, no manual copy", () => {
  const { sourceDir, extensionsDir } = fixture();
  const logs = [];
  const result = installPanel({
    sourceDir, extensionsDir, log: (l) => logs.push(l),
  });
  assert.equal(result.target,
    join(extensionsDir, "chemseddine201.muse-panel-0.1.0"));
  assert.equal(result.backupPath, null);
  assert.ok(existsSync(join(result.target, "extension.js")));
  assert.ok(existsSync(join(result.target, "media", "panel.js")));
  assert.match(logs.join("\n"), /installed to/);
});

test("install-panel backs up a previous install instead of deleting it", () => {
  const { sourceDir, extensionsDir } = fixture();
  const first = installPanel({ sourceDir, extensionsDir, log: () => {} });
  writeFileSync(join(first.target, "marker.txt"), "old");
  const second = installPanel({
    sourceDir, extensionsDir, log: () => {},
    now: new Date(2026, 11, 28, 3, 45, 0),
  });
  assert.ok(second.backupPath);
  assert.match(second.backupPath, /\.bak-20261228-034500$/);
  assert.equal(readFileSync(join(second.backupPath, "marker.txt"), "utf8"),
    "old");
  assert.ok(!existsSync(join(second.target, "marker.txt")));
  assert.ok(existsSync(join(second.target, "extension.js")));
});

test("install-panel dry-run writes nothing", () => {
  const { sourceDir, extensionsDir } = fixture();
  const result = installPanel({
    sourceDir, extensionsDir, dryRun: true, log: () => {},
  });
  assert.equal(result.dryRun, true);
  assert.ok(!existsSync(extensionsDir));
});

test("install-panel refuses a target that is not a directory", () => {
  const { sourceDir, extensionsDir } = fixture();
  mkdirSync(extensionsDir, { recursive: true });
  const { target } = panelInstallTarget({ sourceDir, extensionsDir });
  writeFileSync(target, "not a directory");
  assert.throws(
    () => installPanel({ sourceDir, extensionsDir, log: () => {} }),
    /not a directory/);
});

test("default extensions dir honors the env override", () => {
  assert.equal(
    defaultExtensionsDir({ OPENCODE_MUSE_PLUGIN_EXTENSIONS_DIR: "/x/ext" }, "/home/u"),
    "/x/ext");
  assert.match(defaultExtensionsDir({}, "/home/u"), /extensions$/);
});

test("shipped panel-extension is the default source and is complete", () => {
  const sourceDir = panelSourceDir();
  assert.match(sourceDir, /panel-extension$/);
  const { manifest } = panelInstallTarget({
    sourceDir, extensionsDir: "/tmp/ext",
  });
  assert.equal(manifest.name, "muse-panel");
  assert.ok(existsSync(join(sourceDir, "extension.js")));
});

test("CLI parses install-panel with --dry-run and --extensions-dir", () => {
  const opts = parseArgs(["install-panel", "--dry-run",
    "--extensions-dir", "D:/ext"]);
  assert.equal(opts.command, "install-panel");
  assert.equal(opts.dryRun, true);
  assert.equal(opts.extensionsDir, "D:/ext");
  assert.equal(parseArgs(["install-panel", "--extensions-dir=D:/e2"])
    .extensionsDir, "D:/e2");
});
test("detectEditors finds Antigravity IDE first, then the other editor", async () => {
  const { detectEditors } = await import("../src/panel-install.js");
  const root = mkdtempSync(join(tmpdir(), "panel-editors-"));
  mkdirSync(join(root, ".antigravity-ide"), { recursive: true });
  mkdirSync(join(root, ".vscode"), { recursive: true });
  const editors = detectEditors({}, root);
  assert.deepEqual(editors.map((e) => e.id), ["antigravity-ide", "editor"]);
  assert.match(editors[0].extensionsDir, /\.antigravity-ide[\\/]extensions$/);
});

test("buildVsix packages a real vsix with manifest and extension files", async () => {
  const { buildVsix, panelManifest } = await import("../src/panel-install.js");
  const { sourceDir, root } = fixture();
  const out = join(root, "muse-panel.vsix");
  buildVsix(sourceDir, panelManifest(sourceDir), out);
  const bytes = readFileSync(out);
  assert.equal(bytes.subarray(0, 2).toString(), "PK");
  const text = bytes.toString("latin1");
  assert.match(text, /extension\.vsixmanifest/);
  assert.match(text, /extension\/package\.json/);
  assert.match(text, /extension\/media\/panel\.js/);
  assert.match(text, /Publisher="chemseddine201"/);
});

test("copy install registers in extensions.json and clears .obsolete", () => {
  const { sourceDir, extensionsDir } = fixture();
  mkdirSync(extensionsDir, { recursive: true });
  writeFileSync(join(extensionsDir, ".obsolete"),
    JSON.stringify({ "chemseddine201.muse-panel-0.1.0": true }));
  writeFileSync(join(extensionsDir, "extensions.json"), "[]");
  installPanel({ sourceDir, extensionsDir, log: () => {} });
  const registry = JSON.parse(
    readFileSync(join(extensionsDir, "extensions.json"), "utf8"));
  assert.equal(registry.length, 1);
  assert.equal(registry[0].identifier.id, "chemseddine201.muse-panel");
  assert.equal(registry[0].relativeLocation,
    "chemseddine201.muse-panel-0.1.0");
  const obsolete = JSON.parse(
    readFileSync(join(extensionsDir, ".obsolete"), "utf8"));
  assert.ok(!("chemseddine201.muse-panel-0.1.0" in obsolete));
});

test("default install uses each editor CLI and installs into both", () => {
  const { sourceDir, root } = fixture();
  const home = join(root, "home");
  mkdirSync(join(home, ".antigravity-ide", "extensions"),
    { recursive: true });
  mkdirSync(join(home, ".vscode", "extensions"), { recursive: true });
  const calls = [];
  const runCli = (cli, args) => {
    if (listed(args)) return listed(args);
    calls.push([cli, ...args]);
    // Simulate the editor CLI: unpack + register.
    const dataDir = cli.startsWith("antigravity")
      ? ".antigravity-ide" : ".vscode";
    const extDir = join(home, dataDir, "extensions");
    const folder = "chemseddine201.muse-panel-0.1.0";
    mkdirSync(join(extDir, folder), { recursive: true });
    writeFileSync(join(extDir, folder, "package.json"), "{}");
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([{
      identifier: { id: "chemseddine201.muse-panel" },
      version: "0.1.0", relativeLocation: folder,
    }]));
    return { status: 0, stdout: "successfully installed", stderr: "" };
  };
  const result = installPanel({
    sourceDir, env: {}, home, runCli, log: () => {},
  });
  assert.equal(result.installs.length, 2);
  assert.deepEqual(result.installs.map((i) => i.editor),
    ["antigravity-ide", "editor"]);
  assert.ok(result.installs.every((i) => i.method.startsWith("cli:")));
  assert.ok(calls.every((c) => c.includes("--install-extension")));
  assert.ok(calls[0][0].startsWith("antigravity"));
});

test("CLI failure copies nothing and prints the one command to run", () => {
  const { sourceDir, root } = fixture();
  const home = join(root, "home");
  mkdirSync(join(home, ".antigravity-ide", "extensions"),
    { recursive: true });
  const logs = [];
  assert.throws(() => installPanel({
    sourceDir, env: {}, home, log: (l) => logs.push(l),
    runCli: () => ({ status: 1, stdout: "", stderr: "boom" }),
  }), /no editor registered the panel/);
  assert.ok(!existsSync(join(home, ".antigravity-ide", "extensions",
    "chemseddine201.muse-panel-0.1.0")), "nothing copied");
  const text = logs.join("\n");
  assert.match(text, /NOT installed into antigravity-ide/);
  assert.match(text, /--install-extension ".*chemseddine201\.muse-panel-0\.1\.0\.vsix" --force/);
  assert.ok(existsSync(join(home, ".config", "opencode-muse-plugin",
    "panel", "chemseddine201.muse-panel-0.1.0.vsix")),
  "the printed .vsix path stays valid after the run");
});

test("CLI success without the editor listing the panel is a failure", () => {
  const { sourceDir, root } = fixture();
  const home = join(root, "home");
  mkdirSync(join(home, ".antigravity-ide", "extensions"),
    { recursive: true });
  const logs = [];
  assert.throws(() => installPanel({
    sourceDir, env: {}, home, log: (l) => logs.push(l),
    runCli: () => ({ status: 0, stdout: "", stderr: "" }),
  }), /no editor registered/);
  assert.match(logs.join("\n"), /reported success but the panel is not registered/);
});

test("--copy-fallback copies and registers when the CLI fails", () => {
  const { sourceDir, root } = fixture();
  const home = join(root, "home");
  mkdirSync(join(home, ".antigravity-ide", "extensions"),
    { recursive: true });
  const result = installPanel({
    sourceDir, env: {}, home, log: () => {}, copyFallback: true,
    runCli: () => ({ status: 1, stdout: "", stderr: "boom" }),
  });
  assert.equal(result.installs.length, 1);
  assert.equal(result.installs[0].editor, "antigravity-ide");
  assert.equal(result.installs[0].method, "copy+register");
  assert.ok(existsSync(join(result.target, "extension.js")));
  const registry = JSON.parse(readFileSync(join(
    home, ".antigravity-ide", "extensions", "extensions.json"), "utf8"));
  assert.equal(registry[0].identifier.id, "chemseddine201.muse-panel");
});

test("detectEditors finds known editors built on the same base", async () => {
  const { detectEditors, KNOWN_EDITORS } =
    await import("../src/panel-install.js");
  const root = mkdtempSync(join(tmpdir(), "panel-forks-"));
  for (const dir of [".cursor", ".windsurf", ".vscode-oss", ".trae",
    ".kiro", ".positron"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const editors = detectEditors({}, root);
  assert.deepEqual(editors.map((e) => e.id),
    ["cursor", "windsurf", "codium", "trae", "kiro", "positron"]);
  const cliOf = (id) => editors.find((e) => e.id === id).clis;
  assert.ok(cliOf("cursor").includes("cursor"));
  assert.ok(cliOf("windsurf").includes("windsurf"));
  assert.ok(cliOf("codium").includes("codium"));
  assert.ok(cliOf("trae").includes("trae"));
  assert.ok(KNOWN_EDITORS.length >= 12);
});

test("install-panel registers through a fork editor CLI (Cursor)", () => {
  const { sourceDir, root } = fixture();
  const home = join(root, "home");
  mkdirSync(join(home, ".cursor", "extensions"), { recursive: true });
  const calls = [];
  const runCli = (cli, args) => {
    if (listed(args)) return listed(args);
    calls.push([cli, ...args]);
    const extDir = join(home, ".cursor", "extensions");
    const folder = "chemseddine201.muse-panel-0.1.0";
    mkdirSync(join(extDir, folder), { recursive: true });
    writeFileSync(join(extDir, folder, "package.json"), "{}");
    writeFileSync(join(extDir, "extensions.json"), JSON.stringify([{
      identifier: { id: "chemseddine201.muse-panel" },
      version: "0.1.0", relativeLocation: folder,
    }]));
    return { status: 0, stdout: "successfully installed", stderr: "" };
  };
  const result = installPanel({
    sourceDir, env: {}, home, runCli, log: () => {},
  });
  assert.equal(result.installs.length, 1);
  assert.equal(result.installs[0].editor, "cursor");
  assert.equal(result.installs[0].method, "cli:cursor");
  assert.ok(calls[0].includes("--install-extension"));
});

test("shipped panel coexists with Antigravity, Claude pattern", () => {
  const manifest = JSON.parse(readFileSync(
    join(panelSourceDir(), "package.json"), "utf8"));
  assert.equal(manifest.version, "0.8.2");
  const containers = manifest.contributes.viewsContainers;
  assert.deepEqual(Object.keys(containers).sort(),
    ["activitybar", "panel", "secondarySidebar"]);
  // Same gating the Claude extension uses: secondary side bar on
  // editors >= 1.106, activity bar only as the old-editor fallback.
  const noSec = "musePanel:doesNotSupportSecondarySidebar";
  assert.equal(containers.secondarySidebar[0].when, "!" + noSec);
  assert.equal(containers.activitybar[0].when, noSec);
  const views = manifest.contributes.views;
  assert.equal(views["muse-sidebar"][0].id, "muse.panel");
  assert.equal(views["muse-secondary"][0].id, "muse.panel.secondary");
  assert.equal(views["muse-bottom"][0].id, "muse.panel.bottom");
  // Antigravity's internal agent container is not contributable:
  // the editor logs it does not exist and dumps the view into
  // Explorer with a warning badge. Never contribute into it.
  assert.equal(views["antigravity.agentViewContainerId"], undefined);
  const host = readFileSync(
    join(panelSourceDir(), "extension.js"), "utf8");
  for (const id of ["muse.panel", "muse.panel.secondary",
    "muse.panel.bottom"]) {
    assert.ok(host.includes(`"${id}"`), `provider registers ${id}`);
  }
  assert.ok(!host.includes('"muse.panel.agent"'),
    "no agent-container view registered");
  assert.ok(host.includes("doesNotSupportSecondarySidebar")
    && host.includes("106"),
    "host gates secondary sidebar by editor version");
});

test("panel rendering is atomic, never whole-component", () => {
  const webview = readFileSync(
    join(panelSourceDir(), "media", "panel.js"), "utf8");
  // Skeleton is built once; no full re-render path remains.
  assert.equal(webview.split("app.innerHTML").length - 1, 1);
  assert.ok(!webview.includes("setInterval(render"),
    "tick must not re-render");
  assert.ok(webview.includes("setInterval(updateDurations"),
    "tick updates duration text only");
  assert.ok(webview.includes("itemSig") && webview.includes("headSig")
    && webview.includes("detailSig"),
    "boxes/items re-render only when their signature changes");
  const host = readFileSync(
    join(panelSourceDir(), "extension.js"), "utf8");
  assert.ok(host.includes('"delta"'),
    "host broadcasts only changed items");
});

test("panel ships no server: no bundled runtime, commands or config",
  async () => {
    const panelInstall = await import("../src/panel-install.js");
    assert.equal(panelInstall.pluginRuntimeFiles, undefined,
      "install-panel must not bundle the plugin runtime");
    const { buildVsix, panelManifest } = panelInstall;
    const root = mkdtempSync(join(tmpdir(), "panel-vsix-"));
    const out = join(root, "muse-panel.vsix");
    buildVsix(panelSourceDir(), panelManifest(panelSourceDir()), out);
    const text = readFileSync(out).toString("latin1");
    assert.match(text, /extension\/extension\.js/);
    assert.doesNotMatch(text, /extension\/plugin\//);
    const manifest = panelManifest(panelSourceDir());
    const commands = manifest.contributes.commands.map((c) => c.command);
    assert.ok(!commands.includes("muse.panel.server.start"));
    assert.ok(!commands.includes("muse.panel.server.stop"));
    assert.deepEqual(
      Object.keys(manifest.contributes.configuration.properties),
      ["musePanel.eventsFile"]);
    assert.doesNotMatch(manifest.description, /server/i);
    const host = readFileSync(
      join(panelSourceDir(), "extension.js"), "utf8");
    assert.doesNotMatch(host,
      /ServerManager|cleanServerConfig|serverArgs|taskkill|spawn|ELECTRON_RUN_AS_NODE/);
    const webview = readFileSync(
      join(panelSourceDir(), "media", "panel.js"), "utf8");
    assert.doesNotMatch(webview,
      /server-bar|data-server|applyServer|readConfig|cfg-computer-use/);
    const styles = readFileSync(
      join(panelSourceDir(), "media", "panel.css"), "utf8");
    assert.doesNotMatch(styles, /\.server-/);
  });

test("CLI parses install-panel --copy-fallback", () => {
  assert.equal(parseArgs(["install-panel"]).copyFallback, false);
  assert.equal(parseArgs(["install-panel", "--copy-fallback"])
    .copyFallback, true);
});
