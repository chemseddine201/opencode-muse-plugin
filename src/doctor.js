// `doctor` command: read-only health checks with exact fix commands.
// Never mutates config, never prints credentials/cookies/account data:
// muse-cli output is reduced to exit status and a version-shaped token.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverModels } from "./models.js";
import { resolveOptions } from "./muse-cli.js";
import { museCliInstallCommand } from "./installer-cli.js";
import {
  antigravitySettingsCandidates, readExtendSetting,
} from "./antigravity-extend.js";
import { antigravityConfigPath, stripBom } from "./editors.js";

function defaultRunner(file, args) {
  const res = spawnSync(file, args, {
    encoding: "utf8", windowsHide: true, timeout: 20000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ?? null,
  };
}

function versionToken(text) {
  const m = /\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/.exec(String(text ?? ""));
  return m ? m[1] : null;
}

function timed(now, fn) {
  const start = now();
  const result = fn();
  return { ...result, durationMs: Math.max(0, Math.round(now() - start)) };
}

/** Antigravity mode from on-disk config, read-only. */
export function antigravityMode({
  platform = process.platform, env = process.env, home = homedir(),
} = {}) {
  for (const path of antigravitySettingsCandidates(platform, env, home)) {
    if (!existsSync(path)) continue;
    const value = readExtendSetting(readFileSync(path, "utf8"));
    if (typeof value === "string"
      && /^http:\/\/127\.0\.0\.1:\d+$/.test(value)) {
      return { mode: "extend", detail: `jetski.cloudCodeUrl=${value}` };
    }
  }
  const gatewayPath = antigravityConfigPath(home);
  if (existsSync(gatewayPath)) {
    try {
      const parsed = JSON.parse(stripBom(readFileSync(gatewayPath, "utf8")));
      if (parsed && typeof parsed === "object" && "gateway" in parsed) {
        return { mode: "gateway", detail: "gateway section present" };
      }
    } catch { /* unparseable: report untouched, doctor never writes */ }
  }
  return { mode: "untouched", detail: "no extend setting or gateway section" };
}

/**
 * Run all checks. `runner(file, args)` injectable for tests.
 * Returns { ok, checks: [{name,status,detail,fix,durationMs}], totalMs }.
 * status: "ok" | "warn" | "fail". ok = no fails.
 */
export function runDoctor({
  runner = defaultRunner,
  env = process.env,
  home = homedir(),
  platform = process.platform,
  nodeVersion = process.versions.node,
  now = () => Date.now(),
} = {}) {
  const checks = [];
  const add = (check) => checks.push(check);

  add(timed(now, () => {
    const major = Number(String(nodeVersion).split(".")[0]);
    return major >= 18
      ? { name: "node", status: "ok", detail: `Node ${nodeVersion}` }
      : { name: "node", status: "fail", detail: `Node ${nodeVersion} is too old`,
        fix: "Install Node.js 18 or newer from https://nodejs.org" };
  }));

  const museCli = resolveOptions({}, env).command;
  let musePresent = false;
  add(timed(now, () => {
    const res = runner(museCli, ["--version"]);
    if (res.error?.code === "ENOENT") {
      return { name: "muse-cli", status: "fail",
        detail: `muse-cli not found ("${museCli}")`,
        fix: museCliInstallCommand(platform).display };
    }
    musePresent = true;
    const version = versionToken(res.stdout) ?? versionToken(res.stderr);
    return { name: "muse-cli", status: "ok",
      detail: version ? `muse-cli ${version}` : "muse-cli present" };
  }));

  add(timed(now, () => {
    if (!musePresent) {
      return { name: "muse-cli-login", status: "fail",
        detail: "cannot check login without muse-cli",
        fix: museCliInstallCommand(platform).display };
    }
    const res = runner(museCli, ["status"]);
    return res.status === 0
      ? { name: "muse-cli-login", status: "ok",
        detail: "muse-cli status succeeded (logged in)" }
      : { name: "muse-cli-login", status: "fail",
        detail: "muse-cli status failed (likely logged out or expired)",
        fix: "muse-cli auth export" };
  }));

  add(timed(now, () => {
    const res = runner("opencode", ["--version"]);
    if (res.error?.code === "ENOENT") {
      return { name: "opencode", status: "warn",
        detail: "opencode not found on PATH (proxy/editors may still work)",
        fix: "Install OpenCode, then run: npx opencode-muse-plugin install" };
    }
    const version = versionToken(res.stdout) ?? versionToken(res.stderr);
    return { name: "opencode", status: "ok",
      detail: version ? `OpenCode ${version}` : "OpenCode present" };
  }));

  add(timed(now, () => {
    const models = discoverModels(env);
    return { name: "models", status: "ok",
      detail: `discovered: ${models.map((m) => m.id).join(", ")}` };
  }));

  add(timed(now, () => {
    const { mode, detail } = antigravityMode({ platform, env, home });
    return { name: "antigravity", status: "ok",
      detail: `mode=${mode} (${detail})` };
  }));

  const totalMs = checks.reduce((sum, c) => sum + c.durationMs, 0);
  return { ok: !checks.some((c) => c.status === "fail"), checks, totalMs };
}

/**
 * Redacted structural shape of a JSON value: keys, types, array
 * lengths and string lengths only — never values. Used to verify the
 * undocumented subagents.list/status response shape on the owner's
 * machine without leaking names, ids, or account data.
 */
export function shapeOf(value, depth = 0) {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    return value.length
      ? `array(${value.length})[${shapeOf(value[0], depth + 1)}]`
      : "array(0)";
  }
  const t = typeof value;
  if (t === "string") return `string(${value.length})`;
  if (t !== "object") return t;
  if (depth >= 4) return "object{…}";
  const keys = Object.keys(value).slice(0, 40);
  return `object{${keys.map((k) => `${k}:${shapeOf(value[k], depth + 1)}`).join(", ")}}`;
}

/**
 * `doctor --subagents-shape`: call the raw subagents.list/status
 * gateway routes (GET, no body — routes.json in muse-cli) and print
 * only their redacted shapes. Run it WHILE a subagent turn runs so
 * the shape includes live workers. Read-only; prints no values.
 */
export function runSubagentsShape({ runner = defaultRunner, env = process.env } = {}) {
  const museCli = resolveOptions({}, env).command;
  const lines = ["subagents raw-route shapes (values redacted)"];
  let ok = true;
  for (const method of ["subagents.list", "subagents.status"]) {
    const res = runner(museCli, ["raw", method]);
    let shape = null;
    try { shape = shapeOf(JSON.parse(res.stdout)); } catch { /* not JSON */ }
    if (res.status === 0 && shape) {
      lines.push(`${method}: ok ${shape}`);
    } else {
      ok = false;
      lines.push(`${method}: failed (exit ${res.status ?? 1})`
        + (shape ? ` ${shape}` : " non-JSON output"));
    }
  }
  lines.push("Share these two lines (no values in them) so subagent"
    + " names/status can be wired precisely.");
  return { ok, text: lines.join("\n") };
}

export function formatDoctorReport(report) {
  const mark = { ok: "✓", warn: "!", fail: "✗" };
  const lines = ["opencode-muse-plugin doctor (read-only)"];
  for (const check of report.checks) {
    lines.push(`${mark[check.status]} ${check.name}: ${check.detail} (${check.durationMs}ms)`);
    if (check.fix) lines.push(`    fix: ${check.fix}`);
  }
  lines.push(report.ok
    ? `All required checks passed (${report.totalMs}ms).`
    : `Some checks failed (${report.totalMs}ms) — run the fix commands above.`);
  return lines.join("\n");
}
