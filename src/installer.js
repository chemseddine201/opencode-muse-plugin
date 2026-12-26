// Installer for opencode-muse-plugin.
//
// What it does, in order:
//   1. Checks for the community `muse-cli` binary. If missing, it prints the
//      install command for your OS and only runs it (a remote script!) when
//      you pass --yes. Without --yes nothing remote is executed.
//   2. Guides muse-cli authentication (auth export / status). It never reads
//      or prints cookies/tokens itself.
//   3. Copies this package into the OpenCode config directory (so `npx`
//      installs survive the npx cache) and merges the plugin entry into
//      ~/.config/opencode/opencode.jsonc, preserving existing config and
//      comments as far as possible, with a timestamped backup first.
//   4. Verifies with `opencode models` when OpenCode is on PATH.
//
// --dry-run prints the plan and changes nothing (and runs nothing).
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { appConfigDir, ensureToken, proxyPort } from "./local-config.js";
import {
  antigravityConfigPath, continueConfigPath, mergeAntigravityConfig,
  mergeContinueConfig, mergeVsCodeConfig, snippetFiles, vscodeConfigPath,
  vscodeUserDir,
} from "./editors.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "opencode-muse-plugin";
export const MODEL_REF = "chemseddine201/chemseddine201";

const MUSE_CLI_INSTALL = {
  win32: {
    label: "Windows (PowerShell)",
    display: "irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex",
    file: "powershell.exe",
    args: ["-NoProfile", "-Command", "irm https://raw.githubusercontent.com/nikships/muse-cli/main/install.ps1 | iex"],
  },
  default: {
    label: "macOS/Linux (bash)",
    display: "curl -fsSL https://raw.githubusercontent.com/nikships/muse-cli/main/install.sh | bash",
    file: "bash",
    args: ["-c", "curl -fsSL https://raw.githubusercontent.com/nikships/muse-cli/main/install.sh | bash"],
  },
};

export function museCliInstallCommand(platform = process.platform) {
  return MUSE_CLI_INSTALL[platform] ?? MUSE_CLI_INSTALL.default;
}

export function parseArgs(argv) {
  const opts = { command: "install", dryRun: false, yes: false, configPath: null, pluginEntry: null, help: false, port: null, editors: null, withAntigravity: false, noAntigravity: false };
  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) {
    opts.command = args.shift();
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--config") opts.configPath = args[++i] ?? null;
    else if (a.startsWith("--config=")) opts.configPath = a.slice("--config=".length);
    else if (a === "--plugin-entry") opts.pluginEntry = args[++i] ?? null;
    else if (a.startsWith("--plugin-entry=")) opts.pluginEntry = a.slice("--plugin-entry=".length);
    else if (a === "--port") opts.port = Number(args[++i]);
    else if (a.startsWith("--port=")) opts.port = Number(a.slice("--port=".length));
    else if (a === "--editors") opts.editors = (args[++i] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    else if (a.startsWith("--editors=")) opts.editors = a.slice("--editors=".length).split(",").map((x) => x.trim()).filter(Boolean);
    else if (a === "--with-antigravity") opts.withAntigravity = true;
    else if (a === "--no-antigravity") opts.noAntigravity = true;
    else throw new Error(`Unknown argument: ${a} (try --help)`);
  }
  return opts;
}

export const HELP = `opencode-muse-plugin — use your personal muse.ai agent as a model in OpenCode

Usage:
  npx opencode-muse-plugin@latest [install] [options]
  npx opencode-muse-plugin@latest update [options]
  opencode-muse-plugin [install] [options]

Options:
  --dry-run            Print what would happen; change and run nothing.
  --yes, -y            Allow running the muse-cli remote install script if
                       muse-cli is missing. Without this flag the installer
                       only prints the command for you to run yourself.
  --config <path>      OpenCode config file to edit
                       (default: ~/.config/opencode/opencode.jsonc).
  --plugin-entry <v>   Plugin entry to write instead of a copied local folder,
                       e.g. --plugin-entry opencode-muse-plugin to use the
                       published npm package name (OpenCode fetches it).
  --port <n>           Local proxy port (default 8787, env OPENCODE_MUSE_PLUGIN_PORT).
  --editors <list>     Comma list to auto-link: opencode,vscode,continue,antigravity
                       (default: all — each only if detected on your machine).
  --with-antigravity   Force writing Antigravity's gateway config even if
                       ~/.gemini/config was not detected. WARNING: gateway
                       mode routes ALL Antigravity inference to the local proxy
                       and disables Google sign-in.
  --no-antigravity     Never write Antigravity's gateway config (snippet only),
                       even when Antigravity is detected.
  --help, -h           Show this help.

Other commands:
  update [options]     Check npm for a newer version; if one exists, install
                       it and re-link all editors. If already current,
                       re-runs install to refresh editor links. Accepts the
                       same options as install (forwarded).
  serve [--port <n>]   Start the local OpenAI-compatible proxy on 127.0.0.1
                       (GET /v1/models, POST /v1/chat/completions).
`;

export function defaultConfigPath(env = process.env, home = homedir()) {
  const base = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "opencode", "opencode.jsonc");
}

// --- JSONC helpers -------------------------------------------------------
// Minimal scanner that understands strings and // /* */ comments, enough to
// find the top-level "plugins" array and insert an entry without reformatting
// or dropping the rest of the file.

function skipString(text, i) {
  // i points at the opening quote; returns index just past the closing quote.
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === '"') return j + 1;
  }
  return text.length;
}

function skipComment(text, i) {
  if (text.startsWith("//", i)) {
    const end = text.indexOf("\n", i);
    return end === -1 ? text.length : end;
  }
  if (text.startsWith("/*", i)) {
    const end = text.indexOf("*/", i + 2);
    return end === -1 ? text.length : end + 2;
  }
  return i;
}

function isTrivia(text, i) {
  return /\s/.test(text[i]) || text.startsWith("//", i) || text.startsWith("/*", i);
}

function skipTrivia(text, i) {
  while (i < text.length && isTrivia(text, i)) {
    i = text[i] === "/" ? skipComment(text, i) : i + 1;
  }
  return i;
}

/** Find matching close bracket for the [ or { at index i. Returns -1 if none. */
function matchBracket(text, i) {
  const open = text[i];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '"') { j = skipString(text, j) - 1; continue; }
    if (c === "/") { const k = skipComment(text, j); if (k > j) { j = k - 1; continue; } }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return j; }
  }
  return -1;
}


/** Index of last non-trivia (non-whitespace, non-comment) char in (from, to). */
function lastMeaningful(text, from, to) {
  let last = from;
  let i = from + 1;
  while (i < to) {
    const c = text[i];
    if (c === '"') { last = skipString(text, i) - 1; i = last + 1; continue; }
    if (c === "/") { const k = skipComment(text, i); if (k > i) { i = k; continue; } }
    if (!/\s/.test(c)) last = i;
    i++;
  }
  return last;
}

/**
 * Merge a plugin entry into JSONC config text.
 * Returns { text, changed }. Preserves existing content/comments; only
 * inserts the entry (and a comma / "plugins" key when needed).
 */
export function mergePluginEntry(text, entry) {
  const entryJson = JSON.stringify(entry);
  const src = typeof text === "string" ? text : "";
  if (!src.trim()) {
    return {
      text: `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": [${entryJson}]\n}\n`,
      changed: true,
    };
  }
  if (src.includes(entryJson)) return { text: src, changed: false };

  // Locate top-level "plugins" key: scan strings at brace depth 1.
  let depth = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "/") { const k = skipComment(src, i); if (k > i) { i = k - 1; continue; } }
    if (c === "{") { depth++; continue; }
    if (c === "}") { depth--; continue; }
    if (c === '"') {
      const end = skipString(src, i);
      const isPluginsKey = depth === 1 && src.slice(i, end) === '"plugins"';
      i = end - 1;
      if (!isPluginsKey) continue;
      let j = skipTrivia(src, end);
      if (src[j] !== ":") continue;
      j = skipTrivia(src, j + 1);
      if (src[j] !== "[") {
        throw new Error('Existing "plugins" value is not an array; edit the config manually.');
      }
      const close = matchBracket(src, j);
      if (close === -1) throw new Error('Could not parse the "plugins" array; edit the config manually.');
      // Decide whether a comma is needed before the new entry: look at the
      // last meaningful character inside the array (skipping comments, so a
      // comma never lands inside a // comment).
      const k = lastMeaningful(src, j, close);
      const needsComma = k > j && src[k] !== "," && src[k] !== "[";
      const insertion = `${needsComma ? ", " : src[k] === "," ? " " : ""}${entryJson}`;
      const at = k + 1;
      return { text: src.slice(0, at) + insertion + src.slice(at), changed: true };
    }
  }

  // No "plugins" key: insert one before the root object's closing brace.
  const rootOpen = src.indexOf("{");
  const rootClose = rootOpen === -1 ? -1 : matchBracket(src, rootOpen);
  if (rootClose === -1) {
    throw new Error("Config does not look like a JSONC object; edit it manually.");
  }
  const k = lastMeaningful(src, rootOpen, rootClose);
  const needsComma = k > rootOpen && src[k] !== "," && src[k] !== "{";
  const insertion = `${needsComma ? "," : ""}\n  "plugins": [${entryJson}]\n`;
  return { text: src.slice(0, k + 1) + insertion + src.slice(k + 1), changed: true };
}

// --- Install -------------------------------------------------------------

function defaultRunner(file, args, { inherit = false } = {}) {
  const res = spawnSync(file, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    notFound: res.error?.code === "ENOENT",
    error: res.error ?? null,
  };
}

export function packageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

const COPY_ITEMS = ["package.json", "README.md", "LICENSE", "src", "bin", "examples"];

/**
 * Run the installer. Injectable seams (runner, log, paths, platform, now)
 * keep it unit-testable without touching the real machine.
 */
export function install(options = {}) {
  const {
    dryRun = false,
    yes = false,
    platform = process.platform,
    env = process.env,
    home = homedir(),
    log = (line) => console.log(line),
    runner = defaultRunner,
    sourceDir = packageRoot(),
    now = () => new Date(),
  } = options;
  const configPath = options.configPath || defaultConfigPath(env, home);
  const configDir = dirname(configPath);
  const summary = {
    dryRun, configPath, pluginEntry: null, configChanged: false,
    backupPath: null, museCliFound: false, museCliInstallRan: false,
    authOk: null, verified: null, editors: {}, tokenPath: null, snippetsDir: null, port: null,
  };
  const say = (line = "") => log(line);
  const plan = (line) => say(`${dryRun ? "[dry-run] " : ""}${line}`);

  say(`opencode-muse-plugin installer (${platform})`);
  say("Unofficial community tool: routes OpenCode to YOUR personal muse.ai");
  say("agent through the community muse-cli. Not affiliated with Meta/OpenCode.");
  say("");

  // 1. muse-cli presence.
  if (dryRun) {
    plan("Would check for `muse-cli` on PATH.");
    const cmd = museCliInstallCommand(platform);
    plan(`If missing, would ${yes ? "run" : "print (not run without --yes)"}: ${cmd.display}`);
  } else {
    const probe = runner("muse-cli", ["--help"]);
    summary.museCliFound = !probe.notFound;
    if (summary.museCliFound) {
      say("✓ muse-cli found on PATH.");
    } else {
      const cmd = museCliInstallCommand(platform);
      say("✗ muse-cli was not found on PATH. It is required (community tool by nikships).");
      say(`  Install command for ${cmd.label}:`);
      say(`    ${cmd.display}`);
      say("  This downloads and executes a remote script — review it first:");
      say("    https://github.com/nikships/muse-cli");
      if (yes) {
        say("  --yes given: running it now…");
        const res = runner(cmd.file, cmd.args, { inherit: true });
        summary.museCliInstallRan = true;
        if (res.status !== 0) {
          say(`  muse-cli install exited with code ${res.status}. Install it manually, then re-run this installer.`);
        } else {
          const again = runner("muse-cli", ["--help"]);
          summary.museCliFound = !again.notFound;
          say(summary.museCliFound
            ? "✓ muse-cli is now on PATH."
            : "  muse-cli installed but not on PATH yet — open a new terminal and re-run this installer.");
        }
      } else {
        say("  Not running it without your consent. Run it yourself, or re-run");
        say("  this installer with --yes. Continuing with the OpenCode setup…");
      }
    }

    // 2. Auth guidance (read-only status check; never touches cookies).
    if (summary.museCliFound) {
      const status = runner("muse-cli", ["status"]);
      summary.authOk = status.status === 0;
      if (summary.authOk) {
        say("✓ `muse-cli status` succeeded — you appear to be logged in.");
      } else {
        say("! `muse-cli status` did not succeed. Log in to https://muse.ai");
        say("  in your browser (Firefox works best for cookie export), then run:");
        say("    muse-cli auth export");
        say("    muse-cli status");
        say("  Warning: muse-cli stores your muse.ai browser cookies locally.");
        say("  Never share that cookie file with anyone.");
      }
    }
  }
  if (dryRun) {
    plan("Would run `muse-cli status` and print auth guidance if needed");
    plan("  (login at muse.ai, then: muse-cli auth export && muse-cli status).");
  }

  // 3. Plugin entry + config merge.
  let entry = options.pluginEntry || null;
  if (!entry) {
    const destDir = join(configDir, PACKAGE_NAME);
    entry = destDir.replace(/\\/g, "/");
    if (dryRun) {
      plan(`Would copy this package to ${destDir}`);
    } else {
      mkdirSync(destDir, { recursive: true });
      for (const item of COPY_ITEMS) {
        const from = join(sourceDir, item);
        if (!existsSync(from)) continue;
        const to = join(destDir, item);
        if (item === "src" || item === "bin" || item === "examples") {
          cpSync(from, to, { recursive: true, force: true });
        } else {
          copyFileSync(from, to);
        }
      }
      say(`✓ Plugin files copied to ${destDir}`);
    }
  }
  summary.pluginEntry = entry;

  const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const merged = mergePluginEntry(existing, entry);
  summary.configChanged = merged.changed;
  if (!merged.changed) {
    say(`✓ ${configPath} already contains the plugin entry; leaving it untouched.`);
  } else if (dryRun) {
    plan(`Would ${existing ? "back up and update" : "create"} ${configPath} with plugin entry:`);
    plan(`  "plugins": [..., ${JSON.stringify(entry)}]`);
  } else {
    mkdirSync(configDir, { recursive: true });
    if (existing) {
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      summary.backupPath = `${configPath}.bak-${stamp}`;
      writeFileSync(summary.backupPath, existing);
      say(`✓ Backup written: ${summary.backupPath}`);
    }
    writeFileSync(configPath, merged.text);
    say(`✓ Plugin entry added to ${configPath}`);
  }

  // 3b. Local proxy token + editor auto-linking / snippets.
  const port = proxyPort(env, options.port ?? undefined);
  summary.port = port;
  const editors = new Set(options.editors ?? ["opencode", "vscode", "continue", "antigravity"]);
  if (options.withAntigravity) editors.add("antigravity");
  if (options.noAntigravity) editors.delete("antigravity");
  const antigravityDetected = existsSync(join(home, ".gemini", "config"));
  const antigravityAuto = editors.has("antigravity") &&
    (options.withAntigravity || antigravityDetected ||
     (Array.isArray(options.editors) && options.editors.includes("antigravity")));
  summary.editors.opencode = editors.has("opencode") ? "auto-linked" : "skipped";
  if (dryRun) {
    plan(`Would generate/reuse the local proxy token in ${appConfigDir(env, home)}`);
    plan(`Would write editor snippets (VS Code, Continue, Antigravity, Cline/Roo)`);
    plan(`  to ${join(appConfigDir(env, home), "snippets")} (contains the token).`);
    if (editors.has("vscode")) plan(`Would auto-link VS Code if ${vscodeUserDir(platform, env, home)} exists.`);
    if (editors.has("continue")) plan(`Would auto-link Continue if ${join(home, ".continue")} exists.`);
    plan(antigravityAuto
      ? `Would auto-link Antigravity: write gateway config ${antigravityConfigPath(home)} (backup first). WARNING: gateway mode routes ALL Antigravity inference to the local proxy and disables Google sign-in; pass --no-antigravity to skip.`
      : options.noAntigravity
        ? "Antigravity: snippet only (--no-antigravity)."
        : "Antigravity: not detected (~/.gemini/config missing); snippet only. Pass --with-antigravity to force writing it.");
    plan("Cline/Roo: manual snippet only (settings live in the extension UI).");
    summary.editors.vscode = "dry-run";
    summary.editors.continue = "dry-run";
    summary.editors.antigravity = antigravityAuto ? "dry-run" : "snippet-only";
    summary.editors.cline = "manual-snippet";
  } else {
    const ensured = ensureToken(env, home);
    summary.tokenPath = ensured.path;
    say(ensured.created
      ? `✓ Local proxy token generated: ${ensured.path} (keep it private)`
      : `✓ Local proxy token reused: ${ensured.path}`);
    const snippetsDir = join(appConfigDir(env, home), "snippets");
    mkdirSync(snippetsDir, { recursive: true });
    for (const [name, content] of Object.entries(snippetFiles({ token: ensured.token, port }))) {
      const path = join(snippetsDir, name);
      writeFileSync(path, content, { mode: 0o600 });
      try { chmodSync(path, 0o600); } catch { /* best effort */ }
    }
    summary.snippetsDir = snippetsDir;
    say(`✓ Editor snippets written to ${snippetsDir} (they contain the token)`);

    const mergeFile = (label, path, mergeFn) => {
      try {
        const existingText = existsSync(path) ? readFileSync(path, "utf8") : "";
        const mergedFile = mergeFn(existingText, { token: ensured.token, port });
        if (!mergedFile.changed) {
          say(`✓ ${label}: already linked (${path})`);
          return "auto-linked";
        }
        mkdirSync(dirname(path), { recursive: true });
        if (existingText) {
          const stamp = now().toISOString().replace(/[:.]/g, "-");
          writeFileSync(`${path}.bak-${stamp}`, existingText);
        }
        writeFileSync(path, mergedFile.text);
        say(`✓ ${label}: auto-linked (${path}, backup kept if it existed)`);
        return "auto-linked";
      } catch (e) {
        say(`! ${label}: could not auto-merge ${path} (${e.message}). Use the snippet in ${snippetsDir}.`);
        return "snippet-only";
      }
    };

    if (editors.has("vscode")) {
      summary.editors.vscode = existsSync(vscodeUserDir(platform, env, home))
        ? mergeFile("VS Code", vscodeConfigPath(platform, env, home), mergeVsCodeConfig)
        : "not-detected";
      if (summary.editors.vscode === "not-detected") {
        say("! VS Code user directory not detected; snippet generated instead.");
      }
    } else summary.editors.vscode = "skipped";

    if (editors.has("continue")) {
      summary.editors.continue = existsSync(join(home, ".continue"))
        ? mergeFile("Continue", continueConfigPath(home), mergeContinueConfig)
        : "not-detected";
      if (summary.editors.continue === "not-detected") {
        say("! Continue (~/.continue) not detected; snippet generated instead.");
      }
    } else summary.editors.continue = "skipped";

    if (antigravityAuto) {
      say("! Antigravity detected: auto-linking its gateway config.");
      say("! WARNING: gateway mode routes ALL Antigravity inference to the local");
      say("  proxy and disables Google sign-in. A timestamped backup is kept;");
      say("  re-run with --no-antigravity if you do not want this.");
      summary.editors.antigravity = mergeFile(
        "Antigravity", antigravityConfigPath(home), mergeAntigravityConfig);
    } else {
      summary.editors.antigravity = "snippet-only";
      say(options.noAntigravity
        ? "Antigravity: snippet only (--no-antigravity)."
        : "Antigravity: not detected (~/.gemini/config missing); snippet only.");
      if (!options.noAntigravity) {
        say("  Pass --with-antigravity to write ~/.gemini/config/config.json anyway.");
      }
    }
    summary.editors.cline = "manual-snippet";
    say("Cline/Roo: manual steps in snippets/cline-roo-manual.md (UI-only settings).");
    say(`Start the proxy for VS Code/Continue/Antigravity/Cline with:`);
    say(`  npx opencode-muse-plugin serve   # http://127.0.0.1:${port}/v1`);
  }

  // 4. Verify with OpenCode.
  if (dryRun) {
    plan("Would run `opencode models` (if OpenCode is on PATH) and look for");
    plan(`  ${MODEL_REF}.`);
  } else {
    const models = runner("opencode", ["models"]);
    if (models.notFound) {
      say("! OpenCode was not found on PATH, so verification was skipped.");
      say("  Install OpenCode, then check with: opencode models");
    } else if (models.stdout.includes(MODEL_REF)) {
      summary.verified = true;
      say(`✓ Verified: \`opencode models\` lists ${MODEL_REF}.`);
    } else {
      summary.verified = false;
      say(`! \`opencode models\` did not list ${MODEL_REF} yet.`);
      say("  Fully restart OpenCode, then run: opencode models");
      say(`  In the UI, /models should offer "Muse Desktop".`);
    }
  }

  say("");
  say(dryRun
    ? "Dry run complete — nothing was changed or executed."
    : `Done. Restart OpenCode and pick "Muse Desktop" via /models, or run:`);
  if (!dryRun) say(`  opencode run --model ${MODEL_REF} "Explain this repo's structure"`);
  if (options.checkUpdates && !dryRun) {
    // Non-blocking notice only; never downloads without the update command.
    import("./update.js")
      .then(({ checkForUpdateNotice }) => checkForUpdateNotice({ log: say }))
      .catch(() => {});
  }
  return summary;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (opts.help || opts.command === "help") {
    console.log(HELP);
    return 0;
  }
  if (opts.command === "serve") {
    return serveMain(opts);
  }
  if (opts.command === "update") {
    try {
      const { runUpdate } = await import("./update.js");
      const result = await runUpdate(opts, {
        installFn: (o) => install({ ...o, checkUpdates: false }),
      });
      return result.error ? 1 : 0;
    } catch (e) {
      console.error(`Update failed: ${e.message}`);
      return 1;
    }
  }
  if (opts.command !== "install") {
    console.error(`Unknown command: ${opts.command} (supported: install, update, serve; try --help)`);
    return 2;
  }
  try {
    install({ ...opts, checkUpdates: true });
    return 0;
  } catch (e) {
    console.error(`Install failed: ${e.message}`);
    return 1;
  }
}

async function serveMain(opts) {
  const { startProxy } = await import("./proxy.js");
  const { MODEL_ID } = await import("./core.js");
  try {
    const { port, tokenPath } = await startProxy({ port: opts.port ?? undefined });
    console.log(`opencode-muse-plugin proxy listening on http://127.0.0.1:${port}/v1`);
    console.log(`Model: ${MODEL_ID}  |  Auth: Bearer token from ${tokenPath ?? "OPENCODE_MUSE_PLUGIN_TOKEN"}`);
    console.log("Localhost only. Keep the token private; Ctrl+C to stop.");
    import("./update.js")
      .then(({ checkForUpdateNotice }) => checkForUpdateNotice({}))
      .catch(() => {});
    return 0; // server keeps the process alive
  } catch (e) {
    console.error(`Failed to start proxy: ${e.message}`);
    return 1;
  }
}
