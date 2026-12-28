// Self-update: check the npm registry for a newer opencode-muse-plugin,
// and (only via the explicit `update` command) install it with npx.
// The background notice used by install/serve never downloads anything.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "opencode-muse-plugin";
export const REGISTRY_LATEST_URL =
  `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

export function currentVersion() {
  try {
    const pkg = JSON.parse(readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Compare dotted numeric versions. Returns -1, 0 or 1 (a vs b). */
export function compareVersions(a, b) {
  const pa = String(a).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Latest published version, or null on any failure (offline, 404, …). */
export async function fetchLatestVersion({ fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  if (typeof fetchImpl !== "function") return null;
  try {
    const res = await fetchImpl(REGISTRY_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.version === "string" ? data.version : null;
  } catch {
    return null;
  }
}

/**
 * Non-blocking update notice for install/serve. Fire-and-forget: returns a
 * promise that always resolves; prints only when a newer version exists.
 * Never downloads or installs anything.
 */
export function checkForUpdateNotice({ log = console.log, fetchImpl, current = currentVersion() } = {}) {
  return fetchLatestVersion({ fetchImpl })
    .then((latest) => {
      if (latest && compareVersions(latest, current) > 0) {
        log(`! Update available: opencode-muse-plugin ${current} -> ${latest}. ` +
          `Run: npx opencode-muse-plugin update`);
        return latest;
      }
      return null;
    })
    .catch(() => null);
}

/** Flags forwarded from `update` to the fresh `install` run. */
export function forwardedInstallArgs(opts = {}) {
  const args = [];
  if (opts.yes) args.push("--yes");
  if (opts.withAntigravity) args.push("--with-antigravity");
  if (opts.extendAntigravity) args.push("--extend-antigravity");
  if (opts.extendPort != null && Number.isFinite(opts.extendPort)) args.push("--extend-port", String(opts.extendPort));
  if (opts.noAntigravity) args.push("--no-antigravity");
  if (opts.port != null && Number.isFinite(opts.port)) args.push("--port", String(opts.port));
  if (Array.isArray(opts.editors) && opts.editors.length) {
    args.push("--editors", opts.editors.join(","));
  }
  if (opts.configPath) args.push("--config", opts.configPath);
  if (opts.pluginEntry) args.push("--plugin-entry", opts.pluginEntry);
  if (opts.dryRun) args.push("--dry-run");
  return args;
}

function defaultNpxRunner(args, platform = process.platform) {
  // Windows: npx is npx.cmd, which Node refuses to spawn without a shell.
  // Args are built from validated parsed options only (never raw argv).
  const win = platform === "win32";
  const res = spawnSync(win ? "npx.cmd" : "npx", args, {
    shell: win,
    windowsHide: true,
    stdio: "inherit",
    timeout: 300_000,
  });
  return { status: res.status ?? 1, notFound: res.error?.code === "ENOENT", error: res.error ?? null };
}

/**
 * `update` command. If npm has a newer version, installs it via
 * `npx -y opencode-muse-plugin@<latest> install <forwarded flags>`,
 * which re-links every editor. The exact version is pinned: an
 * unpinned npx run can resolve a stale cached release instead
 * (owner-verified 2026-12-27: after updating to 0.8.8, a plain
 * `npx opencode-muse-plugin serve-extend` still ran cached 0.8.6).
 * If already current (or registry unreachable), re-runs the local
 * installer to refresh editor links.
 * Seams: fetchImpl, npxRunner, installFn, log, current.
 */
export async function runUpdate(opts = {}, seams = {}) {
  const {
    log = (line) => console.log(line),
    fetchImpl,
    npxRunner = (args) => defaultNpxRunner(args, seams.platform ?? process.platform),
    installFn,
    current = currentVersion(),
  } = seams;
  const latest = await fetchLatestVersion({ fetchImpl });
  if (latest && compareVersions(latest, current) > 0) {
    const args = ["-y", `${PACKAGE_NAME}@${latest}`, "install",
      ...forwardedInstallArgs(opts)];
    log(`Update available: ${current} -> ${latest}. Installing and re-linking editors…`);
    log(`  npx ${args.join(" ")}`);
    if (opts.dryRun) {
      log("[dry-run] Would run the command above; nothing executed.");
      return { updated: false, dryRun: true, current, latest };
    }
    const res = npxRunner(args);
    if (res.notFound) {
      log("! npx was not found on PATH. Install Node.js >= 18, then re-run update.");
      return { updated: false, current, latest, error: "npx-not-found" };
    }
    if (res.status !== 0) {
      log(`! Update install exited with code ${res.status}. Your existing setup is unchanged.`);
      return { updated: false, current, latest, error: `exit-${res.status}` };
    }
    log(`✓ Updated to ${latest} and re-linked editors. Restart OpenCode/the editor/Antigravity.`);
    return { updated: true, current, latest };
  }
  // Never downgrade: when the running package is ahead of npm latest
  // (e.g. an unpublished 0.9.0 while npm still serves 0.8.10), installing
  // "latest" would silently replace it with the older release. Re-link
  // with the running version's own installer instead.
  const ahead = latest !== null && compareVersions(current, latest) > 0;
  log(ahead
    ? `✓ Already up to date — running ${current} is ahead of npm latest ${latest}; ` +
      `not downgrading. Re-linking editors with ${current}…`
    : latest
      ? `✓ Already up to date (${current}). Re-running install to refresh editor links…`
      : `! Could not reach the npm registry; assuming ${current} is current. Re-linking editors…`);
  if (installFn) installFn(opts);
  return { updated: false, current, latest, ahead, relinked: Boolean(installFn) };
}
