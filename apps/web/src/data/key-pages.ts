/* The page where each provider or service hands out an API key, as its own
   docs name it. Only pages read from those docs are here. A place with none
   shows no "Get a key" button, so a guess never sends anyone to a wrong page. */
export const KEY_PAGES: Readonly<Record<string, string>> = {
  Anthropic: "https://platform.claude.com/keys/api-keys",
  OpenAI: "https://platform.openai.com/api-keys",
  "Google Gemini": "https://aistudio.google.com/apikey",
  Mistral: "https://console.mistral.ai/api-keys",
  xAI: "https://console.x.ai/team/default/api-keys",
  DeepSeek: "https://platform.deepseek.com/api_keys",
  Groq: "https://console.groq.com/keys",
  OpenRouter: "https://openrouter.ai/settings/keys",
  "Together AI": "https://api.together.ai/settings/projects/~current/api-keys",
  "Fireworks AI": "https://app.fireworks.ai/settings/users/api-keys",
  Perplexity: "https://console.perplexity.ai/project/keys",
  Cohere: "https://dashboard.cohere.com/api-keys",
  "Hugging Face": "https://huggingface.co/settings/tokens",
  "Moonshot AI": "https://platform.kimi.ai/console/api-keys",
  "Z.AI": "https://z.ai/manage-apikey/apikey-list",
  MiniMax: "https://platform.minimax.io/user-center/basic-information/interface-key",
  "Vercel AI Gateway": "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys",
  DeepInfra: "https://deepinfra.com/dash/keys",
  Qwen: "https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key",
  Stripe: "https://dashboard.stripe.com/apikeys",
  Sentry: "https://sentry.io/settings/account/api/auth-tokens/",
  Vercel: "https://vercel.com/account/tokens",
  Twilio: "https://1console.twilio.com/go?to=/account/__account__/settings/us1/api-keys/list",
};
