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