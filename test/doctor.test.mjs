import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor, formatDoctorReport, antigravityMode } from "../src/doctor.js";
import { isOurGeneration, requestedModelLabel } from "../src/antigravity-translation.js";
import {
  allocatePlaceholders, readPlaceholderStates, writePlaceholderState,
} from "../src/antigravity-extend-routing.js";
import { injectExtendModel } from "../src/antigravity-catalog.js";
import { findUnsupportedAttachments } from "../src/core.js";
import { createLanguageModel } from "../src/language-model.js";
import { convertMessages } from "../src/proxy.js";
import { hubEnvCommands, readHubEnv } from "../src/antigravity-install.js";

function home() {
  return mkdtempSync(join(tmpdir(), "doctor-test-"));
}

test("doctor: healthy setup passes, no credential output", () => {
  const runner = (file, args) => {
    if (file === "muse-cli" && args[0] === "--version") {
      return { status: 0, stdout: "muse-cli 1.2.3", stderr: "" };
    }
    if (file === "muse-cli" && args[0] === "status") {
      return { status: 0, stdout: "logged in as SECRETACCOUNT", stderr: "" };
    }
    if (file === "opencode") return { status: 0, stdout: "2.6.7", stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
  const report = runDoctor({ runner, env: {}, home: home(), platform: "linux" });
  assert.equal(report.ok, true);
  const text = formatDoctorReport(report);
  assert.match(text, /muse-cli 1\.2\.3/);
  assert.match(text, /mode=untouched/);
  assert.doesNotMatch(text, /SECRETACCOUNT/);
  assert.ok(report.checks.every((c) => Number.isInteger(c.durationMs)));
});

test("doctor: missing muse-cli and logged-out give exact fix commands", () => {
  const missing = runDoctor({
    runner: () => ({ status: 1, stdout: "", stderr: "",
      error: Object.assign(new Error("nope"), { code: "ENOENT" }) }),
    env: {}, home: home(), platform: "win32",
  });
  assert.equal(missing.ok, false);
  assert.match(formatDoctorReport(missing), /install\.ps1/);

  const loggedOut = runDoctor({
    runner: (file, args) => file === "muse-cli" && args[0] === "status"
      ? { status: 1, stdout: "", stderr: "expired" }
      : { status: 0, stdout: "1.0.0", stderr: "" },
    env: {}, home: home(), platform: "linux",
  });
  assert.equal(loggedOut.ok, false);
  assert.match(formatDoctorReport(loggedOut), /fix: muse-cli auth export/);
});

test("doctor: antigravity mode extend/gateway detected read-only", () => {
  const h = home();
  const dir = join(h, ".config", "Antigravity IDE", "User");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"),
    JSON.stringify({ "jetski.cloudCodeUrl": "http://127.0.0.1:8788" }));
  assert.equal(antigravityMode({ platform: "linux", env: {}, home: h }).mode,
    "extend");

  const h2 = home();
  mkdirSync(join(h2, ".gemini", "config"), { recursive: true });
  writeFileSync(join(h2, ".gemini", "config", "config.json"),
    JSON.stringify({ gateway: { url: "http://127.0.0.1:8787" } }));
  assert.equal(antigravityMode({ platform: "linux", env: {}, home: h2 }).mode,
    "gateway");
});

test("routing matches slug/models/placeholder/numeric/nested/-thinking", () => {
  const slots = ["MODEL_PLACEHOLDER_M334", "MODEL_PLACEHOLDER_M335"];
  for (const model of ["muse-desktop", "muse-desktop-medium",
    "models/muse-desktop", "models/muse-desktop-high",
    "MODEL_PLACEHOLDER_M334", "models/MODEL_PLACEHOLDER_M335",
    "muse-desktop-thinking", "muse-desktop-medium-thinking",
    "MODEL_PLACEHOLDER_M334-thinking"]) {
    assert.equal(isOurGeneration({ model }, "muse-desktop", slots), true, model);
  }
  assert.equal(isOurGeneration({ model: 334 }, "muse-desktop", slots), true);
  assert.equal(isOurGeneration({ model: 335 }, "muse-desktop", slots), true);
  assert.equal(isOurGeneration({ model: 336 }, "muse-desktop", slots), false);
  assert.equal(isOurGeneration(
    { request: { model: "models/muse-desktop-medium" } }), true);
  assert.equal(isOurGeneration({ model: "gemini-x-medium" }), false);
  assert.equal(isOurGeneration({ model: "models/gemini-x" }), false);
  assert.equal(requestedModelLabel({ model: "gemini-x-medium" }),
    "gemini-x-medium");
  assert.equal(requestedModelLabel({ model: 334 }), "enum:334");
});

test("allocation avoids deprecatedModelIds enums; all slots persisted", () => {
  const catalog = {
    models: { "gemini-x": { displayName: "G", model: "MODEL_PLACEHOLDER_M16" } },
    deprecatedModelIds: ["MODEL_PLACEHOLDER_M334",
      { model: "MODEL_PLACEHOLDER_M335" }],
  };
  assert.deepEqual(allocatePlaceholders(catalog, 4), [
    "MODEL_PLACEHOLDER_M336", "MODEL_PLACEHOLDER_M337",
    "MODEL_PLACEHOLDER_M338", "MODEL_PLACEHOLDER_M339"]);
  const path = join(home(), "state.json");
  assert.equal(writePlaceholderState(path, allocatePlaceholders(catalog, 4)), true);
  assert.deepEqual(readPlaceholderStates(path), allocatePlaceholders(catalog, 4));
});

test("string thinkingLevel template still emits int32 values", () => {
  // Regression (owner, 2026-12-27): Antigravity rejected the whole
  // catalog with `invalid value for int32 field thinkingLevel:
  // "MEDIUM"`. Our entries must never carry a string thinkingLevel,
  // whatever shape the cloned template used; natives stay untouched.
  const catalog = {
    models: {
      "gemini-x-medium": { displayName: "G", model: "MODEL_PLACEHOLDER_M16",
        thinkingLevel: "MEDIUM",
        nested: { thinkingLevel: "HIGH" } },
    },
    defaultAgentModelId: "gemini-x-medium",
    agentModelSorts: [{ groups: [{ modelIds: ["gemini-x-medium"] }] }],
    groupedModels: {
      "gemini-x": { displayName: "Gemini X",
        supportedThinkingLevels: ["LOW", "MEDIUM", "HIGH"],
        thinkingDisplayName: "Thinking", thinkingSuffix: "-thinking" },
    },
  };
  const out = injectExtendModel(catalog);
  assert.equal(out.models["muse-desktop"].thinkingLevel, 2);
  assert.equal(out.models["muse-desktop-low"].thinkingLevel, 1);
  assert.equal(out.models["muse-desktop-medium"].thinkingLevel, 2);
  assert.equal(out.models["muse-desktop-high"].thinkingLevel, 3);
  for (const id of ["muse-desktop", "muse-desktop-low",
    "muse-desktop-medium", "muse-desktop-high"]) {
    assert.equal(typeof out.models[id].thinkingLevel, "number", id);
    assert.equal(out.models[id].nested.thinkingLevel, 3, id);
  }
  // supportedThinkingLevels keeps its native string labels, and the
  // native entry/group/default are byte-identical.
  assert.deepEqual(out.groupedModels["muse-desktop"]
    .supportedThinkingLevels, ["LOW", "MEDIUM", "HIGH"]);
  assert.deepEqual(out.models["gemini-x-medium"],
    catalog.models["gemini-x-medium"]);
  assert.deepEqual(out.groupedModels["gemini-x"],
    catalog.groupedModels["gemini-x"]);
  assert.equal(out.defaultAgentModelId, "gemini-x-medium");
  assert.deepEqual(injectExtendModel(out), out);
});

test("attachments rejected before sending, never silently omitted", async () => {
  const prompt = [{ role: "user", content: [
    { type: "text", text: "look" },
    { type: "image", mediaType: "image/png" },
  ] }];
  assert.deepEqual(findUnsupportedAttachments(prompt), ["image/png"]);
  const model = createLanguageModel("muse-desktop", {});
  await assert.rejects(
    () => model.doGenerate({ prompt, tools: [] }),
    /Attachments are not supported/);
  assert.throws(() => convertMessages([{ role: "user", content: [
    { type: "image_url", image_url: { url: "data:image/png;base64,x" } },
  ] }]), /Attachments are not supported/);
});

test("hub env commands per platform; read parses only the value", () => {
  assert.deepEqual(hubEnvCommands("win32", "set", "http://127.0.0.1:8788"),
    ["reg", ["add", "HKCU\\Environment", "/v", "CLOUD_CODE_URL",
      "/t", "REG_SZ", "/d", "http://127.0.0.1:8788", "/f"]]);
  assert.deepEqual(hubEnvCommands("darwin", "unset"),
    ["launchctl", ["unsetenv", "CLOUD_CODE_URL"]]);
  const value = readHubEnv({
    platform: "win32",
    runner: () => ({ status: 0,
      stdout: "    CLOUD_CODE_URL    REG_SZ    http://127.0.0.1:8788\r\n" }),
  });
  assert.equal(value, "http://127.0.0.1:8788");
});

test("doctor --subagents-shape: redacted keys/types only, no values", async () => {
  const { shapeOf, runSubagentsShape } = await import("../src/doctor.js");
  assert.equal(shapeOf({ a: [1, 2], b: "secret-name" }),
    "object{a:array(2)[number], b:string(11)}");
  const runner = (file, args) => {
    assert.deepEqual(args.slice(0, 1), ["raw"]);
    return { status: 0, stderr: "", stdout: JSON.stringify(
      args[1] === "subagents.list"
        ? { agents: [{ id: "SECRETID", label: "Backend Worker" }] }
        : { running: 2 }) };
  };
  const { ok, text } = runSubagentsShape({ runner, env: {} });
  assert.equal(ok, true);
  assert.match(text, /subagents\.list: ok object\{agents:array\(1\)/);
  assert.match(text, /subagents\.status: ok object\{running:number\}/);
  assert.doesNotMatch(text, /SECRETID|Backend Worker/);
});
