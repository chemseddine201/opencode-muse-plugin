import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createExtendServer, geminiToOpenAi, injectExtendModel, isOurGeneration,
  mergeExtendSetting, openAiToGemini, removeExtendSetting,
} from "../src/antigravity-extend.js";
import { EDITOR_CAPABILITIES } from "../src/editors.js";
import { install, parseArgs, restoreAntigravity } from "../src/installer.js";
import { forwardedInstallArgs } from "../src/update.js";

const URL = "http://127.0.0.1:8788";

test("parseArgs: --extend-antigravity / --extend-port, update forwards them", () => {
  const o = parseArgs(["install", "--extend-antigravity", "--extend-port", "9999"]);
  assert.deepEqual([o.extendAntigravity, o.extendPort], [true, 9999]);
  assert.equal(parseArgs([]).extendAntigravity, false);
  assert.deepEqual(
    forwardedInstallArgs({ extendAntigravity: true, extendPort: 9999 }),
    ["--extend-antigravity", "--extend-port", "9999"]);
});

test("editor capability registry documents extend vs replace vs snippet-only", () => {
  const byMode = (m) => EDITOR_CAPABILITIES.filter((e) => e.mode === m).map((e) => e.editor);
  assert.ok(byMode("extend").includes("antigravity"));
  assert.ok(byMode("extend").includes("opencode"));
  assert.deepEqual(byMode("replace"), ["antigravity"]);
  assert.deepEqual(byMode("snippet-only"), ["cline"]);
  assert.equal(
    EDITOR_CAPABILITIES.find((e) => e.flag === "--extend-antigravity").mode, "extend");
});

test("mergeExtendSetting preserves other settings/comments; remove restores", () => {
  const src = `{\n  // keep me\n  "editor.fontSize": 14,\n  "jetski.cloudCodeUrl": "https://example.com"\n}\n`;
  const merged = mergeExtendSetting(src, URL);
  assert.equal(merged.changed, true);
  assert.equal(merged.previousValue, "https://example.com");
  assert.match(merged.text, /\/\/ keep me/);
  assert.match(merged.text, /"editor\.fontSize": 14/);
  assert.match(merged.text, new RegExp(`"jetski\\.cloudCodeUrl": "${URL}"`));
  assert.equal(mergeExtendSetting(merged.text, URL).changed, false);

  const restored = removeExtendSetting(merged.text, { url: URL, previousValue: merged.previousValue });
  assert.equal(restored.action, "restored-previous");
  assert.match(restored.text, /https:\/\/example\.com/);

  const added = mergeExtendSetting(`{ "a": 1 }\n`, URL);
  const removed = removeExtendSetting(added.text, { url: URL });
  assert.equal(removed.action, "removed");
  assert.doesNotMatch(removed.text, /jetski/);
  assert.deepEqual(JSON.parse(removed.text), { a: 1 });

  // A value the user set themselves is never touched.
  const foreign = removeExtendSetting(src, { url: URL });
  assert.equal(foreign.changed, false);
  assert.equal(foreign.text, src);
});

test("injectExtendModel preserves native models, order and default", () => {
  const catalog = {
    models: {
      "gemini-x": { displayName: "Gemini X", model: "gemini-x", quotaInfo: { remainingFraction: 0.5 } },
      "claude-y": { displayName: "Claude Y", model: "claude-y" },
    },
    defaultAgentModelId: "gemini-x",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x", "claude-y"] }] }],
  };
  const out = injectExtendModel(catalog);
  assert.deepEqual(Object.keys(out.models), ["gemini-x", "claude-y", "muse-desktop"]);
  assert.equal(out.models["gemini-x"].quotaInfo.remainingFraction, 0.5);
  assert.equal(out.defaultAgentModelId, "gemini-x");
  assert.deepEqual(out.agentModelSorts[0].groups[0].modelIds,
    ["gemini-x", "claude-y", "muse-desktop"]);
  assert.equal(out.models["muse-desktop"].displayName, "Muse Desktop");
  // Input untouched, idempotent.
  assert.deepEqual(Object.keys(catalog.models), ["gemini-x", "claude-y"]);
  assert.deepEqual(injectExtendModel(out), out);
});

test("routing decision + Gemini/OpenAI translation", () => {
  assert.equal(isOurGeneration({ model: "muse-desktop" }), true);
  assert.equal(isOurGeneration({ model: "gemini-x" }), false);
  const openai = geminiToOpenAi({
    model: "muse-desktop",
    request: {
      systemInstruction: { parts: [{ text: "be brief" }] },
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{ functionDeclarations: [{ name: "read", parameters: { type: "object" } }] }],
    },
  });
  assert.equal(openai.model, "muse-desktop");
  assert.deepEqual(openai.messages.map((m) => m.role), ["system", "user"]);
  assert.equal(openai.tools[0].function.name, "read");
  const gemini = openAiToGemini({
    choices: [{ message: { content: "hello" } }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
  assert.equal(gemini.response.candidates[0].content.parts[0].text, "hello");
});

async function withExtendServer(fetchImpl, fn) {
  const server = createExtendServer({ token: "tok", proxyPort: 8787, fetchImpl });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test("extend proxy: catalog forwarded with OAuth, injected; native passthrough; ours local", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("127.0.0.1:8787")) {
      return Response.json({ choices: [{ message: { content: "from muse" } }], usage: {} });
    }
    if (String(url).endsWith(":fetchAvailableModels")) {
      return Response.json({
        models: { "gemini-x": { displayName: "Gemini X", model: "gemini-x" } },
        defaultAgentModelId: "gemini-x",
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }] }],
      });
    }
    return new Response("native-bytes", { status: 200, headers: { "content-type": "text/plain" } });
  };
  await withExtendServer(fetchImpl, async (base) => {
    const catalogRes = await fetch(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST",
      headers: { authorization: "Bearer google-oauth", "content-type": "application/json" },
      body: JSON.stringify({ project: "p" }),
    });
    const catalog = await catalogRes.json();
    assert.deepEqual(Object.keys(catalog.models), ["gemini-x", "muse-desktop"]);
    assert.equal(catalog.defaultAgentModelId, "gemini-x");
    // OAuth forwarded untouched to Google.
    assert.equal(calls[0].init.headers.authorization, "Bearer google-oauth");
    assert.match(calls[0].url, /cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels/);

    const native = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { authorization: "Bearer google-oauth", "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-x", request: { contents: [] } }),
    });
    assert.equal(await native.text(), "native-bytes");

    const ours = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { authorization: "Bearer google-oauth", "content-type": "application/json" },
      body: JSON.stringify({
        model: "muse-desktop",
        request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      }),
    });
    const text = await ours.text();
    assert.match(text, /^data: /);
    assert.match(text, /from muse/);
    const localCall = calls.find((c) => c.url.includes("127.0.0.1:8787"));
    assert.equal(localCall.init.headers.authorization, "Bearer tok");
    assert.equal(JSON.parse(localCall.init.body).model, "muse-desktop");
  });
});

function fakeRunner() {
  return (file, args) => {
    if (file === "muse-cli") return { status: 0, stdout: "ok", stderr: "" };
    if (file === "opencode") return { status: 0, stdout: "opencode-muse-plugin/muse-desktop\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
}

function tempHomeWithSettings() {
  const home = mkdtempSync(join(tmpdir(), "extend-test-"));
  const settingsDir = join(home, ".config", "Antigravity IDE", "User");
  mkdirSync(settingsDir, { recursive: true });
  const settingsPath = join(settingsDir, "settings.json");
  writeFileSync(settingsPath, `{\n  "editor.fontSize": 14\n}\n`);
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  return { home, settingsPath };
}

test("default install writes nothing Antigravity-related (extend is opt-in only)", () => {
  const { home, settingsPath } = tempHomeWithSettings();
  const before = readFileSync(settingsPath, "utf8");
  const summary = install({
    home, env: {}, platform: "linux", runner: fakeRunner(), log: () => {},
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
  });
  assert.equal(readFileSync(settingsPath, "utf8"), before);
  assert.equal(summary.editors.antigravity, "snippet-only");
});

test("extend install backs up settings, sets URL, warns; restore removes only ours", () => {
  const { home, settingsPath } = tempHomeWithSettings();
  const lines = [];
  const summary = install({
    home, env: {}, platform: "linux", runner: fakeRunner(),
    log: (l) => lines.push(l), extendAntigravity: true,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
  });
  assert.equal(summary.editors.antigravity, "extend-opt-in");
  assert.ok(summary.antigravityExtend.backupPath);
  assert.ok(existsSync(summary.antigravityExtend.backupPath));
  assert.equal(readFileSync(summary.antigravityExtend.backupPath, "utf8"),
    `{\n  "editor.fontSize": 14\n}\n`);
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings["jetski.cloudCodeUrl"], URL);
  assert.equal(settings["editor.fontSize"], 14);
  assert.ok(lines.some((l) => /UNOFFICIAL/.test(l) && /suspended/.test(lines.join("\n"))));
  assert.ok(lines.some((l) => l.includes("serve-extend")));

  const restored = restoreAntigravity({ home, env: {}, platform: "linux", log: () => {} });
  assert.equal(restored.extend.changed, true);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { "editor.fontSize": 14 });
  // Second restore is a safe no-op.
  const again = restoreAntigravity({ home, env: {}, platform: "linux", log: () => {} });
  assert.equal(again.extend.changed, false);
});

test("extend + with-antigravity together is refused; dry-run writes nothing", () => {
  const { home, settingsPath } = tempHomeWithSettings();
  assert.throws(() => install({
    home, env: {}, platform: "linux", runner: fakeRunner(), log: () => {},
    extendAntigravity: true, withAntigravity: true,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
  }), /mutually exclusive/);
  const before = readFileSync(settingsPath, "utf8");
  const summary = install({
    dryRun: true, home, env: {}, platform: "linux", runner: fakeRunner(),
    log: () => {}, extendAntigravity: true,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
  });
  assert.equal(summary.editors.antigravity, "extend-dry-run");
  assert.equal(readFileSync(settingsPath, "utf8"), before);
});
