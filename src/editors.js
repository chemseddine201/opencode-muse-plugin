// Editor auto-linking: config locations, merge logic, and ready-to-paste
// snippets for every supported editor.
//
// Evidence summary (checked 2026-12-26):
// - OpenCode: `plugins` array in ~/.config/opencode/opencode.jsonc accepts
//   npm package names and local directories (opencode.ai/docs/plugins).
//   Handled in installer.js.
// - VS Code (native Copilot Chat): documented "Custom Endpoint" BYOK
//   provider configured in chatLanguageModels.json next to settings.json
//   (code.visualstudio.com/docs/agent-customization/model-providers).
//   Auto-merged when the VS Code user dir exists.
// - Continue (VS Code/JetBrains extension): ~/.continue/config.yaml model
//   entries with provider: openai + apiBase. Auto-merged when ~/.continue
//   exists.
// - Antigravity: documented Enterprise Gateway user config
//   ~/.gemini/config/config.json with gateway.wireProtocol "openai"
//   (docs.cloud.google.com Gemini Enterprise gateway docs). Gateway mode
//   routes ALL Antigravity inference to the gateway and disables Google
//   sign-in/models, so it is EXPLICIT OPT-IN ONLY (--with-antigravity or
//   --editors ...,antigravity); a default install never writes there, even
//   when Antigravity is detected, and instead cleans up gateway damage
//   left by older versions that auto-linked it (see
//   removeAntigravityOurs). Adding our models must never affect the
//   user's other models or their defaultModelId.
// - Antigravity EXTEND (--extend-antigravity, src/antigravity-extend.js):
//   unofficial local Cloud Code proxy; Muse Desktop appears ALONGSIDE
//   native models. Explicit opt-in only, ToS/account risk, see that file.
// - Cline / Roo Code / ZooCode: documented "OpenAI Compatible" provider,
//   but settings (incl. API key) live in the extension UI / VS Code secret
//   storage, not a config file we can merge. Snippet/manual steps only.
import { homedir } from "node:os";
import { join } from "node:path";
import { MODEL_ID, MODEL_NAME, discoverModels } from "./core.js";
import { proxyBaseUrl } from "./local-config.js";

export function vscodeUserDir(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "Code", "User");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Code", "User");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Code", "User");
}

export function vscodeConfigPath(platform, env, home) {
  return join(vscodeUserDir(platform, env, home), "chatLanguageModels.json");
}

export function continueConfigPath(home = homedir()) {
  return join(home, ".continue", "config.yaml");
}

export function antigravityConfigPath(home = homedir()) {
  return join(home, ".gemini", "config", "config.json");
}

export function vscodeGroup({ token, port, models = discoverModels() }) {
  return {
    name: MODEL_NAME,
    vendor: "customendpoint",
    apiKey: token,
    apiType: "chat-completions",
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      url: `${proxyBaseUrl(port)}/chat/completions`,
      toolCalling: true,
      vision: false,
      maxInputTokens: 200000,
      maxOutputTokens: 32000,
    })),
  };
}

/** Strip a UTF-8 BOM (Windows editors/Antigravity write one; JSON.parse rejects it). */
export function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff
    ? text.slice(1) : text;
}

/** Merge our group into chatLanguageModels.json text. Throws on bad JSON. */
export function mergeVsCodeConfig(text, { token, port, models }) {
  const clean = stripBom(text);
  const groups = clean && clean.trim() ? JSON.parse(clean) : [];
  if (!Array.isArray(groups)) throw new Error("chatLanguageModels.json is not a JSON array");
  const group = vscodeGroup({ token, port, models });
  const idx = groups.findIndex((g) => g && g.vendor === "customendpoint" && g.name === MODEL_NAME);
  const changed = idx === -1 || JSON.stringify(groups[idx]) !== JSON.stringify(group);
  if (idx === -1) groups.push(group);
  else groups[idx] = group;
  return { text: JSON.stringify(groups, null, 2) + "\n", changed };
}

export function continueModelYaml({ token, port, models = discoverModels() }, indent = "  ") {
  return models.map((m) => [
    `${indent}- name: ${m.name}`,
    `${indent}  provider: openai`,
    `${indent}  model: ${m.id}`,
    `${indent}  apiBase: ${proxyBaseUrl(port)}`,
    `${indent}  apiKey: ${token}`,
    `${indent}  roles: [chat, edit, apply]`,
    `${indent}  capabilities: [tool_use]`,
  ].join("\n")).join("\n") + "\n";
}

/** Append our model to Continue config.yaml text (best-effort YAML merge). */
export function mergeContinueConfig(text, { token, port, models }) {
  const src = typeof text === "string" ? text : "";
  if (src.includes(`apiBase: ${proxyBaseUrl(port)}`) && src.includes(`model: ${MODEL_ID}`)) {
    // Refresh the token line if it changed.
    const updated = src.replace(/(apiKey:\s*)\S+/, `$1${token}`);
    return { text: updated, changed: updated !== src };
  }
  if (!src.trim()) {
    return {
      text: `name: Local Config\nversion: 1.0.0\nschema: v1\nmodels:\n${continueModelYaml({ token, port, models })}`,
      changed: true,
    };
  }
  if (/^models:\s*$/m.test(src)) {
    return { text: src.replace(/\n?$/, "\n") + continueModelYaml({ token, port, models }), changed: true };
  }
  return { text: src.replace(/\n?$/, "\n") + `models:\n${continueModelYaml({ token, port, models })}`, changed: true };
}

export function antigravityGateway({ token, port, models = discoverModels() }) {
  // Deliberately NO defaultModelId: adding our models must never change
  // which model Antigravity defaults to.
  return {
    gateway: {
      enabled: true,
      url: `http://127.0.0.1:${port}`,
      apiKey: token,
      wireProtocol: "openai",
    },
    models: {
      list: models.map((m) => ({
        modelId: m.id,
        displayName: m.name,
        provider: "openai",
        maxTokens: 200000,
        maxOutputTokens: 32000,
        supportsThinking: false,
      })),
    },
  };
}

function parseAntigravityConfig(text) {
  const clean = stripBom(text);
  const config = clean && clean.trim() ? JSON.parse(clean) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Antigravity config.json is not a JSON object");
  }
  return config;
}

/**
 * Merge gateway+models into Antigravity ~/.gemini/config/config.json.
 * EXPLICIT OPT-IN ONLY: gateway mode takes over all Antigravity inference
 * and disables Google sign-in/models. Call only when the user passed
 * --with-antigravity (or --editors ...,antigravity).
 *
 * The user's existing models are preserved exactly (same entries, same
 * order); our models are only appended when missing. An existing
 * models.defaultModelId is never changed, and if none exists it is left
 * unset so Antigravity keeps its own default.
 */
export function mergeAntigravityConfig(text, { token, port, models }) {
  const config = parseAntigravityConfig(text);
  const ours = antigravityGateway({ token, port, models });
  const before = JSON.stringify(config);
  config.gateway = { ...(config.gateway ?? {}), ...ours.gateway };
  const existingList = Array.isArray(config.models?.list) ? config.models.list : [];
  const existingIds = new Set(existingList.map((m) => m?.modelId));
  const list = [...existingList];
  for (const m of ours.models.list) {
    if (!existingIds.has(m.modelId)) list.push(m);
  }
  config.models = { ...(config.models ?? {}), list };
  const out = JSON.stringify(config, null, 2) + "\n";
  return { text: out, changed: JSON.stringify(config) !== before };
}

/** True when a gateway section is the one this plugin wrote. */
export function isOurAntigravityGateway(gateway, { token = null, port = null } = {}) {
  if (!gateway || typeof gateway !== "object") return false;
  if (token && gateway.apiKey === token) return true;
  if (port == null) return false;
  return gateway.url === `http://127.0.0.1:${port}` && gateway.wireProtocol === "openai";
}

/**
 * Surgically remove only what this plugin added to Antigravity's
 * config.json: our gateway keys (only when the gateway points at our
 * proxy / carries our token) and our model entries. Unrelated config and
 * other models are left exactly as they are. If models.defaultModelId
 * points at one of our models it is restored from `restoreDefaultModelId`
 * when given (e.g. from a pre-damage backup), otherwise removed so
 * Antigravity falls back to its own default.
 */
export function removeAntigravityOurs(text, { token = null, port = null, models = discoverModels(), restoreDefaultModelId = null } = {}) {
  const config = parseAntigravityConfig(text);
  const before = JSON.stringify(config);
  const ourIds = new Set([MODEL_ID, ...models.map((m) => m.id)]);
  let removedGateway = false;
  const removedModelIds = [];
  let defaultAction = null; // "restored" | "removed" | null

  if (isOurAntigravityGateway(config.gateway, { token, port })) {
    for (const key of ["enabled", "url", "apiKey", "wireProtocol"]) {
      delete config.gateway[key];
    }
    if (Object.keys(config.gateway).length === 0) delete config.gateway;
    removedGateway = true;
  }

  if (config.models && typeof config.models === "object") {
    if (Array.isArray(config.models.list)) {
      config.models.list = config.models.list.filter((m) => {
        if (m && ourIds.has(m.modelId)) {
          removedModelIds.push(m.modelId);
          return false;
        }
        return true;
      });
      if (config.models.list.length === 0) delete config.models.list;
    }
    if (ourIds.has(config.models.defaultModelId)) {
      if (restoreDefaultModelId && !ourIds.has(restoreDefaultModelId)) {
        config.models.defaultModelId = restoreDefaultModelId;
        defaultAction = "restored";
      } else {
        delete config.models.defaultModelId;
        defaultAction = "removed";
      }
    }
    if (Object.keys(config.models).length === 0) delete config.models;
  }

  const changed = JSON.stringify(config) !== before;
  return {
    text: JSON.stringify(config, null, 2) + "\n",
    changed,
    removedGateway,
    removedModelIds,
    defaultAction,
  };
}

/** Ready-to-paste snippet files (filled with the local token + port). */
export function snippetFiles({ token, port, models = discoverModels() }) {
  const base = proxyBaseUrl(port);
  return {
    "vscode-chatLanguageModels.json": JSON.stringify([vscodeGroup({ token, port, models })], null, 2) + "\n",
    "continue-config.yaml":
      `name: Local Config\nversion: 1.0.0\nschema: v1\nmodels:\n${continueModelYaml({ token, port, models })}`,
    "antigravity-gateway.json": JSON.stringify(antigravityGateway({ token, port, models }), null, 2) + "\n",
    "antigravity-extend.md": `# Antigravity EXTEND mode (explicit opt-in, unofficial)

Muse Desktop ALONGSIDE Antigravity's native models (no replace):

  npx opencode-muse-plugin install --extend-antigravity
  npx opencode-muse-plugin serve-extend   # keep running while Antigravity is open

WARNING: unofficial interception of Antigravity's internal Cloud Code
API; Google's terms may not allow it and your account could be
suspended. serve-extend prints safe request logs only (no tokens/bodies).
Undo: npx opencode-muse-plugin restore-antigravity
`,
    "cline-roo-manual.md": `# Cline / Roo Code / ZooCode (manual — settings live in the extension UI)

1. Start the proxy: \`npx opencode-muse-plugin serve\`
2. Open the Cline (or Roo/Zoo) sidebar → Settings (gear).
3. API Provider: **OpenAI Compatible**
4. Base URL: \`${base}\`
5. API Key: \`${token}\`  (your local proxy token — keep it private)
6. Model ID: \`${MODEL_ID}\` ("Muse Desktop", the default and currently only discovered model)
7. Optional Model Configuration: context window 200000, max output 32000,
   images off. Save and send a test message.
`,
    "generic-openai-compatible.md": `# Any OpenAI-compatible client

- Base URL: \`${base}\`
- API key: \`${token}\`  (local proxy token — keep it private)
- Model: \`${MODEL_ID}\` ("Muse Desktop"); GET /models lists every discovered model
- Start the proxy first: \`npx opencode-muse-plugin serve\`

curl test:
  curl ${base}/models -H "Authorization: Bearer ${token}"
`,
  };
}

/**
 * Per-editor capability registry. Naming convention (user-approved):
 *   --extend-<editor>  add our model ALONGSIDE the editor's existing
 *                      models, touching neither them nor the default.
 *   --with-<editor>    replace-mode integration (only where extend is
 *                      impossible), explicit opt-in with a loud warning.
 * Editors that natively support adding a model alongside (OpenCode,
 * VS Code, Continue) already extend by default, so they need no flag;
 * only real flags exist — no dead --extend-* switches.
 */
export const EDITOR_CAPABILITIES = [
  { editor: "opencode", mode: "extend", flag: null,
    note: "Plugin entry added alongside existing providers/models." },
  { editor: "vscode", mode: "extend", flag: null,
    note: "Custom Endpoint group added alongside existing models." },
  { editor: "continue", mode: "extend", flag: null,
    note: "Model entry appended alongside existing models." },
  { editor: "antigravity", mode: "extend", flag: "--extend-antigravity",
    note: "Unofficial Cloud Code proxy; Muse Desktop alongside native models. Explicit opt-in, ToS risk." },
  { editor: "antigravity", mode: "replace", flag: "--with-antigravity",
    note: "Documented Enterprise Gateway; replaces ALL inference, disables Google models. Explicit opt-in." },
  { editor: "cline", mode: "snippet-only", flag: null,
    note: "Settings live in extension UI/secret storage; manual snippet only. Same for Roo/Zoo." },
];
