import type { ModelWireProfile } from "../../contracts/types.js";

/** A model source Connect found on this computer: a running Ollama, or a provider key in its own environment. */
export interface FoundModel {
  readonly label: string;
  readonly provider: string;
  readonly endpoint: string;
  readonly wireProfile?: ModelWireProfile;
  /** The environment name that holds the key. The value stays in this process. */
  readonly keyName?: string;
  readonly models: readonly string[];
}

/* The names each provider's own tools read. A key is offered by name only and is never ticked for the person. */
const KEYS: readonly { readonly name: string; readonly provider: string; readonly endpoint: string; readonly wireProfile?: ModelWireProfile }[] = [
  { name: "ANTHROPIC_API_KEY", provider: "Anthropic", endpoint: "https://api.anthropic.com/v1", wireProfile: "anthropic_api" },
  { name: "OPENAI_API_KEY", provider: "OpenAI", endpoint: "https://api.openai.com/v1" },
  { name: "GEMINI_API_KEY", provider: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta", wireProfile: "gemini_api" },
  { name: "MISTRAL_API_KEY", provider: "Mistral", endpoint: "https://api.mistral.ai/v1" },
  { name: "XAI_API_KEY", provider: "xAI", endpoint: "https://api.x.ai/v1" },
  { name: "DEEPSEEK_API_KEY", provider: "DeepSeek", endpoint: "https://api.deepseek.com/v1" },
  { name: "MOONSHOT_API_KEY", provider: "Moonshot AI", endpoint: "https://api.moonshot.ai/v1" },
  { name: "OPENROUTER_API_KEY", provider: "OpenRouter", endpoint: "https://openrouter.ai/api/v1" },
  { name: "GROQ_API_KEY", provider: "Groq", endpoint: "https://api.groq.com/openai/v1" },
  { name: "TOGETHER_API_KEY", provider: "Together AI", endpoint: "https://api.together.xyz/v1" },
  { name: "FIREWORKS_API_KEY", provider: "Fireworks AI", endpoint: "https://api.fireworks.ai/inference/v1" },
  { name: "CEREBRAS_API_KEY", provider: "Cerebras", endpoint: "https://api.cerebras.ai/v1" },
];

/** Ollama's own address rule: OLLAMA_HOST, else its default port. Only a loopback host is asked. */
const ollamaOrigin = (): string | undefined => {
  const raw = (process.env.OLLAMA_HOST ?? "").trim() || "127.0.0.1:11434";
  try {
    const url = new URL(/^https?:\/\//.test(raw) ? raw : `http://${raw}`);
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? url.origin : undefined;
  } catch { return undefined; }
};

const runningOllama = async (): Promise<FoundModel | undefined> => {
  const origin = ollamaOrigin();
  if (origin === undefined) return undefined;
  try {
    const answer = await fetch(`${origin}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!answer.ok) return undefined;
    const body = await answer.json() as { models?: { name?: unknown }[] };
    const models = (body.models ?? []).map((model) => model.name).filter((name): name is string => typeof name === "string");
    return { label: "Ollama", provider: "Ollama", endpoint: `${origin}/v1`, models };
  } catch { return undefined; }
};

export const findModels = async (): Promise<readonly FoundModel[]> => [
  ...[await runningOllama()].filter((found): found is FoundModel => found !== undefined),
  ...KEYS.filter((key) => (process.env[key.name] ?? "").trim().length > 0).map((key) => ({ label: key.provider, provider: key.provider, endpoint: key.endpoint, ...(key.wireProfile === undefined ? {} : { wireProfile: key.wireProfile }), keyName: key.name, models: [] })),
];

/** The key behind a found source, read only when the person chose to add it. */
export const keyOf = (found: FoundModel): string | undefined => found.keyName === undefined ? undefined : process.env[found.keyName]?.trim() || undefined;
