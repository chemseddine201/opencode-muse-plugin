import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, mergePluginEntry, parseArgs, restoreAntigravity } from "../src/installer.js";
import {
  mergeAntigravityConfig, mergeContinueConfig, mergeEditorConfig,
  removeAntigravityOurs,
} from "../src/editors.js";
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

test("install writes config with backup, token, snippets; auto-links the editor + Continue", () => {
  const home = tempHome();
  const configDir = join(home, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, "opencode.jsonc");
  writeFileSync(configPath, `{\n  // keep\n  "plugins": ["other"]\n}\n`);
  mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
  mkdirSync(join(home, ".continue"), { recursive: true });
  const { runner } = fakeRunner({ opencodeModels: "opencode-muse-plugin/muse-desktop\n" });
  const summary = install({ home, env: {}, configPath, runner, log: () => {}, platform: "linux" });

  const config = readFileSync(configPath, "utf8");
  assert.match(config, /\/\/ keep/);
  assert.match(config, /opencode-muse-plugin/);
  assert.ok(summary.backupPath && existsSync(summary.backupPath));
  assert.equal(summary.verified, true);
  assert.equal(summary.editors.editor, "auto-linked");
  assert.equal(summary.editors.continue, "auto-linked");
  assert.equal(summary.editors.antigravity, "snippet-only");
  assert.equal(summary.editors.cline, "manual-snippet");
  assert.ok(existsSync(summary.tokenPath));
  const token = readFileSync(summary.tokenPath, "utf8").trim();
  assert.match(token, /^chd_[0-9a-f]{64}$/);
  const editorConfig = JSON.parse(readFileSync(join(home, ".config", "Code", "User", "chatLanguageModels.json"), "utf8"));
  assert.equal(editorConfig[0].vendor, "customendpoint");
  assert.equal(editorConfig[0].apiKey, token);
  assert.equal(editorConfig[0].models[0].id, "muse-desktop");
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
  assert.equal(ag.models.list[0].modelId, "muse-desktop");
});

test("editor merges preserve existing entries", () => {
  const vs = mergeEditorConfig(JSON.stringify([{ name: "Other", vendor: "openai", models: [] }]),
    { token: "t", port: 8787 });
  assert.equal(JSON.parse(vs.text).length, 2);
  const cont = mergeContinueConfig("name: X\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: A\n    provider: openai\n    model: a\n    apiBase: https://example.com/v1\n    apiKey: k\n",
    { token: "t", port: 8787 });
  assert.match(cont.text, /name: A/);
  assert.match(cont.text, /model: muse-desktop/);
  const ag = mergeAntigravityConfig(JSON.stringify({ plugins: { x: 1 }, models: { list: [{ modelId: "gemini-x" }] } }),
    { token: "t", port: 8787 });
  const parsed = JSON.parse(ag.text);
  assert.deepEqual(parsed.plugins, { x: 1 });
  assert.equal(parsed.models.list.length, 2); // existing gemini-x + default only
  assert.equal(parsed.models.list[1].displayName, "Muse Desktop");
  // No default existed: it stays unset, never forced to ours.
  assert.equal("defaultModelId" in parsed.models, false);
});

test("antigravity opt-in preserves existing default and models exactly", () => {
  const existing = {
    keep: { nested: true },
    models: {
      defaultModelId: "gemini-pro",
      list: [
        { modelId: "gemini-pro", displayName: "Gemini Pro" },
        { modelId: "claude-x", displayName: "Claude X" },
      ],
    },
  };
  const { text } = mergeAntigravityConfig(JSON.stringify(existing), { token: "t", port: 8787 });
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed.keep, { nested: true });
  assert.equal(parsed.models.defaultModelId, "gemini-pro");
  // Existing entries untouched and in order; ours only appended.
  assert.deepEqual(parsed.models.list.slice(0, 2), existing.models.list);
  assert.equal(parsed.models.list.length, 3);
  assert.equal(parsed.models.list[2].modelId, "muse-desktop");
  // Re-running does not duplicate our model.
  const again = JSON.parse(mergeAntigravityConfig(text, { token: "t", port: 8787 }).text);
  assert.equal(again.models.list.length, 3);
  assert.equal(again.models.defaultModelId, "gemini-pro");
});

test("removeAntigravityOurs removes only our entries", () => {
  const damaged = JSON.stringify({
    keep: 1,
    gateway: { enabled: true, url: "http://127.0.0.1:8787", apiKey: "t", wireProtocol: "openai", other: "stay" },
    models: {
      defaultModelId: "muse-desktop",
      list: [{ modelId: "gemini-x" }, { modelId: "muse-desktop" }],
    },
  });
  const r = removeAntigravityOurs(damaged, { token: "t", port: 8787 });
  const parsed = JSON.parse(r.text);
  assert.equal(r.removedGateway, true);
  assert.deepEqual(r.removedModelIds, ["muse-desktop"]);
  assert.equal(r.defaultAction, "removed");
  assert.equal(parsed.keep, 1);
  assert.deepEqual(parsed.gateway, { other: "stay" }); // unrelated keys kept
  assert.deepEqual(parsed.models, { list: [{ modelId: "gemini-x" }] });
  // A gateway that is not ours is never touched.
  const foreign = JSON.stringify({
    gateway: { enabled: true, url: "https://example.com", apiKey: "x", wireProtocol: "openai" },
    models: { defaultModelId: "gemini-x", list: [{ modelId: "gemini-x" }] },
  });
  const untouched = removeAntigravityOurs(foreign, { token: "t", port: 8787 });
  assert.equal(untouched.changed, false);
});

function damagedHome({ withBackup = true } = {}) {
  const home = tempHome();
  const gemini = join(home, ".gemini", "config");
  mkdirSync(gemini, { recursive: true });
  // What the old auto-linking version wrote.
  writeFileSync(join(gemini, "config.json"), JSON.stringify({
    keep: 1,
    gateway: { enabled: true, url: "http://127.0.0.1:8787", apiKey: "old-token", wireProtocol: "openai" },
    models: {
      defaultModelId: "muse-desktop",
      list: [{ modelId: "gemini-pro" }, { modelId: "muse-desktop", displayName: "Muse Desktop" }],
    },
  }, null, 2));
  if (withBackup) {
    writeFileSync(join(gemini, "config.json.bak-2026-12-26T00-00-00-000Z"), JSON.stringify({
      keep: 1,
      models: { defaultModelId: "gemini-pro", list: [{ modelId: "gemini-pro" }] },
    }));
  }
  return { home, gemini };
}

test("migration: new install cleans old-version Antigravity damage", () => {
  const { home, gemini } = damagedHome();
  const { runner } = fakeRunner();
  const lines = [];
  const summary = install({
    home, env: {}, platform: "linux", runner,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
    log: (l) => lines.push(l),
  });
  assert.equal(summary.editors.antigravity, "snippet-only");
  assert.equal(summary.antigravityCleanup.changed, true);
  const ag = JSON.parse(readFileSync(join(gemini, "config.json"), "utf8"));
  assert.equal("gateway" in ag, false);
  assert.equal(ag.keep, 1);
  assert.deepEqual(ag.models.list, [{ modelId: "gemini-pro" }]);
  assert.equal(ag.models.defaultModelId, "gemini-pro"); // restored from backup
  assert.match(lines.join("\n"), /Antigravity cleanup/);
  assert.match(lines.join("\n"), /restored models\.defaultModelId to "gemini-pro"/);
});

test("migration without backup removes forced default, keeps other models", () => {
  const { home, gemini } = damagedHome({ withBackup: false });
  const { runner } = fakeRunner();
  install({
    home, env: {}, platform: "linux", runner,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
    log: () => {},
  });
  const ag = JSON.parse(readFileSync(join(gemini, "config.json"), "utf8"));
  assert.equal("gateway" in ag, false);
  assert.deepEqual(ag.models, { list: [{ modelId: "gemini-pro" }] });
});

test("backup rule: timestamped backup created before modifying any config", () => {
  const home = tempHome();
  const gemini = join(home, ".gemini", "config");
  mkdirSync(gemini, { recursive: true });
  const agOriginal = JSON.stringify({
    models: { defaultModelId: "gemini-pro", list: [{ modelId: "gemini-pro" }] },
  });
  writeFileSync(join(gemini, "config.json"), agOriginal);
  mkdirSync(join(home, ".config", "Code", "User"), { recursive: true });
  const vsOriginal = JSON.stringify([{ name: "Other", vendor: "openai", models: [] }]);
  writeFileSync(join(home, ".config", "Code", "User", "chatLanguageModels.json"), vsOriginal);
  mkdirSync(join(home, ".continue"), { recursive: true });
  const contOriginal = "name: X\nversion: 1.0.0\nschema: v1\nmodels:\n  - name: A\n    provider: openai\n    model: a\n    apiBase: https://example.com/v1\n    apiKey: k\n";
  writeFileSync(join(home, ".continue", "config.yaml"), contOriginal);
  const configDir = join(home, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  const ocOriginal = `{\n  "plugins": ["other"]\n}\n`;
  writeFileSync(join(configDir, "opencode.jsonc"), ocOriginal);

  const { runner } = fakeRunner();
  const lines = [];
  install({
    home, env: {}, platform: "linux", runner, withAntigravity: true,
    configPath: join(configDir, "opencode.jsonc"),
    log: (l) => lines.push(l),
  });

  const backupOf = (dir, base) => readdirSync(dir).find((n) => n.startsWith(`${base}.bak-`));
  const cases = [
    [configDir, "opencode.jsonc", ocOriginal],
    [join(home, ".config", "Code", "User"), "chatLanguageModels.json", vsOriginal],
    [join(home, ".continue"), "config.yaml", contOriginal],
    [gemini, "config.json", agOriginal],
  ];
  for (const [dir, base, original] of cases) {
    const backup = backupOf(dir, base);
    assert.ok(backup, `backup exists for ${base}`);
    // Backup holds the exact pre-modification content.
    assert.equal(readFileSync(join(dir, backup), "utf8"), original);
    // And its path was printed.
    assert.ok(lines.join("\n").includes(join(dir, backup)), `backup path printed for ${base}`);
  }
  // Opt-in still preserved the user's default and existing model.
  const ag = JSON.parse(readFileSync(join(gemini, "config.json"), "utf8"));
  assert.equal(ag.models.defaultModelId, "gemini-pro");
  assert.deepEqual(ag.models.list[0], { modelId: "gemini-pro" });
});

test("restore-antigravity removes only our entries and reports", () => {
  const { home, gemini } = damagedHome();
  const lines = [];
  const result = restoreAntigravity({ home, env: {}, port: 8787, log: (l) => lines.push(l) });
  assert.equal(result.changed, true);
  assert.ok(result.backupPath && existsSync(result.backupPath));
  const ag = JSON.parse(readFileSync(join(gemini, "config.json"), "utf8"));
  assert.equal("gateway" in ag, false);
  assert.equal(ag.models.defaultModelId, "gemini-pro");
  assert.deepEqual(ag.models.list, [{ modelId: "gemini-pro" }]);
  assert.match(lines.join("\n"), /Fully restart Antigravity/);
  // Second run: nothing left to do.
  const again = restoreAntigravity({ home, env: {}, port: 8787, log: () => {} });
  assert.equal(again.changed, false);
  assert.equal(parseArgs(["restore-antigravity"]).command, "restore-antigravity");
});
