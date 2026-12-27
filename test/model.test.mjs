import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLanguageModel } from "../src/language-model.js";
import { createMusePluginProvider } from "../src/provider.js";
import plugin from "../src/plugin-v2.js";
import { _resetThreadCache, quoteWindowsArg, spawnSpec } from "../src/muse-cli.js";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-muse-cli.mjs");
function model(mode, extra = {}) {
  _resetThreadCache();
  const log = join(mkdtempSync(join(process.cwd(), ".tmp-opencode-muse-plugin-")), "log.jsonl");
  const m = createLanguageModel("muse-desktop", {
    command: fake,
    env: { FAKE_MUSE_MODE: mode, FAKE_MUSE_LOG: log },
    timeoutSeconds: 30,
    ...extra,
  });
  return { m, log };
}
const prompt = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
const tools = [{ type: "function", name: "read", description: "Read", inputSchema: { type: "object", properties: { filePath: { type: "string" } } } }];

beforeEach(() => _resetThreadCache());

test("doGenerate returns text and uses a dedicated side chat thread", async () => {
  const { m, log } = model("text");
  const res = await m.doGenerate({ prompt, tools: [] });
  assert.equal(res.content[0].text, "Hello from Muse (fake)");
  assert.equal(res.finishReason.unified, "stop");
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls[0][0], "session-start");
  assert.ok(calls[1].includes("--thread"));
  assert.ok(calls[1].includes("fake-thread-123"));
});

test("doGenerate translates validated tool calls", async () => {
  const { m } = model("tool");
  const res = await m.doGenerate({ prompt, tools });
  assert.equal(res.finishReason.unified, "tool-calls");
  assert.equal(res.content[0].type, "tool-call");
  assert.equal(res.content[0].toolName, "read");
  assert.deepEqual(JSON.parse(res.content[0].input), { filePath: "src/index.js" });
});

test("unknown tool degrades to text, never executes", async () => {
  const { m } = model("badtool");
  const res = await m.doGenerate({ prompt, tools });
  assert.equal(res.content[0].type, "text");
});

test("doStream emits text parts and finish", async () => {
  const { m } = model("text");
  const { stream } = await m.doStream({ prompt, tools: [] });
  const parts = [];
  for await (const p of stream) parts.push(p);
  assert.equal(parts[0].type, "stream-start");
  assert.ok(parts.some((p) => p.type === "text-delta" && p.delta.includes("Hello from Muse")));
  assert.equal(parts.at(-1).type, "finish");
});

test("auth failure gives actionable error", async () => {
  const { m } = model("authfail");
  await assert.rejects(() => m.doGenerate({ prompt, tools: [] }), /auth export/);
});

test("non-JSON output gives clear error", async () => {
  const { m } = model("badjson", { threadId: "t-1" });
  await assert.rejects(() => m.doGenerate({ prompt, tools: [] }), /muse-cli send failed/);
});

test("missing reply explains delivery and retry risk", async () => {
  const { m } = model("noreply");
  await assert.rejects(() => m.doGenerate({ prompt, tools: [] }), /did not reply/);
});

test("missing binary gives install instructions", async () => {
  _resetThreadCache();
  const m = createLanguageModel("muse-desktop", { command: "muse-cli-definitely-missing-xyz", timeoutSeconds: 10 });
  await assert.rejects(() => m.doGenerate({ prompt, tools: [] }), /was not found/);
});

test("abort stops a slow muse-cli", async () => {
  const { m } = model("slow");
  const ac = new AbortController();
  const p = m.doGenerate({ prompt, tools: [], abortSignal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(p, /aborted/);
});

test("timeout kills a slow muse-cli promptly", async () => {
  const { m } = model("slow", { timeoutSeconds: 1, threadId: "t-slow" });
  const t0 = Date.now();
  await assert.rejects(() => m.doGenerate({ prompt, tools: [] }), /did not finish|did not reply/);
  assert.ok(Date.now() - t0 < 4000, "timeout path must not wait for the 5s fake reply");
});

test("long prompts are chunked into multiple sends", async () => {
  const { m, log } = model("text", { chunkChars: 1000 });
  const long = [{ role: "user", content: "x".repeat(5000) }];
  const res = await m.doGenerate({ prompt: long, tools: [] });
  assert.equal(res.content[0].text, "Hello from Muse (fake)");
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const sends = calls.filter((c) => c[0] === "send");
  assert.ok(sends.length >= 3, `expected chunked sends, got ${sends.length}`);
  assert.ok(sends.every((c) => c[1].length < 3000));
});

test("provider factory and V2 plugin registration shape", async () => {
  const provider = createMusePluginProvider({ command: fake, env: { FAKE_MUSE_MODE: "text" } });
  assert.equal(provider.languageModel("muse-desktop").specificationVersion, "v3");

  let added = null;
  const hooks = {};
  const ctx = {
    provider: { transform: async (fn) => fn({ add: (v) => { added = v; } }) },
    aisdk: { hook: async (name, fn, opts) => { hooks[name] = { fn, opts }; } },
  };
  await plugin.setup(ctx);
  assert.equal(added.info.id, "opencode-muse-plugin");
  assert.equal(added.models[0].id, "muse-desktop");
  assert.equal(added.info.name, "Muse Desktop");
  // No real model list is discoverable today: picker shows default only.
  assert.deepEqual(added.models.map((m) => m.id), ["muse-desktop"]);
  assert.equal(added.models[0].name, "Muse Desktop");
  const input = { package: "opencode-muse-plugin-sdk", options: {} };
  hooks.sdk.fn(input);
  assert.equal(typeof input.sdk.languageModel, "function");
  assert.equal(input.sdk.languageModel("muse-desktop").provider, "opencode-muse-plugin");
  assert.equal(input.sdk.languageModel("some-manual-model").modelId, "some-manual-model");
});

test("windows arg quoting; JS entry points spawn via node (no EFTYPE)", () => {
  assert.equal(quoteWindowsArg("plain"), "plain");
  assert.equal(quoteWindowsArg('a "b" c'), '"a ""b"" c"');
  assert.equal(quoteWindowsArg("100%"), '"100%%"');
  // Regression: on Windows a .mjs command cannot be spawned directly
  // (spawn EFTYPE) — the fake muse-cli in tests is exactly that.
  for (const platform of ["win32", "linux", "darwin"]) {
    assert.deepEqual(
      spawnSpec("C:\\x\\fake-muse-cli.mjs", ["send", "hi"], platform),
      { file: process.execPath, args: ["C:\\x\\fake-muse-cli.mjs", "send", "hi"] });
    assert.deepEqual(
      spawnSpec("/x/cli.js", ["status"], platform),
      { file: process.execPath, args: ["/x/cli.js", "status"] });
  }
  // Real binaries and Windows shims keep their existing handling.
  assert.deepEqual(spawnSpec("muse-cli.exe", ["status"], "win32"),
    { file: "muse-cli.exe", args: ["status"] });
  assert.deepEqual(spawnSpec("muse-cli", ["status"], "linux"),
    { file: "muse-cli", args: ["status"] });
  const cmd = spawnSpec("muse-cli.cmd", ["send", "a b"], "win32");
  assert.match(cmd.file, /cmd\.exe$/i);
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
});
