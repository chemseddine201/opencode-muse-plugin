// Automatic Muse Panel extension install: copies panel-extension/
// into the editor's extensions directory so the user never copies
// anything by hand. A previous install of the same version is moved
// aside as a timestamped backup (never deleted) and its path printed.
import {
  cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function panelSourceDir(root = PACKAGE_ROOT) {
  return join(root, "panel-extension");
}

/**
 * Default extensions directory of the editor. The directory name is
 * the editor's own on-disk convention; --extensions-dir overrides it
 * for editors that keep extensions elsewhere.
 */
export function defaultExtensionsDir(env = process.env, home = homedir()) {
  if (env.OPENCODE_MUSE_PLUGIN_EXTENSIONS_DIR) {
    return env.OPENCODE_MUSE_PLUGIN_EXTENSIONS_DIR;
  }
  return join(home, ".vscode", "extensions");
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

/**
 * Install (or dry-run) the panel extension.
 * Returns { sourceDir, extensionsDir, target, backupPath, dryRun }.
 */
export function installPanel(options = {}) {
  const {
    dryRun = false,
    env = process.env,
    home = homedir(),
    log = console.log,
    now = new Date(),
  } = options;
  const sourceDir = resolve(options.sourceDir ?? panelSourceDir());
  const extensionsDir = resolve(
    options.extensionsDir ?? defaultExtensionsDir(env, home));
  const { manifest, target } = panelInstallTarget({ sourceDir, extensionsDir });
  const existed = existsSync(target);
  let backupPath = null;

  if (dryRun) {
    log(`Would install Muse Panel ${manifest.version} from ${sourceDir}`);
    log(`  to ${target}`);
    if (existed) log("  (previous install would be moved aside as a backup)");
    log("Dry run: nothing was written.");
    return { sourceDir, extensionsDir, target, backupPath, dryRun };
  }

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
  log(`Muse Panel ${manifest.version} installed to ${target}`);
  log("Restart the editor, then open the Muse icon in the activity bar.");
  return { sourceDir, extensionsDir, target, backupPath, dryRun };
}