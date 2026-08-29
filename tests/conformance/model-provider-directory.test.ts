import { describe, expect, it } from "vitest";
import { modelProviderProfile, modelProviderProfiles } from "../../apps/desktop/src/model-provider-directory.js";

describe("curated model provider directory", () => {
  it("offers provider-first subscription and API paths without a built-in model key", () => {
    expect(modelProviderProfiles.length).toBeGreaterThan(10);
    expect(Object.fromEntries(modelProviderProfiles.map((profile) => [profile.id, profile.endpoint]))).toStrictEqual({
      codex_subscription: "https://chatgpt.com/backend-api/codex",
      claude_subscription: "https://api.anthropic.com/v1",
      openai_api: "https://api.openai.com/v1",
      anthropic_api: "https://api.anthropic.com/v1",
      google_gemini_api: "https://generativelanguage.googleapis.com/v1beta/openai",
      openrouter_api: "https://openrouter.ai/api/v1",
      mistral_api: "https://api.mistral.ai/v1",
      groq_api: "https://api.groq.com/openai/v1",
      deepseek_api: "https://api.deepseek.com/v1",
      xai_api: "https://api.x.ai/v1",
      opencode_zen: "https://opencode.ai/zen/v1",
      ollama_local: "http://127.0.0.1:11434/v1",
    });
    expect(modelProviderProfile("anthropic_api")).toMatchObject({ credentialKind: "api_key", wireProfile: "anthropic_api" });
    expect(modelProviderProfiles.every((profile) => !("modelKey" in profile))).toBe(true);
  });
});
