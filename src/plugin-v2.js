// OpenCode V2 plugin (target: OpenCode 2.6.7, latest as of 2026-12-26).
// Registers provider `opencode-muse-plugin` with the model-picker catalog from
// models.js discovery (default "Muse Desktop" only, unless a real
// model list / OPENCODE_MUSE_PLUGIN_MODELS provides more) and supplies the
// LanguageModelV3 implementation through the aisdk hook.
// Plain object export (no @opencode/plugin import) so the folder loads
// as-is with zero dependencies; Plugin.define is an identity helper.
import { createLanguageModel } from "./language-model.js";
import { PROVIDER_ID, MODEL_ID, MODEL_NAME, discoverModels } from "./core.js";

const SDK_PACKAGE = "opencode-muse-plugin-sdk";

const modelInfo = (model) => ({
  id: model.id,
  modelID: model.id,
  providerID: PROVIDER_ID,
  name: model.name,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 0 },
  cost: [],
  status: "active",
  enabled: true,
  // Conservative local caps, NOT discovered model limits: muse-cli
  // exposes no catalog metadata (see models.js). No variants are
  // advertised because no real reasoning-effort control exists.
  limit: { context: 200000, output: 32000 },
});

export default {
  id: "opencode-muse-plugin",
  async setup(ctx) {
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: PROVIDER_ID,
          name: MODEL_NAME,
          // "enabled": selectable without an OpenCode-side connection.
          // Auth lives in muse-cli (browser-cookie login); errors surface
          // with instructions on first use instead of hiding the model.
          activation: "enabled",
          package: `aisdk:${SDK_PACKAGE}`,
        },
        models: discoverModels().map(modelInfo),
      });
    });

    if (ctx.aisdk?.hook) {
      await ctx.aisdk.hook(
        "sdk",
        (input) => {
          if (input.package !== SDK_PACKAGE) return;
          input.sdk = {
            languageModel: (modelId) => createLanguageModel(modelId || MODEL_ID, input.options ?? {}),
          };
        },
        { providerID: PROVIDER_ID },
      );
      // Fallback for builds that ask for the language model directly.
      try {
        await ctx.aisdk.hook(
          "language",
          (input) => {
            if (input.model?.providerID && input.model.providerID !== PROVIDER_ID) return;
            if (!input.language) {
              input.language = createLanguageModel(input.model?.id || MODEL_ID, input.options ?? {});
            }
          },
          { providerID: PROVIDER_ID },
        );
      } catch {
        // Older/newer builds may not expose the language hook; sdk hook is primary.
      }
    }
  },
};
