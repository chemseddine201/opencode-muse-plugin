import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, parseArgs } from "../src/installer.js";
import {
  checkForUpdateNotice, compareVersions, currentVersion,
  fetchLatestVersion, forwardedInstallArgs, runUpdate,
} from "../src/update.js";

const fakeFetch = (version) => async () => ({
  ok: true, json: async () => ({ version }),
});

test("compareVersions and currentVersion", () => {
  assert.equal(compareVersions("0.5.0", "0.3.9"), 1);
  assert.equal(compareVersions("0.5.0", "0.5.0"), 0);
  assert.equal(compareVersions("0.3.0", "0.5.0"), -1);
  assert.equal(currentVersion(), "0.10.1");
});

test("fetchLatestVersion handles failure", async () => {
  assert.equal(await fetchLatestVersion({ fetchImpl: fakeFetch("9.9.9") }), "9.9.9");
  assert.equal(await fetchLatestVersion({ fetchImpl: async () => { throw new Error("offline"); } }), null);
  assert.equal(await fetchLatestVersion({ fetchImpl: async () => ({ ok: false }) }), null);
});

test("update notice prints only when newer, never installs", async () => {
  const lines = [];
  const latest = await checkForUpdateNotice({
    log: (l) => lines.push(l), fetchImpl: fakeFetch("9.9.9"), current: "0.5.0",
  });
  assert.equal(latest, "9.9.9");
  assert.match(lines.join("\n"), /npx opencode-muse-plugin update/);
  const quiet = [];
  await checkForUpdateNotice({ log: (l) => quiet.push(l), fetchImpl: fakeFetch("0.5.0"), current: "0.5.0" });
  assert.equal(quiet.length, 0);
});

test("forwardedInstallArgs forwards flags", () => {
  assert.deepEqual(
    forwardedInstallArgs({ yes: true, withAntigravity: true, port: 9999, editors: ["editor"] }),
    ["--yes", "--with-antigravity", "--port", "9999", "--editors", "editor"]);
  assert.deepEqual(forwardedInstallArgs({ noAntigravity: true }), ["--no-antigravity"]);
  assert.equal(parseArgs(["update", "--no-antigravity"]).command, "update");
  assert.equal(parseArgs(["update", "--no-antigravity"]).noAntigravity, true);
});

test("runUpdate installs newer via npx with forwarded flags", async () => {
  const calls = [];
  const result = await runUpdate(
    { yes: true, withAntigravity: true },
    {
      fetchImpl: fakeFetch("0.6.0"), current: "0.5.0", log: () => {},
      npxRunner: (args) => { calls.push(args); return { status: 0 }; },
      installFn: () => { throw new Error("must not relink locally"); },
    });
  assert.equal(result.updated, true);
  assert.deepEqual(calls, [[
    "-y", "opencode-muse-plugin@0.6.0", "install", "--yes", "--with-antigravity",
  ]]);
});

test("runUpdate when current re-links via local install", async () => {
  let relinked = false;
  const lines = [];
  const result = await runUpdate({}, {
    fetchImpl: fakeFetch("0.5.0"), current: "0.5.0",
    log: (l) => lines.push(l),
    npxRunner: () => { throw new Error("must not run npx"); },
    installFn: () => { relinked = true; },
  });
  assert.equal(result.updated, false);
  assert.equal(result.relinked, true);
  assert.equal(relinked, true);
  assert.match(lines.join("\n"), /Already up to date/);
});

function fakeRunner() {
  return (file, args) => {
    if (file === "opencode") return { status: 0, stdout: "opencode-muse-plugin/muse-desktop\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
}

test("default install never writes Antigravity config, even when detected", () => {
  const home = mkdtempSync(join(tmpdir(), "omp-test-"));
  const gemini = join(home, ".gemini", "config");
  mkdirSync(gemini, { recursive: true });
  const original = JSON.stringify({
    keep: 1,
    models: { defaultModelId: "gemini-x", list: [{ modelId: "gemini-x" }] },
  });
  writeFileSync(join(gemini, "config.json"), original);
  const lines = [];
  const summary = install({
    home, env: {}, platform: "linux", runner: fakeRunner(),
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
    log: (l) => lines.push(l),
  });
  assert.equal(summary.editors.antigravity, "snippet-only");
  // Byte-for-byte untouched: no gateway, no added models, default intact.
  assert.equal(readFileSync(join(gemini, "config.json"), "utf8"), original);
  assert.match(lines.join("\n"), /WARNING: Antigravity gateway mode routes ALL/);
  assert.match(lines.join("\n"), /install --with-antigravity/);
});

test("--no-antigravity opts out even when detected", () => {
  const home = mkdtempSync(join(tmpdir(), "omp-test-"));
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  const summary = install({
    home, env: {}, platform: "linux", runner: fakeRunner(), noAntigravity: true,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
    log: () => {},
  });
  assert.equal(summary.editors.antigravity, "snippet-only");
  assert.equal(existsSync(join(home, ".gemini", "config", "config.json")), false);
});

test("runUpdate never downgrades when running ahead of npm latest", async () => {
  let relinked = false;
  const lines = [];
  const result = await runUpdate({}, {
    fetchImpl: fakeFetch("0.8.10"), current: "0.9.0",
    log: (l) => lines.push(l),
    npxRunner: () => { throw new Error("must not install older latest"); },
    installFn: () => { relinked = true; },
  });
  assert.equal(result.updated, false);
  assert.equal(result.ahead, true);
  assert.equal(relinked, true);
  assert.match(lines.join("\n"), /ahead of npm latest 0\.8\.10; not downgrading/);
});

test("Antigravity config with UTF-8 BOM parses (merge + cleanup path)", async () => {
  const { mergeAntigravityConfig, removeAntigravityOurs, stripBom } =
    await import("../src/editors.js");
  const bom = "\uFEFF" + JSON.stringify({
    models: { defaultModelId: "gemini-x", list: [{ modelId: "gemini-x" }] },
  });
  assert.equal(stripBom(bom).charCodeAt(0), "{".charCodeAt(0));
  const merged = JSON.parse(mergeAntigravityConfig(bom, { token: "t", port: 8787 }).text);
  assert.equal(merged.models.defaultModelId, "gemini-x");
  assert.ok(merged.models.list.some((m) => m.modelId === "gemini-x"));
  const cleaned = removeAntigravityOurs(bom, { token: "t", port: 8787 });
  assert.equal(cleaned.changed, false);
});
