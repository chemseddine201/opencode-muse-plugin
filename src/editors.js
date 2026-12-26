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
//   sign-in. Auto-linked (with backup + printed warning) when
//   ~/.gemini/config exists; --no-antigravity opts out, --with-antigravity
//   forces it when not detected; otherwise a snippet is generated.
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

/** Merge our group into chatLanguageModels.json text. Throws on bad JSON. */
export function mergeVsCodeConfig(text, { token, port, models }) {
  const groups = text && text.trim() ? JSON.parse(text) : [];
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
  return {
    gateway: {
      enabled: true,
      url: `http://127.0.0.1:${port}`,
      apiKey: token,
      wireProtocol: "openai",
    },
    models: {
      defaultModelId: MODEL_ID,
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

/**
 * Merge gateway+models into Antigravity ~/.gemini/config/config.json.
 * WARNING: gateway mode takes over all Antigravity inference. Call only
 * when Antigravity was detected or forced, and never with --no-antigravity.
 */
export function mergeAntigravityConfig(text, { token, port, models }) {
  const config = text && text.trim() ? JSON.parse(text) : {};
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Antigravity config.json is not a JSON object");
  }
  const ours = antigravityGateway({ token, port, models });
  const before = JSON.stringify(config);
  config.gateway = { ...(config.gateway ?? {}), ...ours.gateway };
  const existingList = Array.isArray(config.models?.list) ? config.models.list : [];
  const ourIds = new Set(ours.models.list.map((m) => m.modelId));
  const list = existingList.filter((m) => !ourIds.has(m?.modelId));
  list.push(...ours.models.list);
  config.models = { ...(config.models ?? {}), defaultModelId: MODEL_ID, list };
  const out = JSON.stringify(config, null, 2) + "\n";
  return { text: out, changed: JSON.stringify(config) !== before };
}

/** Ready-to-paste snippet files (filled with the local token + port). */
export function snippetFiles({ token, port, models = discoverModels() }) {
  const base = proxyBaseUrl(port);
  return {
    "vscode-chatLanguageModels.json": JSON.stringify([vscodeGroup({ token, port, models })], null, 2) + "\n",
    "continue-config.yaml":
      `name: Local Config\nversion: 1.0.0\nschema: v1\nmodels:\n${continueModelYaml({ token, port, models })}`,
    "antigravity-gateway.json": JSON.stringify(antigravityGateway({ token, port, models }), null, 2) + "\n",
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
