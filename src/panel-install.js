// Automatic Muse Panel extension install.
//
// Why VSIX: copying the extension folder into an editor's
// extensions directory is NOT an install. Modern editors keep a
// registry (extensions.json); an unregistered folder is treated as
// removed on startup ("Marked extension as removed" in the editor
// log, folder listed in .obsolete) and never loads. The supported
// path is packaging a .vsix and handing it to each editor's own
// CLI (--install-extension), which registers it properly.
//
// Editors are auto-detected by their data folder in the home
// directory (Antigravity IDE first, then every other known editor
// built on the same base: the stock editor and its Insiders,
// Cursor, Windsurf, Codium, Trae, Kiro, Positron, Void, Qoder),
// and the panel is installed into every detected editor through
// that editor's own CLI, so registration is always done by the
// editor itself -- never a manual copy. After the CLI reports
// success the install is checked twice: the editor's own
// --list-extensions must list the panel at this version, and its
// registry must hold it.
// Since 0.6.1 a missing or failing CLI is reported as a failure
// with the exact one-line command to run; nothing is copied. The
// old copy + registration in extensions.json only runs when asked
// for (--copy-fallback) or for an explicit --extensions-dir, where
// no editor CLI is known. A previous install of the same version
// is moved aside as a timestamped backup on that path (never
// deleted).
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { appConfigDir } from "./local-config.js";
import { buildVsix } from "./panel-vsix.js";

export { buildVsix } from "./panel-vsix.js";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Data-folder names, CLI names and install folders are the
// editors' own on-disk conventions (mandatory filesystem
// identifiers). winBins are the per-user Windows install locations
// of each CLI shim; macApps are macOS app bundles whose CLI sits in
// Contents/Resources/app/bin. Both are tried, when present, before
// the bare name on PATH, so the install works without the editor's
// "install shell command" step.
const EDITORS = [
  { id: "antigravity-ide", dataDir: ".antigravity-ide",
    clis: ["antigravity-ide", "antigravity"],
    winBins: [["Antigravity", "bin", "antigravity.cmd"]],
    macApps: [["Antigravity.app", "antigravity"]] },
  { id: "editor", dataDir: ".vscode", clis: ["code"],
    winBins: [["Microsoft VS Code", "bin", "code.cmd"]],
    macApps: [["Visual Studio Code.app", "code"]] },
  { id: "editor-insiders", dataDir: ".vscode-insiders",
    clis: ["code-insiders"],
    winBins: [["Microsoft VS Code Insiders", "bin",
      "code-insiders.cmd"]],
    macApps: [["Visual Studio Code - Insiders.app", "code-insiders"]] },
  { id: "cursor", dataDir: ".cursor", clis: ["cursor"],
    winBins: [["cursor", "resources", "app", "bin", "cursor.cmd"],
      ["Cursor", "resources", "app", "bin", "cursor.cmd"]],
    macApps: [["Cursor.app", "cursor"]] },
  { id: "windsurf", dataDir: ".windsurf", clis: ["windsurf"],
    winBins: [["Windsurf", "bin", "windsurf.cmd"]],
    macApps: [["Windsurf.app", "windsurf"]] },
  { id: "codium", dataDir: ".vscode-oss", clis: ["codium"],
    winBins: [["VSCodium", "bin", "codium.cmd"]],
    macApps: [["VSCodium.app", "codium"]] },
  { id: "trae", dataDir: ".trae", clis: ["trae"],
    winBins: [["Trae", "bin", "trae.cmd"]] },
  { id: "trae-cn", dataDir: ".trae-cn", clis: ["trae-cn"],
    winBins: [["Trae CN", "bin", "trae-cn.cmd"]] },
  { id: "kiro", dataDir: ".kiro", clis: ["kiro"],
    winBins: [["Kiro", "bin", "kiro.cmd"]] },
  { id: "positron", dataDir: ".positron", clis: ["positron"],
    winBins: [["Positron", "bin", "positron.cmd"]] },
  { id: "void", dataDir: ".void", clis: ["void"] },
  { id: "qoder", dataDir: ".qoder", clis: ["qoder"],
    winBins: [["Qoder", "bin", "qoder.cmd"]] },
];

/** Known editors install-panel can detect and install into. */
export const KNOWN_EDITORS = EDITORS.map(
  ({ id, dataDir, clis }) => ({ id, dataDir, clis }));

function editorClis(editor, home) {
  const bins = (editor.winBins ?? [])
    .map((parts) => join(home, "AppData", "Local", "Programs", ...parts));
  for (const [app, cli] of editor.macApps ?? []) {
    for (const root of ["/Applications", join(home, "Applications")]) {
      bins.push(join(root, app, "Contents", "Resources", "app", "bin", cli));
    }
  }
  return [...bins.filter((p) => existsSync(p)), ...editor.clis];
}

/** Where the packaged .vsix is kept, so a printed command works later. */
export function panelVsixPath(manifest, env = process.env, home = homedir()) {
  return join(appConfigDir(env, home), "panel",
    `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
}

export function panelSourceDir(root = PACKAGE_ROOT) {
  return join(root, "panel-extension");
}

/** Editors present on this machine, Antigravity IDE first. */
export function detectEditors(env = process.env, home = homedir()) {
  if (env.OPENCODE_MUSE_PLUGIN_EXTENSIONS_DIR) {
    return [{ id: "custom", clis: [],
      extensionsDir: env.OPENCODE_MUSE_PLUGIN_EXTENSIONS_DIR }];
  }
  const found = EDITORS
    .filter((e) => existsSync(join(home, e.dataDir)))
    .map((e) => ({ id: e.id, clis: editorClis(e, home),
      extensionsDir: join(home, e.dataDir, "extensions") }));
  if (found.length) return found;
  const fallback = EDITORS.find((e) => e.id === "editor");
  return [{ id: fallback.id, clis: editorClis(fallback, home),
    extensionsDir: join(home, fallback.dataDir, "extensions") }];
}

/** First detected editor's extensions directory (compat helper). */
export function defaultExtensionsDir(env = process.env, home = homedir()) {
  return detectEditors(env, home)[0].extensionsDir;
}

export function panelManifest(sourceDir = panelSourceDir()) {
  const manifestPath = join(sourceDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Panel extension not found at ${sourceDir} `
      + "(package.json missing). Reinstall opencode-muse-plugin.");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest.publisher || !manifest.name || !manifest.version) {
    throw new Error(`Panel manifest at ${manifestPath} lacks `
      + "publisher/name/version; refusing to guess the install folder.");
  }
  return manifest;
}

export function panelInstallTarget({ sourceDir, extensionsDir } = {}) {
  const manifest = panelManifest(sourceDir);
  const folder = `${manifest.publisher}.${manifest.name}-${manifest.version}`;
  return { manifest, folder, target: join(extensionsDir, folder) };
}

function timestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// --- registry (extensions.json + .obsolete) ----------------------
function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return fallback; }
}

/**
 * Register the copied folder the way the editor CLI would, and
 * clear any "removed" mark. Without this the editor deletes the
 * folder's registration on startup and the panel never appears.
 */
export function registerInstall(extensionsDir, manifest, folder, now = new Date()) {
  const id = `${manifest.publisher}.${manifest.name}`;
  const target = join(extensionsDir, folder);
  const registryPath = join(extensionsDir, "extensions.json");
  const registry = readJson(registryPath, []);
  const kept = (Array.isArray(registry) ? registry : [])
    .filter((e) => e?.identifier?.id !== id);
  kept.push({
    identifier: { id },
    version: manifest.version,
    location: { $mid: 1,
      path: `/${target.split(sep).join("/")}`.replace(/^\/\//, "/")
        .replace(/^\/([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}:`),
      scheme: "file" },
    relativeLocation: folder,
    metadata: { installedTimestamp: now.getTime(),
      pinned: false, source: "vsix" },
  });
  if (existsSync(registryPath)) {
    cpSync(registryPath,
      `${registryPath}.bak-panel-${timestamp(now)}`);
  }
  writeFileSync(registryPath, JSON.stringify(kept));
  const obsoletePath = join(extensionsDir, ".obsolete");
  const obsolete = readJson(obsoletePath, null);
  if (obsolete && folder in obsolete) {
    delete obsolete[folder];
    writeFileSync(obsoletePath, JSON.stringify(obsolete));
  }
  return target;
}

function copyInstall({ sourceDir, extensionsDir, manifest, folder, log, now }) {
  const target = join(extensionsDir, folder);
  const existed = existsSync(target);
  let backupPath = null;
  mkdirSync(extensionsDir, { recursive: true });
  if (existed) {
    if (!statSync(target).isDirectory()) {
      throw new Error(`${target} exists and is not a directory; `
        + "move it aside yourself, then re-run install-panel.");
    }
    backupPath = `${target}.bak-${timestamp(now)}`;
    renameSync(target, backupPath);
    log(`Previous install backed up to ${backupPath}`);
  }
  cpSync(sourceDir, target, { recursive: true });
  if (!existsSync(join(target, "package.json"))
      || !existsSync(join(target, "extension.js"))) {
    throw new Error(`Install verification failed: ${target} is incomplete.`);
  }
  registerInstall(extensionsDir, manifest, folder, now);
  return { target, backupPath, method: "copy+register" };
}

function defaultRunCli(cli, args) {
  if (process.platform === "win32") {
    // Editor CLIs are .cmd shims; quote every argument ourselves
    // instead of passing args with shell:true (DEP0190).
    const quoted = args.map((a) => `"${String(a).replace(/"/g, "")}"`);
    const exe = /[\s\\]/.test(cli) ? `"${cli}"` : cli;
    return spawnSync(`${exe} ${quoted.join(" ")}`,
      { encoding: "utf8", shell: true, timeout: 120000 });
  }
  return spawnSync(cli, args, { encoding: "utf8", timeout: 120000 });
}

/**
 * Did the editor itself register the panel? Its own extension list
 * is the authority; when that list cannot be read (older CLIs), the
 * registry file the CLI writes is checked instead.
 */
function cliRegistered(cli, editor, manifest, folder, runCli) {
  const id = `${manifest.publisher}.${manifest.name}`.toLowerCase();
  const list = runCli(cli, ["--list-extensions", "--show-versions"]);
  const listed = list?.status === 0
    ? String(list.stdout ?? "").toLowerCase().split(/\r?\n/)
      .some((l) => l.trim() === `${id}@${manifest.version}`)
    : null;
  const registry = readJson(
    join(editor.extensionsDir, "extensions.json"), []);
  const inRegistry = Array.isArray(registry) && registry.some(
    (e) => String(e?.identifier?.id ?? "").toLowerCase() === id);
  const onDisk = existsSync(join(editor.extensionsDir, folder));
  return { ok: listed !== false && inRegistry && onDisk,
    listed, inRegistry, onDisk };
}

function cliInstall({ editor, vsixPath, manifest, folder, log, runCli }) {
  let tried = false;
  for (const cli of editor.clis) {
    const res = runCli(cli, ["--install-extension", vsixPath, "--force"]);
    if (res?.error?.code === "ENOENT") continue;
    tried = true;
    const cliName = basename(cli).replace(/\.(cmd|bat|exe)$/i, "");
    if (res?.status === 0) {
      const check = cliRegistered(cli, editor, manifest, folder, runCli);
      if (check.ok) {
        return { target: join(editor.extensionsDir, folder),
          backupPath: null, method: `cli:${cliName}`,
          verified: check.listed ? "listed by the editor" : "in registry" };
      }
      log(`Editor CLI ${cli} reported success but the panel is not `
        + `registered (listed=${check.listed}, registry=${check.inRegistry}, `
        + `folder=${check.onDisk}).`);
      return { failed: true, cli };
    }
    const detail = (res?.stderr || res?.stdout || res?.error?.message || "")
      .toString().trim().split("\n").slice(-2).join(" ");
    log(`Editor CLI ${cli} did not install the panel`
      + (detail ? ` (${detail})` : "") + ".");
    return { failed: true, cli };
  }
  return tried ? { failed: true } : { failed: true, missing: true };
}

/**
 * Install (or dry-run) the panel extension into every detected
 * editor (Antigravity IDE included), or into --extensions-dir /
 * the env override when given.
 * Returns { sourceDir, extensionsDir, target, backupPath, dryRun,
 *           installs: [{ editor, extensionsDir, target, method }] }.
 */
export function installPanel(options = {}) {
  const {
    dryRun = false,
    copyFallback = false,
    env = process.env,
    home = homedir(),
    log = console.log,
    now = new Date(),
    runCli = defaultRunCli,
  } = options;
  const sourceDir = resolve(options.sourceDir ?? panelSourceDir());
  const manifest = panelManifest(sourceDir);
  const folder = `${manifest.publisher}.${manifest.name}-${manifest.version}`;
  const editors = options.extensionsDir
    ? [{ id: "custom", clis: [],
        extensionsDir: resolve(options.extensionsDir) }]
    : detectEditors(env, home)
        .map((e) => ({ ...e, extensionsDir: resolve(e.extensionsDir) }));

  if (dryRun) {
    for (const editor of editors) {
      log(`Would install Muse Panel ${manifest.version} `
        + `into ${editor.id} at ${join(editor.extensionsDir, folder)}`);
    }
    log("Dry run: nothing was written.");
    const first = editors[0];
    return { sourceDir, extensionsDir: first.extensionsDir,
      target: join(first.extensionsDir, folder), backupPath: null,
      dryRun, installs: [] };
  }

  let vsixPath = null;
  const installs = [];
  const failures = [];
  for (const editor of editors) {
    let result = null;
    if (editor.clis.length) {
      if (!vsixPath) {
        vsixPath = options.vsixPath ?? panelVsixPath(manifest, env, home);
        mkdirSync(dirname(vsixPath), { recursive: true });
        buildVsix(sourceDir, manifest, vsixPath);
      }
      result = cliInstall({ editor, vsixPath, manifest, folder, log, runCli });
      if (result.failed && copyFallback) {
        log(`--copy-fallback: copying into ${editor.extensionsDir} instead.`);
        result = null;
      } else if (result.failed) {
        const cli = result.cli ?? editor.clis.at(-1);
        log(`Muse Panel was NOT installed into ${editor.id}: `
          + (result.missing ? "its command-line tool was not found. "
            : "its command-line tool did not register it. ")
          + "Run this one command (nothing was copied):\n"
          + `  ${/\s/.test(cli) ? `"${cli}"` : cli} --install-extension "${vsixPath}" --force`);
        failures.push({ editor: editor.id, cli, vsixPath,
          missing: Boolean(result.missing) });
        continue;
      }
    }
    result ??= copyInstall({ sourceDir, extensionsDir: editor.extensionsDir,
      manifest, folder, log, now });
    log(`Muse Panel ${manifest.version} installed to ${result.target} `
      + `(${editor.id}, ${result.method}`
      + (result.verified ? `, ${result.verified}` : "") + ")");
    installs.push({ editor: editor.id,
      extensionsDir: editor.extensionsDir, ...result });
  }
  if (!installs.length) {
    const err = new Error("no editor registered the panel; see the "
      + "command printed above");
    err.failures = failures;
    throw err;
  }
  log("Restart the editor, then open the Muse icon. In Antigravity "
    + "the panel lives in the secondary side bar on the right, "
    + "beside Antigravity's agent panel; it is also in the "
    + "bottom panel -- drag it wherever you like. The plugin "
    + "server runs separately, outside the extension; the panel "
    + "only renders progress and never starts or stops it.");
  const first = installs[0];
  return { sourceDir, extensionsDir: first.extensionsDir,
    target: first.target, backupPath: first.backupPath,
    dryRun, installs, failures, vsixPath };
}
