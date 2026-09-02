import { oauthSubscriptionProfiles } from "./oauth-public-clients.js";

/** Curated provider defaults; model IDs remain endpoint-discovered. */
export const modelProviderProfiles = Object.freeze([
  { id: "codex_subscription", label: "ChatGPT / Codex", description: "Use your ChatGPT subscription", provider: oauthSubscriptionProfiles.codex_subscription.provider, endpoint: oauthSubscriptionProfiles.codex_subscription.endpoint, credentialKind: "oauth", credentialKinds: ["oauth"], oauth: { ...oauthSubscriptionProfiles.codex_subscription.oauth, subscriptionProfile: "codex_subscription" } },
  { id: "claude_subscription", label: "Claude", description: "Use your Claude subscription", provider: oauthSubscriptionProfiles.claude_subscription.provider, endpoint: oauthSubscriptionProfiles.claude_subscription.endpoint, credentialKind: "oauth", credentialKinds: ["oauth"], oauth: { ...oauthSubscriptionProfiles.claude_subscription.oauth, subscriptionProfile: "claude_subscription" } },
  { id: "openai_api", label: "OpenAI API", description: "Use an OpenAI API key", provider: "OpenAI", endpoint: "https://api.openai.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "anthropic_api", label: "Anthropic API", description: "Use an Anthropic API key", provider: "Anthropic", endpoint: "https://api.anthropic.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"], wireProfile: "anthropic_api" },
  { id: "google_gemini_api", label: "Google Gemini", description: "Use a Google AI API key", provider: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "openrouter_api", label: "OpenRouter", description: "Use an OpenRouter API key", provider: "OpenRouter", endpoint: "https://openrouter.ai/api/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "mistral_api", label: "Mistral", description: "Use a Mistral API key", provider: "Mistral", endpoint: "https://api.mistral.ai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "groq_api", label: "Groq", description: "Use a Groq key", provider: "Groq", endpoint: "https://api.groq.com/openai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "deepseek_api", label: "DeepSeek", description: "Use a DeepSeek key", provider: "DeepSeek", endpoint: "https://api.deepseek.com/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "xai_api", label: "xAI", description: "Use an xAI key", provider: "xAI", endpoint: "https://api.x.ai/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "opencode_zen", label: "OpenCode Zen", description: "Use an OpenCode Zen key", provider: "OpenCode Zen", endpoint: "https://opencode.ai/zen/v1", credentialKind: "api_key", credentialKinds: ["api_key"] },
  { id: "ollama_local", label: "Ollama (local)", description: "Use models running on this Mac", provider: "Ollama", endpoint: "http://127.0.0.1:11434/v1", credentialKind: "none", credentialKinds: ["none"] },
]);

export const modelProviderProfile = (id) => modelProviderProfiles.find((profile) => profile.id === id);
