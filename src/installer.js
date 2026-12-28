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
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync,
  writeFileSync,
} from "node:fs";
import { appConfigDir, ensureToken, proxyPort } from "./local-config.js";
import {
  antigravityConfigPath, continueConfigPath, mergeAntigravityConfig,
  mergeContinueConfig, mergeEditorConfig, snippetFiles, editorConfigPath,
  editorUserDir,
} from "./editors.js";
import {
  EXTEND_WARNING, applyAntigravityExtend, cleanupAntigravity,
} from "./antigravity-install.js";
import {
  MODEL_REF, PACKAGE_NAME, defaultConfigPath, museCliInstallCommand,
} from "./installer-cli.js";
import { mergePluginEntry } from "./jsonc-merge.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Public surface kept stable for bin/ and tests: the pieces that moved to
// sibling modules are re-exported from here.
export { HELP, MODEL_REF, PACKAGE_NAME, defaultConfigPath, museCliInstallCommand, parseArgs } from "./installer-cli.js";
export { mergePluginEntry } from "./jsonc-merge.js";
export {
  EXTEND_WARNING, antigravityBackupDefault, applyAntigravityExtend,
  cleanupAntigravity, removeAntigravityExtend, restoreAntigravity,
} from "./antigravity-install.js";
export { main } from "./installer-main.js";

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
    if (!existing) say("  Created new file (nothing existed to back up).");
  }

  // 3b. Local proxy token + editor auto-linking / snippets.
  const port = proxyPort(env, options.port ?? undefined);
  summary.port = port;
  const editors = new Set(options.editors ?? ["opencode", "editor", "continue"]);
  // Antigravity is explicit opt-in ONLY: gateway mode takes over all of
  // its inference and disables Google models, so merely detecting it (or
  // it being in the default editor list) must never write there.
  const antigravityOptIn = !options.noAntigravity &&
    (options.withAntigravity ||
     (Array.isArray(options.editors) && options.editors.includes("antigravity")));
  if (antigravityOptIn) editors.add("antigravity");
  const antigravityExtend = !options.noAntigravity && Boolean(options.extendAntigravity);
  if (antigravityOptIn && antigravityExtend) {
    throw new Error("--with-antigravity (replace) and --extend-antigravity (extend) are mutually exclusive; pick one.");
  }
  const antigravityDetected = existsSync(join(home, ".gemini", "config"));
  const antigravityAuto = antigravityOptIn;
  summary.editors.opencode = editors.has("opencode") ? "auto-linked" : "skipped";
  if (dryRun) {
    plan(`Would generate/reuse the local proxy token in ${appConfigDir(env, home)}`);
    plan(`Would write editor snippets (the editor, Continue, Antigravity, Cline/Roo)`);
    plan(`  to ${join(appConfigDir(env, home), "snippets")} (contains the token).`);
    if (editors.has("editor")) plan(`Would auto-link the editor if ${editorUserDir(platform, env, home)} exists.`);
    if (editors.has("continue")) plan(`Would auto-link Continue if ${join(home, ".continue")} exists.`);
    if (antigravityExtend) {
      for (const line of EXTEND_WARNING) plan(line);
      applyAntigravityExtend({ platform, env, home, port: options.extendPort ?? undefined, dryRun: true, log: plan, now, envRunner: options.envRunner });
      cleanupAntigravity({ home, env, port, dryRun: true, log: say, now });
    } else if (antigravityAuto) {
      plan(`Would write Antigravity gateway config ${antigravityConfigPath(home)} (explicit opt-in; backup first; existing models/default preserved). WARNING: gateway mode routes ALL Antigravity inference to the local proxy and disables Google sign-in/models.`);
    } else {
      plan(`Antigravity: snippet only — a default install never writes ${antigravityConfigPath(home)}, even when Antigravity is detected${antigravityDetected ? " (it is)" : ""}. WARNING: gateway mode routes ALL Antigravity inference to the local proxy and disables Google sign-in/models. Opt in explicitly with: npx opencode-muse-plugin install --with-antigravity`);
      cleanupAntigravity({ home, env, port, dryRun: true, log: say, now });
    }
    plan("Cline/Roo: manual snippet only (settings live in the extension UI).");
    summary.editors.editor = "dry-run";
    summary.editors.continue = "dry-run";
    summary.editors.antigravity = antigravityExtend ? "extend-dry-run" : antigravityAuto ? "dry-run" : "snippet-only";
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
        let backupPath = null;
        if (existingText) {
          // Backup rule: never modify a user's config file without a
          // timestamped backup next to it first, path printed.
          const stamp = now().toISOString().replace(/[:.]/g, "-");
          backupPath = `${path}.bak-${stamp}`;
          writeFileSync(backupPath, existingText);
        }
        writeFileSync(path, mergedFile.text);
        say(`✓ ${label}: auto-linked (${path})`);
        say(backupPath
          ? `  Backup written before modifying: ${backupPath}`
          : "  Created new file (nothing existed to back up).");
        return "auto-linked";
      } catch (e) {
        say(`! ${label}: could not auto-merge ${path} (${e.message}). Use the snippet in ${snippetsDir}.`);
        return "snippet-only";
      }
    };

    if (editors.has("editor")) {
      summary.editors.editor = existsSync(editorUserDir(platform, env, home))
        ? mergeFile("the editor", editorConfigPath(platform, env, home), mergeEditorConfig)
        : "not-detected";
      if (summary.editors.editor === "not-detected") {
        say("! the editor user directory not detected; snippet generated instead.");
      }
    } else summary.editors.editor = "skipped";

    if (editors.has("continue")) {
      summary.editors.continue = existsSync(join(home, ".continue"))
        ? mergeFile("Continue", continueConfigPath(home), mergeContinueConfig)
        : "not-detected";
      if (summary.editors.continue === "not-detected") {
        say("! Continue (~/.continue) not detected; snippet generated instead.");
      }
    } else summary.editors.continue = "skipped";

    if (antigravityExtend) {
      for (const line of EXTEND_WARNING) say(line);
      // Extend and gateway-replace must never coexist: clean any gateway
      // damage/entries first, then apply extend alongside native models.
      summary.antigravityCleanup = cleanupAntigravity({
        home, env, port, token: ensured.token, log: say, now,
      });
      summary.antigravityExtend = applyAntigravityExtend({
        platform, env, home, port: options.extendPort ?? undefined, log: say, now,
        envRunner: options.envRunner,
      });
      summary.editors.antigravity = "extend-opt-in";
      say("Start BOTH proxies before opening Antigravity:");
      say("  npx opencode-muse-plugin serve-extend");
      say("Then fully restart Antigravity and pick Muse Desktop alongside");
      say("your existing models. Undo with: npx opencode-muse-plugin restore-antigravity");
    } else if (antigravityAuto) {
      say("! Antigravity: writing its gateway config (explicit opt-in).");
      say("! WARNING: gateway mode routes ALL Antigravity inference to the local");
      say("  proxy and disables Google sign-in/models. A timestamped backup is");
      say("  kept, your existing models and default model are preserved, and");
      say("  `npx opencode-muse-plugin restore-antigravity` undoes this.");
      summary.editors.antigravity = mergeFile(
        "Antigravity", antigravityConfigPath(home), mergeAntigravityConfig);
    } else {
      summary.editors.antigravity = "snippet-only";
      // Self-healing migration: older versions auto-linked Antigravity on
      // detection and hid the user's Google models. A normal install or
      // update now removes only what those versions added.
      summary.antigravityCleanup = cleanupAntigravity({
        home, env, port, token: ensured.token, log: say, now,
      });
      say("Antigravity: snippet only — a default install never writes");
      say(`  ${antigravityConfigPath(home)}, even when Antigravity is detected${antigravityDetected ? " (it is)" : ""}.`);
      say("! WARNING: Antigravity gateway mode routes ALL Antigravity inference");
      say("  to the local proxy and disables Google sign-in/models. Only opt in");
      say("  if you really want that:");
      say("    npx opencode-muse-plugin install --with-antigravity");
      say("  Or EXTEND instead (Muse Desktop alongside native models, unofficial,");
      say("  ToS risk — read the warning first):");
      say("    npx opencode-muse-plugin install --extend-antigravity");
      say("  Undo any previous gateway write with:");
      say("    npx opencode-muse-plugin restore-antigravity");
    }
    summary.editors.cline = "manual-snippet";
    say("Cline/Roo: manual steps in snippets/cline-roo-manual.md (UI-only settings).");
    say(`Start the proxy for the editor/Continue/Antigravity/Cline with:`);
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
