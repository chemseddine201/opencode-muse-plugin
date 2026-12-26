// AI SDK provider factory. OpenCode (V1 custom provider packages, and the
// V2 aisdk hook) loads a package by calling its create* export with
// { name: providerID, ...options } and expects { languageModel(id) }.
// Keep exactly one create* export in this entrypoint.
import { createLanguageModel } from "./language-model.js";
import { PROVIDER_ID } from "./core.js";

export function createMusePluginProvider(options = {}) {
  return {
    specificationVersion: "v3",
    provider: PROVIDER_ID,
    languageModel(modelId = "muse-desktop") {
      return createLanguageModel(modelId, options);
    },
    textEmbeddingModel() {
      throw new Error("opencode-muse-plugin provider does not support embeddings");
    },
    imageModel() {
      throw new Error("opencode-muse-plugin provider does not support image models");
    },
  };
}

export default createMusePluginProvider;
