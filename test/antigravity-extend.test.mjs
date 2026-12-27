import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createExtendServer, geminiToOpenAi, injectExtendModel, isOurGeneration,
  mergeExtendSetting, openAiToGemini, removeExtendSetting,
} from "../src/antigravity-extend.js";
import {
  allocatePlaceholder, formatExtendLog, readPlaceholderState,
  writePlaceholderState,
} from "../src/antigravity-extend-routing.js";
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
      "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16", quotaInfo: { remainingFraction: 0.5 } },
      "claude-y": { displayName: "Claude Y", model: "MODEL_PLACEHOLDER_M334" },
    },
    defaultAgentModelId: "gemini-x",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x", "claude-y"] }] }],
  };
  const out = injectExtendModel(catalog);
  assert.deepEqual(Object.keys(out.models), ["gemini-x", "claude-y", "muse-desktop", "muse-desktop-low", "muse-desktop-medium", "muse-desktop-high"]);
  assert.equal(out.models["gemini-x"].quotaInfo.remainingFraction, 0.5);
  assert.equal(out.defaultAgentModelId, "gemini-x");
  assert.deepEqual(out.agentModelSorts[0].groups[0].modelIds,
    ["gemini-x", "claude-y", "muse-desktop-medium"]);
  assert.equal(out.models["muse-desktop"].displayName, "Muse Desktop");
  // M334 is taken by a native model, so allocation skips to M335.
  assert.equal(out.models["muse-desktop"].model, "MODEL_PLACEHOLDER_M335");
  // Input untouched, idempotent.
  assert.deepEqual(Object.keys(catalog.models), ["gemini-x", "claude-y"]);
  assert.deepEqual(injectExtendModel(out), out);
});

test("routing decision + Gemini/OpenAI translation", () => {
  assert.equal(isOurGeneration({ model: "muse-desktop" }), true);
  assert.equal(isOurGeneration({ model: "gemini-x" }), false);
  assert.equal(isOurGeneration(
    { model: "MODEL_PLACEHOLDER_M335" }, "muse-desktop", "MODEL_PLACEHOLDER_M335"), true);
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

async function withExtendServer(fetchImpl, fn, options = {}) {
  const server = createExtendServer({
    token: "tok", proxyPort: 8787, fetchImpl, statePath: null, ...options,
  });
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
        models: { "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16" } },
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
    assert.deepEqual(Object.keys(catalog.models), ["gemini-x", "muse-desktop", "muse-desktop-low", "muse-desktop-medium", "muse-desktop-high"]);
    assert.equal(catalog.models["muse-desktop"].model, "MODEL_PLACEHOLDER_M334");
    assert.equal(catalog.defaultAgentModelId, "gemini-x");
    // OAuth forwarded untouched to Google.
    assert.equal(calls[0].init.headers.authorization, "Bearer google-oauth");
    // Catalog is daily-first when no route has been learned yet.
    assert.match(calls[0].url, /daily-cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels/);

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
        model: "MODEL_PLACEHOLDER_M334",
        request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      }),
    });
    const text = await ours.text();
    assert.match(text, /^data: /);
    assert.match(text, /from muse/);
    // 0.9.2: opening frame carries NO finishReason; only final STOP.
    const frames = text.split("\r\n\r\n").filter((f) => f.startsWith("data: "))
      .map((f) => JSON.parse(f.slice(6)));
    assert.equal(frames[0].response.candidates[0].finishReason, undefined);
    assert.equal(frames.at(-1).response.candidates[0].finishReason, "STOP");
    const localCall = calls.find((c) => c.url.includes("127.0.0.1:8787"));
    assert.equal(localCall.init.headers.authorization, "Bearer tok");
    assert.equal(JSON.parse(localCall.init.body).model, "muse-desktop");
  });
});

function fakeEnvRunner(state = { value: null }) {
  return (file, args) => {
    const joined = args.join(" ");
    if (/show-environment|getenv|query/.test(joined)) {
      return { status: 0, stdout: state.value ? `CLOUD_CODE_URL=${state.value}\n` : "", stderr: "" };
    }
    if (/set-environment|setenv|add/.test(joined)) {
      const m = /CLOUD_CODE_URL=(\S+)/.exec(joined) ?? /(http:\/\/\S+)$/.exec(joined);
      state.value = m ? m[1] : state.value;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (/unset-environment|unsetenv|delete/.test(joined)) {
      state.value = null;
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
}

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
  const envState = { value: "http://previous.example" };
  const envRunner = fakeEnvRunner(envState);
  const summary = install({
    home, env: {}, platform: "linux", runner: fakeRunner(), envRunner,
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
  // Hub env set to ours, previous value backed up in state.
  assert.equal(envState.value, URL);
  assert.equal(summary.antigravityExtend.cloudCodeUrlPrevious,
    "http://previous.example");

  const restored = restoreAntigravity({
    home, env: {}, platform: "linux", log: () => {}, envRunner });
  // Previous hub env restored (only-if-ours removal).
  assert.equal(envState.value, "http://previous.example");
  assert.equal(restored.extend.changed, true);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { "editor.fontSize": 14 });
  // Second restore is a safe no-op.
  const again = restoreAntigravity({
    home, env: {}, platform: "linux", log: () => {}, envRunner });
  assert.equal(again.extend.changed, false);
  assert.equal(envState.value, "http://previous.example");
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
    envRunner: fakeEnvRunner(),
    log: () => {}, extendAntigravity: true,
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
  });
  assert.equal(summary.editors.antigravity, "extend-dry-run");
  assert.equal(readFileSync(settingsPath, "utf8"), before);
});


test("safe log format never carries query, token, body, or project data", () => {
  const line = formatExtendLog({
    method: "POST",
    path: "/v1internal:fetchAvailableModels?access_token=QUERYSECRET",
    status: 200, upstream: "daily", nativeModels: 18, injected: true,
  });
  assert.doesNotMatch(line, /QUERYSECRET|access_token|Bearer|project/);
  assert.match(line, /path=\/redacted/);
  assert.match(line, /nativeModels=18 injected=yes/);
});

test("placeholder allocation: stable preference, collision skip, fail closed", () => {
  const catalog = { models: {
    a: { model: "MODEL_PLACEHOLDER_M16" },
    b: { model: "MODEL_PLACEHOLDER_M334" },
  } };
  assert.equal(allocatePlaceholder(catalog, "MODEL_PLACEHOLDER_M340"),
    "MODEL_PLACEHOLDER_M340");
  assert.equal(allocatePlaceholder(catalog, "MODEL_PLACEHOLDER_M334"),
    "MODEL_PLACEHOLDER_M335");
  // No placeholder identities exposed: cannot establish a safe slot.
  assert.equal(allocatePlaceholder({ models: { a: { model: "gemini-x" } } }), null);
  const full = { models: Object.fromEntries(
    Array.from({ length: 32 }, (_, i) => [`m${i}`, { model: `MODEL_PLACEHOLDER_M${334 + i}` }])) };
  assert.equal(allocatePlaceholder(full), null);
  // Empty native catalog: inject is a no-op, ours never appears alone.
  const empty = { models: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] };
  assert.deepEqual(injectExtendModel(empty), empty);
});

test("placeholder state persists atomically with backup and no account data", () => {
  const dir = mkdtempSync(join(tmpdir(), "extend-state-"));
  const path = join(dir, "antigravity-extend-state.json");
  assert.equal(writePlaceholderState(path, "MODEL_PLACEHOLDER_M334"), true);
  assert.equal(readPlaceholderState(path), "MODEL_PLACEHOLDER_M334");
  assert.equal(writePlaceholderState(path, "MODEL_PLACEHOLDER_M335"), true);
  assert.equal(readPlaceholderState(path), "MODEL_PLACEHOLDER_M335");
  const backups = readdirSync(dir).filter((f) => f.includes(".bak-"));
  assert.equal(backups.length, 1);
  assert.match(readFileSync(join(dir, backups[0]), "utf8"), /MODEL_PLACEHOLDER_M334/);
  assert.doesNotMatch(readFileSync(path, "utf8"), /authorization|token|project/i);
});

test("catalog failover: daily empty -> production native; logs redacted; placeholder persisted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "extend-catalog-"));
  const statePath = join(dir, "state.json");
  const logs = [];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("daily-cloudcode")) {
      return Response.json({ models: {}, agentModelSorts: [] });
    }
    return Response.json({
      models: { "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16" } },
      defaultAgentModelId: "gemini-x",
      agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }] }],
    });
  };
  await withExtendServer(fetchImpl, async (base) => {
    const res = await fetch(`${base}/v1internal:fetchAvailableModels?access_token=QUERYSECRET`, {
      method: "POST",
      headers: { authorization: "Bearer OAUTHSECRET", "content-type": "application/json" },
      body: JSON.stringify({ project: "PROJECTSECRET" }),
    });
    const catalog = await res.json();
    assert.deepEqual(Object.keys(catalog.models), ["gemini-x", "muse-desktop", "muse-desktop-low", "muse-desktop-medium", "muse-desktop-high"]);
    assert.equal(catalog.defaultAgentModelId, "gemini-x");
  }, { statePath, logger: (line) => logs.push(line) });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /daily-cloudcode/);
  assert.match(calls[1], /^https:\/\/cloudcode-pa/);
  assert.equal(readPlaceholderState(statePath), "MODEL_PLACEHOLDER_M334");
  const joined = logs.join("\n");
  assert.doesNotMatch(joined, /OAUTHSECRET|QUERYSECRET|PROJECTSECRET|Bearer/);
  assert.match(joined, /upstream=daily upstreamUrl=https:\/\/daily-cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels nativeModels=0 injected=no sorts=0 .*error=EmptyNativeCatalog/);
  assert.match(joined, /upstream=production upstreamUrl=https:\/\/cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels nativeModels=1 injected=yes/);
});

test("catalog error/empty on both upstreams: no injection, upstream passed through", async () => {
  const logs = [];
  const fetchImpl = async (url) => String(url).includes("daily-cloudcode")
    ? Response.json({ error: "daily down" }, { status: 500 })
    : Response.json({ models: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] });
  await withExtendServer(fetchImpl, async (base) => {
    const res = await fetch(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST", headers: { authorization: "Bearer x" }, body: "{}",
    });
    const catalog = await res.json();
    assert.deepEqual(catalog.models, {});
    assert.doesNotMatch(JSON.stringify(catalog), /muse-desktop/);
  }, { logger: (line) => logs.push(line) });
  assert.match(logs.join("\n"), /injected=no/);
  assert.doesNotMatch(logs.join("\n"), /injected=yes/);
});

test("loadCodeAssist: production first, explicit daily endpoint learned for catalog", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith(":loadCodeAssist")) {
      return Response.json({
        currentTier: { id: "standard-tier" },
        apiEndpoint: "https://daily-cloudcode-pa.googleapis.com",
      });
    }
    return Response.json({
      models: { "gemini-x": { model: "MODEL_PLACEHOLDER_M16" } },
      agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }] }],
    });
  };
  await withExtendServer(fetchImpl, async (base) => {
    const load = await fetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST", headers: { authorization: "Bearer same-account" }, body: "{}",
    });
    assert.equal(load.status, 200);
    await load.text();
    const catalog = await fetch(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST", headers: { authorization: "Bearer same-account" }, body: "{}",
    });
    assert.equal(catalog.status, 200);
    await catalog.text();
  });
  assert.match(calls[0], /^https:\/\/cloudcode-pa\.googleapis\.com\/v1internal:loadCodeAssist/);
  assert.match(calls[1], /daily-cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels/);
});

test("loadCodeAssist failover on production 5xx; native generation never retried", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith(":loadCodeAssist")) {
      return String(url).includes("daily-cloudcode")
        ? Response.json({ currentTier: { id: "free-tier" } })
        : Response.json({ error: "down" }, { status: 503 });
    }
    throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
  };
  await withExtendServer(fetchImpl, async (base) => {
    const load = await fetch(`${base}/v1internal:loadCodeAssist`, {
      method: "POST", headers: { authorization: "Bearer acct" }, body: "{}",
    });
    assert.equal(load.status, 200);
    await load.text();
    const gen = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { authorization: "Bearer acct", "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-x", request: { contents: [] } }),
    });
    assert.equal(gen.status, 502);
    await gen.text();
  });
  const generationCalls = calls.filter((u) => u.includes(":streamGenerateContent"));
  assert.equal(generationCalls.length, 1);
  assert.match(generationCalls[0], /daily-cloudcode/);
});

test("injectExtendModel clones shape, explicit fields, natives byte-identical", () => {
  const catalog = {
    models: {
      "gemini-x": {
        displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16",
        supportsImages: true, supportsThinking: true, thinkingBudget: 1024,
        thinkingLevel: 2, apiProvider: "API_PROVIDER_OTHER",
        nested: { checkpoint: "gemini-x", slot: "MODEL_PLACEHOLDER_M16" },
        modelExperiments: { checkpoint: "gemini-x" },
        recommended: false, maxTokens: 1048576, maxOutputTokens: 65536,
        supportedMimeTypes: { "text/plain": {}, "image/png": {} },
        quotaInfo: { remainingFraction: 0.5 }, disabled: false,
        description: "native", isInternal: false, supportsVideo: true,
      },
      "gemini-x-high": {
        displayName: "Gemini X High", model: "MODEL_PLACEHOLDER_M17",
        quotaInfo: { remainingFraction: 0.4 },
      },
      "claude-y": { displayName: "Claude Y", model: "MODEL_PLACEHOLDER_M334" },
    },
    defaultAgentModelId: "gemini-x",
    agentModelSorts: [
      { displayName: "Recommended", groups: [
        { modelIds: ["gemini-x"] }, { modelIds: ["claude-y", "gemini-x-high"] }] },
      { displayName: "All", modelIds: ["claude-y"] },
    ],
    groupedModels: {
      "gemini-x": { variants: [
        { modelId: "gemini-x", thinkingLevel: "LOW" },
        { modelId: "gemini-x-high", thinkingLevel: "HIGH" }] },
    },
    tieredModelIds: { flash: ["gemini-x"], pro: ["claude-y"], flashLite: [] },
    webSearchModelIds: ["gemini-x"],
    commandModelIds: ["gemini-x", "claude-y"],
  };
  const out = injectExtendModel(catalog);
  const entry = out.models["muse-desktop"];
  // Cloned from the default native entry: same field shape, retargeted.
  assert.equal(entry.displayName, "Muse Desktop");
  assert.equal(entry.model, "MODEL_PLACEHOLDER_M335");
  assert.equal(out.models["muse-desktop-low"].model, "MODEL_PLACEHOLDER_M336");
  assert.equal(out.models["muse-desktop-high"].model, "MODEL_PLACEHOLDER_M337");
  assert.equal(out.models["muse-desktop-medium"].model, "MODEL_PLACEHOLDER_M338");
  assert.equal(out.models["muse-desktop-medium"].displayName, "Muse Desktop Medium");
  assert.equal(out.models["muse-desktop-low"].displayName, "Muse Desktop Low");
  assert.equal(out.models["muse-desktop-high"].displayName, "Muse Desktop High");
  // thinkingLevel stays numeric 1/2/3 (int32 in the real schema).
  assert.equal(entry.thinkingLevel, 2);
  assert.equal(out.models["muse-desktop-low"].thinkingLevel, 1);
  assert.equal(out.models["muse-desktop-medium"].thinkingLevel, 2);
  assert.equal(out.models["muse-desktop-high"].thinkingLevel, 3);
  // Explicit add-model recipe fields.
  assert.equal(entry.apiProvider, "API_PROVIDER_GOOGLE_GEMINI");
  assert.equal(entry.modelProvider, "MODEL_PROVIDER_GOOGLE");
  assert.equal(entry.tokenizerType, "LLAMA_WITH_SPECIAL");
  // supported_mime_types is a proto map: the template object is kept
  // as-is; an array makes the hub reject the whole catalog.
  assert.deepEqual(entry.supportedMimeTypes,
    { "text/plain": {}, "image/png": {} });
  // Nested native-pointing fields stripped; experiments point at self.
  assert.deepEqual(entry.nested, {});
  assert.deepEqual(entry.modelExperiments, { checkpoint: "muse-desktop" });
  assert.equal(entry.maxTokens, 1048576);
  assert.equal(entry.maxOutputTokens, 65536);
  assert.equal(entry.supportsVideo, true);
  assert.equal(entry.recommended, true);
  assert.equal(entry.disabled, false);
  assert.equal(entry.isInternal, false);
  // Capability/quota fields that must not be cloned as-is.
  assert.equal(entry.supportsImages, false);
  // Thinking capability/fields stay cloned for the effort-variant picker.
  assert.equal(entry.supportsThinking, true);
  assert.equal(entry.thinkingBudget, 1024);
  assert.equal("quotaInfo" in entry, false);
  // Native entries/order/default untouched.
  assert.deepEqual(Object.keys(out.models),
    ["gemini-x", "gemini-x-high", "claude-y", "muse-desktop", "muse-desktop-low", "muse-desktop-medium", "muse-desktop-high"]);
  assert.equal(out.models["gemini-x"].quotaInfo.remainingFraction, 0.5);
  assert.equal(out.defaultAgentModelId, "gemini-x");
  // Every sort group/list gains our id, natives keep their order.
  assert.deepEqual(out.agentModelSorts[0].groups[0].modelIds,
    ["gemini-x", "muse-desktop-medium"]);
  assert.deepEqual(out.agentModelSorts[0].groups[1].modelIds,
    ["claude-y", "gemini-x-high", "muse-desktop-medium"]);
  assert.deepEqual(out.agentModelSorts[1].modelIds,
    ["claude-y", "muse-desktop-medium"]);
  // Native group and role lists byte-identical; only our own group added.
  assert.deepEqual(out.groupedModels["gemini-x"], catalog.groupedModels["gemini-x"]);
  assert.deepEqual(out.commandModelIds, catalog.commandModelIds);
  assert.deepEqual(out.groupedModels["muse-desktop"].variants, [
    { modelId: "muse-desktop-low", thinkingLevel: 1 },
    { modelId: "muse-desktop-medium", thinkingLevel: 2 },
    { modelId: "muse-desktop-high", thinkingLevel: 3 }]);
  // tieredModelIds byte-identical (routing, not picker).
  assert.deepEqual(out.tieredModelIds, catalog.tieredModelIds);
  assert.deepEqual(out.webSearchModelIds, ["gemini-x"]);
  // Input untouched and injection idempotent (no duplicates anywhere).
  assert.equal("muse-desktop" in catalog.models, false);
  assert.deepEqual(injectExtendModel(out), out);
});

test("catalog structure log fields are counts only", async () => {
  const { catalogStructure } = await import("../src/antigravity-catalog.js");
  const catalog = {
    models: { "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16" } },
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }, { modelIds: [] }] }],
    groupedModels: { "gemini-x": { variants: [{ modelId: "gemini-x" }] } },
    tieredModelIds: { flash: ["gemini-x"], pro: [], flashLite: [] },
    webSearchModelIds: ["gemini-x"],
  };
  assert.deepEqual(catalogStructure(catalog), {
    sorts: 1, sortGroups: 2, groupedModels: 1,
    tieredModelIds: 3, webSearchModelIds: 1,
  });
  assert.deepEqual(catalogStructure({ models: {} }), {
    sorts: 0, sortGroups: 0, groupedModels: 0,
    tieredModelIds: 0, webSearchModelIds: 0,
  });
  const line = formatExtendLog({
    method: "POST", path: "/v1internal:fetchAvailableModels", status: 200,
    upstream: "daily", nativeModels: 18, injected: true,
    catalog: catalogStructure(catalog),
  });
  assert.match(line,
    /nativeModels=18 injected=yes sorts=1 sortGroups=2 groupedModels=1 tieredModelIds=3 webSearchModelIds=1/);
  assert.doesNotMatch(line, /gemini-x|Gemini/);
});

test("extend proxy catalog log carries structure counts, still redacted", async () => {
  const logs = [];
  const fetchImpl = async () => Response.json({
    models: { "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16" } },
    defaultAgentModelId: "gemini-x",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }] }],
    groupedModels: { "gemini-x": { variants: ["gemini-x"] } },
    tieredModelIds: { flash: ["gemini-x"] },
  });
  await withExtendServer(fetchImpl, async (base) => {
    const res = await fetch(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST",
      headers: { authorization: "Bearer OAUTHSECRET" },
      body: JSON.stringify({ project: "PROJECTSECRET" }),
    });
    const catalog = await res.json();
    assert.ok(catalog.models["muse-desktop"]);
    assert.deepEqual(catalog.groupedModels["muse-desktop"].variants,
      ["muse-desktop-low", "muse-desktop-medium", "muse-desktop-high"]);
    assert.deepEqual(catalog.tieredModelIds.flash, ["gemini-x"]);
  }, { logger: (line) => logs.push(line) });
  const joined = logs.join("\n");
  assert.match(joined, /injected=yes sorts=1 sortGroups=1 groupedModels=1 tieredModelIds=1 webSearchModelIds=0/);
  assert.match(joined, /placeholder=MODEL_PLACEHOLDER_M\d+ inSorts=yes inGrouped=yes inTiered=no inOtherLists=no thinkingLevelType=- sortIdPattern=base/);
  assert.match(joined, /upstreamUrl=https:\/\/daily-cloudcode-pa\.googleapis\.com\/v1internal:fetchAvailableModels/);
  assert.match(joined, /groupSizes=[0-9,]+ groupedFields=[A-Za-z0-9_:,]+ entryFields=[A-Za-z,]+/);
  assert.doesNotMatch(joined, /OAUTHSECRET|PROJECTSECRET|gemini-x/);
});

test("groupedModels referencing placeholders under unknown fields retarget to us", async () => {
  const { catalogDiagnostics } = await import("../src/antigravity-catalog.js");
  const catalog = {
    models: {
      "gemini-x": { displayName: "Gemini X", model: "MODEL_PLACEHOLDER_M16" },
      "gemini-x-high": { displayName: "Gemini X High", model: "MODEL_PLACEHOLDER_M17" },
      "claude-y": { displayName: "Claude Y", model: "MODEL_PLACEHOLDER_M18" },
    },
    defaultAgentModelId: "gemini-x",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x"] }] }],
    // Real v0.8.4 shape clue: no id references under variants/modelIds;
    // variants reference placeholder enum values under other field names.
    groupedModels: {
      "family-a": {
        label: "Family A",
        members: [
          { model: "MODEL_PLACEHOLDER_M16", thinkingLevel: "LOW" },
          { model: "MODEL_PLACEHOLDER_M17", thinkingLevel: "HIGH" }],
        nested: { choices: ["MODEL_PLACEHOLDER_M18"] },
      },
      "family-b": { tiers: [{ ref: "claude-y", effort: "MEDIUM" }] },
    },
    tieredModelIds: { flash: ["gemini-x"] },
  };
  const out = injectExtendModel(catalog);
  const slot = out.models["muse-desktop"].model;
  // Native groups byte-identical.
  assert.deepEqual(out.groupedModels["family-a"], catalog.groupedModels["family-a"]);
  assert.deepEqual(out.groupedModels["family-b"], catalog.groupedModels["family-b"]);
  assert.equal(out.defaultAgentModelId, "gemini-x");
  assert.deepEqual(Object.keys(out.models).slice(0, 3),
    ["gemini-x", "gemini-x-high", "claude-y"]);
  // Own group: placeholder refs retargeted, effort variants expanded
  // with one slot per level.
  const own = out.groupedModels["muse-desktop"];
  // thinkingLevel is int32 even in cloned group members.
  assert.deepEqual(own.members.map((m) => [m.model, m.thinkingLevel]), [
    [out.models["muse-desktop-low"].model, 1],
    [out.models["muse-desktop-medium"].model, 2],
    [out.models["muse-desktop-high"].model, 3]]);
  assert.deepEqual(own.nested.choices,
    [out.models["muse-desktop-low"].model,
     out.models["muse-desktop-medium"].model,
     out.models["muse-desktop-high"].model]);
  // Diagnostics: inGrouped now yes; field summary is names/types only.
  const diag = catalogDiagnostics(out);
  assert.equal(diag.inGrouped, true);
  assert.match(diag.groupedFields, /members:array\d+/);
  assert.match(diag.groupedFields, /choices:array\d+/);
  assert.doesNotMatch(diag.groupedFields,
    /gemini|claude|Family|MODEL_PLACEHOLDER_M1[678]/);
  const line = formatExtendLog({
    method: "POST", path: "/v1internal:fetchAvailableModels", status: 200,
    upstream: "daily", nativeModels: 3, injected: true, diagnostics: diag,
  });
  assert.match(line, /inGrouped=yes/);
  assert.match(line, /groupedFields=[A-Za-z0-9_:,]+/);
  assert.doesNotMatch(line, /gemini-x|claude-y|Gemini|Family/);
  // Input untouched, injection idempotent.
  assert.equal(out === catalog, false);
  assert.equal(catalog.groupedModels["family-a"].members.length, 2);
  assert.deepEqual(injectExtendModel(out), out);
});

test("real groupedModels shape: base-id key, thinkingGroup values, no refs", async () => {
  const { catalogDiagnostics } = await import("../src/antigravity-catalog.js");
  const group = (displayName, levels) => ({
    displayName, supportedThinkingLevels: levels,
    thinkingDisplayName: "Thinking", thinkingSuffix: "-thinking",
  });
  const catalog = {
    models: {
      "gemini-x-low": { displayName: "Gemini X Low", model: "MODEL_PLACEHOLDER_M16", thinkingLevel: 1 },
      "gemini-x-medium": { displayName: "Gemini X Medium", model: "MODEL_PLACEHOLDER_M17", thinkingLevel: 2 },
      "gemini-x-high": { displayName: "Gemini X High", model: "MODEL_PLACEHOLDER_M18", thinkingLevel: 3 },
      "claude-y-medium": { displayName: "Claude Y Medium", model: "MODEL_PLACEHOLDER_M19", thinkingLevel: 2 },
    },
    defaultAgentModelId: "gemini-x-medium",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x-medium"] }] }],
    groupedModels: {
      "claude-y": group("Claude Y", ["MEDIUM"]),
      "gemini-x": group("Gemini X", ["LOW", "MEDIUM", "HIGH"]),
    },
    tieredModelIds: { flash: ["gemini-x-medium"] },
  };
  const out = injectExtendModel(catalog);
  // Per-level ids like native families, each with its own slot;
  // primary muse-desktop slot stays first/stable.
  assert.equal(out.models["muse-desktop"].displayName, "Muse Desktop");
  assert.equal(out.models["muse-desktop-low"].displayName, "Muse Desktop Low");
  assert.equal(out.models["muse-desktop-medium"].displayName, "Muse Desktop Medium");
  assert.equal(out.models["muse-desktop-high"].displayName, "Muse Desktop High");
  assert.equal(new Set(["muse-desktop", "muse-desktop-low",
    "muse-desktop-medium", "muse-desktop-high"]
    .map((id) => out.models[id].model)).size, 4);
  assert.equal(out.models["muse-desktop-low"].thinkingLevel, 1);
  assert.equal(out.models["muse-desktop-medium"].thinkingLevel, 2);
  assert.equal(out.models["muse-desktop-high"].thinkingLevel, 3);
  assert.deepEqual(out.tieredModelIds, catalog.tieredModelIds);
  assert.deepEqual(out.agentModelSorts[0].groups[0].modelIds,
    ["gemini-x-medium", "muse-desktop-medium"]);
  // Own group keyed by base id, named ours, 3-level template preferred;
  // native groups/order/default untouched.
  const { thinkingSuffix, ...ownGroup } = out.groupedModels["muse-desktop"];
  assert.equal(thinkingSuffix, undefined);
  assert.deepEqual(ownGroup, {
    displayName: "Muse Desktop",
    supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH"],
    thinkingDisplayName: "Thinking",
  });
  assert.deepEqual(out.groupedModels["gemini-x"], catalog.groupedModels["gemini-x"]);
  assert.deepEqual(out.groupedModels["claude-y"], catalog.groupedModels["claude-y"]);
  assert.deepEqual(Object.keys(out.models).slice(0, 4), Object.keys(catalog.models));
  assert.equal(out.defaultAgentModelId, "gemini-x-medium");
  // Diagnostics recognize the base-id key; generation routing too.
  const diag = catalogDiagnostics(out);
  assert.equal(diag.inGrouped, true);
  assert.equal(diag.groupSizes, "1,3,3");
  assert.equal(isOurGeneration({ model: "muse-desktop-medium" }), true);
  assert.equal(isOurGeneration(
    { model: out.models["muse-desktop-medium"].model },
    "muse-desktop", [out.models["muse-desktop-medium"].model]), true);
  // Input untouched, idempotent.
  assert.equal("muse-desktop" in catalog.groupedModels, false);
  assert.deepEqual(injectExtendModel(out), out);
});
