import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, mergePluginEntry, parseArgs } from "../src/installer.js";
import { mergeAntigravityConfig, mergeContinueConfig, mergeVsCodeConfig } from "../src/editors.js";
import { resolveOptions } from "../src/muse-cli.js";

const ENTRY = "/home/you/.config/opencode/opencode-muse-plugin";

test("mergePluginEntry creates config from empty", () => {
  const { text, changed } = mergePluginEntry("", ENTRY);
  assert.equal(changed, true);
  assert.match(text, /"plugins": \["\/home\/you/);
});

test("mergePluginEntry appends to existing plugins preserving comments", () => {
  const src = `{\n  // my config\n  "$schema": "https://opencode.ai/config.json",\n  "plugins": ["other-plugin"],\n  "theme": "dark"\n}\n`;
  const { text, changed } = mergePluginEntry(src, ENTRY);
  assert.equal(changed, true);
  assert.match(text, /\/\/ my config/);
  assert.match(text, /"other-plugin", "\/home\/you/);
  assert.match(text, /"theme": "dark"/);
});

test("mergePluginEntry handles trailing comma and empty array", () => {
  const a = mergePluginEntry(`{ "plugins": ["x",] }`, ENTRY);
  assert.match(a.text, /"x", "\/home\/you/);
  const b = mergePluginEntry(`{ "plugins": [] }`, ENTRY);
  assert.match(b.text, /"plugins": \["\/home\/you/);
});

test("mergePluginEntry adds plugins key when missing, idempotent", () => {
  const src = `{\n  "theme": "dark" // keep me\n}\n`;
  const first = mergePluginEntry(src, ENTRY);
  assert.match(first.text, /"theme": "dark",\n {2}"plugins": \["\/home\/you/);
  assert.match(first.text, /\/\/ keep me/);
  const second = mergePluginEntry(first.text, ENTRY);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test("parseArgs defaults and flags", () => {
  assert.equal(parseArgs([]).command, "install");
  const o = parseArgs(["install", "--dry-run", "--yes", "--port", "9999", "--with-antigravity"]);
  assert.deepEqual([o.dryRun, o.yes, o.port, o.withAntigravity], [true, true, 9999, true]);
  assert.equal(parseArgs(["serve"]).command, "serve");
  assert.throws(() => parseArgs(["--nope"]), /Unknown argument/);
});

test("env vars: OPENCODE_MUSE_PLUGIN_* primary, CHEMSEDDINE201_*/ROMANOV_* fallback", () => {
  const legacy = resolveOptions({}, { ROMANOV_TIMEOUT_SECONDS: "42", ROMANOV_THREAD_ID: "t-old" });
  assert.equal(legacy.timeoutSeconds, 42);
  assert.equal(legacy.threadId, "t-old");
  const current = resolveOptions({}, {
    OPENCODE_MUSE_PLUGIN_TIMEOUT_SECONDS: "9",
    CHEMSEDDINE201_TIMEOUT_SECONDS: "7", ROMANOV_TIMEOUT_SECONDS: "42",
  });
  assert.equal(current.timeoutSeconds, 9);
  const previous = resolveOptions({}, { CHEMSEDDINE201_TIMEOUT_SECONDS: "7" });
  assert.equal(previous.timeoutSeconds, 7);
});

function fakeRunner({ museCli = true, opencodeModels = "" } = {}) {
  const calls = [];
  const runner = (file, args) => {
    calls.push([file, ...args]);
    if (file === "muse-cli" && args[0] === "--help") {
      return museCli ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "", notFound: true };
    }
    if (file === "muse-cli" && args[0] === "status") return { status: 0, stdout: "ok", stderr: "" };
    if (file === "opencode") return { status: 0, stdout: opencodeModels, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

function tempHome() {
  return mkdtempSync(join(tmpdir(), "chemseddine-test-"));
}

test("install dry-run changes and runs nothing", () => {
  const home = tempHome();
  const configPath = join(home, ".config", "opencode", "opencode.jsonc");
  const { runner, calls } = fakeRunner();
  const summary = install({
    dryRun: true, home, env: {}, configPath, runner, log: () => {}, platform: "linux",
  });
  assert.equal(calls.length, 0);
  assert.equal(existsSync(configPath), false);
  assert.equal(summary.editors.antigravity, "snippet-only");
});

test("install writes config with backup, token, snippets; auto-links VS Code + Continue", () => {
  const home = tempHome();
  const configDir = join(home, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "opencode.jsonc");
  writeFileSync(configPath, `{\n  // keep\n  "plugins": ["other"]\n}\n`);
  mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
  mkdirSync(join(home, ".continue"), { recursive: true });
  const { runner } = fakeRunner({ opencodeModels: "chemseddine201/chemseddine201\n" });
  const summary = install({ home, env: {}, configPath, runner, log: () => {}, platform: "linux" });

  const config = readFileSync(configPath, "utf8");
  assert.match(config, /\/\/ keep/);
  assert.match(config, /opencode-muse-plugin/);
  assert.ok(summary.backupPath && existsSync(summary.backupPath));
  assert.equal(summary.verified, true);
  assert.equal(summary.editors.vscode, "auto-linked");
  assert.equal(summary.editors.continue, "auto-linked");
  assert.equal(summary.editors.antigravity, "snippet-only");
  assert.equal(summary.editors.cline, "manual-snippet");
  assert.ok(existsSync(summary.tokenPath));
  const token = readFileSync(summary.tokenPath, "utf8").trim();
  assert.match(token, /^chd_[0-9a-f]{64}$/);
  const vscode = JSON.parse(readFileSync(join(home, ".config", "Code", "User", "chatLanguageModels.json"), "utf8"));
  assert.equal(vscode[0].vendor, "customendpoint");
  assert.equal(vscode[0].apiKey, token);
  assert.equal(vscode[0].models[0].id, "chemseddine201");
  const cont = readFileSync(join(home, ".continue", "config.yaml"), "utf8");
  assert.match(cont, /apiBase: http:\/\/127\.0\.0\.1:8787\/v1/);
  assert.ok(readdirSync(summary.snippetsDir).includes("antigravity-gateway.json"));
  // Plugin files copied next to the config.
  assert.ok(existsSync(join(configDir, "opencode-muse-plugin", "src", "plugin-v2.js")));
  // Idempotent second run reuses token.
  const again = install({ home, env: {}, configPath, runner, log: () => {}, platform: "linux" });
  assert.equal(again.configChanged, false);
  assert.equal(readFileSync(again.tokenPath, "utf8").trim(), token);
});

test("missing muse-cli: remote script NOT run without --yes, run with --yes", () => {
  const home = tempHome();
  const configPath = join(home, ".config", "opencode", "opencode.jsonc");
  const no = fakeRunner({ museCli: false });
  const s1 = install({ home, env: {}, configPath, runner: no.runner, log: () => {}, platform: "linux" });
  assert.equal(s1.museCliInstallRan, false);
  assert.ok(!no.calls.some((c) => c[0] === "bash"));

  const yes = fakeRunner({ museCli: false });
  const s2 = install({ yes: true, home, env: {}, configPath, runner: yes.runner, log: () => {}, platform: "linux" });
  assert.equal(s2.museCliInstallRan, true);
  assert.ok(yes.calls.some((c) => c[0] === "bash" && c.join(" ").includes("install.sh")));
});

test("antigravity merge only via opt-in editors list", () => {
  const home = tempHome();
  const configPath = join(home, ".config", "opencode", "opencode.jsonc");
  const { runner } = fakeRunner();
  const summary = install({
    home, env: {}, configPath, runner, log: () => {}, platform: "linux",
    editors: ["opencode", "antigravity"],
  });
  assert.equal(summary.editors.antigravity, "auto-linked");
  const ag = JSON.parse(readFileSync(join(home, ".gemini", "config", "config.json"), "utf8"));
  assert.equal(ag.gateway.wireProtocol, "openai");
  assert.equal(ag.gateway.url, "http://127.0.0.1:8787");
  assert.equal(ag.models.list[0].modelId, "chemseddine201");
});

test("editor merges preserve existing entries", () => {
  const vs = mergeVsCodeConfig(JSON.stringify([{ name: "Other", vendor: "openai", models: [] }]),
    { token: "t", port: 8787 });
  assert.equal(JSON.parse(vs.text).length, 2);
  const cont = mergeContinueConfig("name: X\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: A\n    provider: openai\n    model: a\n    apiBase: https://example.com/v1\n    apiKey: k\n",
    { token: "t", port: 8787 });
  assert.match(cont.text, /name: A/);
  assert.match(cont.text, /model: chemseddine201/);
  const ag = mergeAntigravityConfig(JSON.stringify({ plugins: { x: 1 }, models: { list: [{ modelId: "gemini-x" }] } }),
    { token: "t", port: 8787 });
  const parsed = JSON.parse(ag.text);
  assert.deepEqual(parsed.plugins, { x: 1 });
  assert.equal(parsed.models.list.length, 2); // existing gemini-x + default only
  assert.equal(parsed.models.list[1].displayName, "Muse Desktop");
});
