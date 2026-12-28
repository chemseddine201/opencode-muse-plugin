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
// Cursor, Windsurf, VSCodium, Trae, Kiro, Positron, Void, Qoder),
// and the panel is installed into every detected editor through
// that editor's own CLI, so registration is always automatic --
// never a manual copy. Only if an editor CLI is missing or fails
// do we fall back to copy + registration in extensions.json (and
// clearing any .obsolete mark), which is exactly what the CLI
// would have written.
// A previous install of the same version is moved aside as a
// timestamped backup on the copy path (never deleted).
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, statSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Data-folder names and CLI names are the editors' own on-disk
// conventions. winBins are the per-user Windows install locations
// of each CLI shim, tried before the bare name on PATH.
const EDITORS = [
  { id: "antigravity-ide", dataDir: ".antigravity-ide",
    clis: ["antigravity-ide", "antigravity"] },
  { id: "editor", dataDir: ".vscode", clis: ["code"],
    winBins: [["Microsoft VS Code", "bin", "code.cmd"]] },
  { id: "editor-insiders", dataDir: ".vscode-insiders",
    clis: ["code-insiders"],
    winBins: [["Microsoft VS Code Insiders", "bin",
      "code-insiders.cmd"]] },
  { id: "cursor", dataDir: ".cursor", clis: ["cursor"],
    winBins: [["cursor", "resources", "app", "bin", "cursor.cmd"],
      ["Cursor", "resources", "app", "bin", "cursor.cmd"]] },
  { id: "windsurf", dataDir: ".windsurf", clis: ["windsurf"],
    winBins: [["Windsurf", "bin", "windsurf.cmd"]] },
  { id: "vscodium", dataDir: ".vscode-oss", clis: ["codium"],
    winBins: [["VSCodium", "bin", "codium.cmd"]] },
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
    .map((parts) => join(home, "AppData", "Local", "Programs", ...parts))
    .filter((p) => existsSync(p));
  return [...bins, ...editor.clis];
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

// --- minimal ZIP writer (stored entries, no compression) --------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = -1;
  for (const byte of buf) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ -1) >>> 0;
}

function zipStore(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) {
      out.push({ full, rel: relative(base, full).split(sep).join("/") });
    }
  }
  return out;
}

const xmlEscape = (s) => String(s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Plugin runtime bundled inside the extension (plugin/), so the
 * panel's Start button can run serve-extend with no command line
 * and no separate checkout. The CLI path remains for OpenCode.
 */
export function pluginRuntimeFiles(root = PACKAGE_ROOT) {
  const out = [];
  const add = (rel) => {
    const full = join(root, rel);
    if (existsSync(full)) out.push({ full, rel: "plugin/" + rel });
  };
  add("package.json");
  add("bin/opencode-muse-plugin.js");
  for (const dir of ["src", "server"]) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).sort()) {
      if (name.endsWith(".js") || name === "package.json") {
        add(dir + "/" + name);
      }
    }
  }
  return out;
}

/** Package panel-extension/ as a .vsix the editor CLI accepts. */
export function buildVsix(sourceDir, manifest, outPath,
  root = PACKAGE_ROOT) {
  const engine = manifest.engines?.vscode ?? "^1.85.0";
  const vsixManifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(manifest.name)}" Version="${xmlEscape(manifest.version)}" Publisher="${xmlEscape(manifest.publisher)}"/>
    <DisplayName>${xmlEscape(manifest.displayName ?? manifest.name)}</DisplayName>
    <Description xml:space="preserve">${xmlEscape(manifest.description ?? "")}</Description>
    <Categories>${xmlEscape((manifest.categories ?? ["Other"]).join(","))}</Categories>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
  <Properties>
    <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xmlEscape(engine)}"/>
  </Properties>
</PackageManifest>
`;
  const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="css" ContentType="text/css"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
  <Default Extension="xml" ContentType="text/xml"/>
</Types>
`;
  const entries = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes) },
    { name: "extension.vsixmanifest", data: Buffer.from(vsixManifest) },
    ...listFiles(sourceDir).map(({ full, rel }) => ({
      name: `extension/${rel}`, data: readFileSync(full),
    })),
    ...pluginRuntimeFiles(root).map(({ full, rel }) => ({
      name: `extension/${rel}`, data: readFileSync(full),
    })),
  ];
  writeFileSync(outPath, zipStore(entries));
  return outPath;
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
  for (const { full, rel } of pluginRuntimeFiles()) {
    const dest = join(target, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(full, dest);
  }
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

function cliInstall({ editor, vsixPath, manifest, folder, log, runCli }) {
  for (const cli of editor.clis) {
    const res = runCli(cli, ["--install-extension", vsixPath, "--force"]);
    if (res?.error?.code === "ENOENT") continue;
    const target = join(editor.extensionsDir, folder);
    const registry = readJson(
      join(editor.extensionsDir, "extensions.json"), []);
    const registered = Array.isArray(registry) && registry.some(
      (e) => e?.identifier?.id === `${manifest.publisher}.${manifest.name}`);
    if (res?.status === 0 && existsSync(target) && registered) {
      const cliName = basename(cli).replace(/\.(cmd|bat|exe)$/i, "");
      return { target, backupPath: null, method: `cli:${cliName}` };
    }
    const detail = (res?.stderr || res?.stdout || res?.error?.message || "")
      .toString().trim().split("\n").slice(-2).join(" ");
    log(`Editor CLI ${cli} did not install the panel`
      + (detail ? ` (${detail})` : "") + "; falling back to copy+register.");
    return null;
  }
  return null;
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
  for (const editor of editors) {
    let result = null;
    if (editor.clis.length) {
      vsixPath ??= buildVsix(sourceDir, manifest,
        join(tmpdir(), `${folder}.vsix`));
      result = cliInstall({ editor, vsixPath, manifest, folder, log, runCli });
    }
    result ??= copyInstall({ sourceDir, extensionsDir: editor.extensionsDir,
      manifest, folder, log, now });
    log(`Muse Panel ${manifest.version} installed to ${result.target} `
      + `(${editor.id}, ${result.method})`);
    installs.push({ editor: editor.id,
      extensionsDir: editor.extensionsDir, ...result });
  }
  log("Restart the editor, then open the Muse icon. In Antigravity "
    + "the panel lives in the secondary side bar on the right, "
    + "beside Antigravity's agent panel; it is also in the "
    + "bottom panel -- drag it wherever you like. The server is "
    + "included: press Start server in the panel (config first "
    + "via the gear), no command line needed.");
  const first = installs[0];
  return { sourceDir, extensionsDir: first.extensionsDir,
    target: first.target, backupPath: first.backupPath,
    dryRun, installs };
}
