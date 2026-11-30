import { describe, expect, it } from "vitest";
import { embeddingPresetChoice } from "@/agent-workbench/EmbeddingProviderSettings.js";

describe("embedding provider presets", () => {
  it("points the OpenCode Go preset at the published embedding catalog and reuses the connected key", () => {
    expect(embeddingPresetChoice("opencode-go")).toEqual({
      provider: "openai-compatible",
      endpoint: "https://opencode.ai/inference/go/openai/v1/embeddings",
      model: "qwen3-embedding-8b",
      useProviderCredentials: true,
    });
  });

  it("points the OpenCode Zen preset at the Zen catalog", () => {
    expect(embeddingPresetChoice("opencode-zen")).toMatchObject({
      endpoint: "https://opencode.ai/inference/openai/v1/embeddings",
      model: "text-embedding-3-small",
      useProviderCredentials: true,
    });
  });

  it("keeps the local preset on the managed runtime and never reuses a provider key", () => {
    expect(embeddingPresetChoice("ollama", "custom-local-model")).toEqual({
      provider: "ollama",
      endpoint: "http://127.0.0.1:11434/api/embed",
      model: "custom-local-model",
      useProviderCredentials: false,
    });
  });
});
