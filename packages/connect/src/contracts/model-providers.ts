import type { ModelWireProfile } from "./types.js";
import type { OAUTH_SUBSCRIPTIONS } from "./oauth-subscriptions.js";

/** A plan Connect signs in to, named by its key in OAUTH_SUBSCRIPTIONS. */
export type PlanId = keyof typeof OAUTH_SUBSCRIPTIONS;
/** The agents whose own sign in Connect reads for a plan, rather than signing in itself. */
export type AgentHarness = "Claude Code" | "Codex";
/** The plan each agent signs in to, if Connect reads one. Connect never starts these sign ins: the agent does. Claude Code keeps its own. */
export const AGENT_PLANS: Readonly<Partial<Record<AgentHarness, PlanId>>> = Object.freeze({ Codex: "codex_subscription" });

/**
 * One way Connect can add a provider's models. providers.read adds to a plan way its product, ownerSwitch, switchOn and
 * overLink (its sign in can finish on another device), and to an agent way the plan profile and product it signs in to.
 */
export type ProviderWayV1 =
  | { readonly kind: "api_key" }
  | { readonly kind: "plan"; readonly profile: PlanId }
  | { readonly kind: "agent"; readonly harness: AgentHarness }
  | { readonly kind: "vertex" }
  | { readonly kind: "local_app" };

/** Somewhere models come from. No ways means Connect cannot add it yet. No endpoint means the person types the address. */
export interface ModelProviderV1 {
  readonly id: string;
  readonly name: string;
  readonly endpoint?: string;
  readonly wireProfile?: Exclude<ModelWireProfile, "openai_compatible">;
  readonly ways: readonly ProviderWayV1[];
}

const key: ProviderWayV1 = { kind: "api_key" };
const local: readonly ProviderWayV1[] = [{ kind: "local_app" }];
const keyed = (id: string, name: string, endpoint: string): ModelProviderV1 => ({ id, name, endpoint, ways: [key] });
const closed = (id: string, name: string, endpoint: string): ModelProviderV1 => ({ id, name, endpoint, ways: [] });

/** Every provider Connect knows, in the order its own window shows them. The window and providers.read both read this list. */
export const MODEL_PROVIDERS: readonly ModelProviderV1[] = [
  { id: "ollama", name: "Ollama", endpoint: "http://127.0.0.1:11434/v1", ways: local },
  { id: "lm_studio", name: "LM Studio", endpoint: "http://127.0.0.1:1234/v1", ways: local },
  { id: "llama_cpp", name: "llama.cpp", endpoint: "http://127.0.0.1:8080/v1", ways: local },
  { id: "anthropic", name: "Anthropic", endpoint: "https://api.anthropic.com/v1", wireProfile: "anthropic_api", ways: [key, { kind: "agent", harness: "Claude Code" }] },
  { id: "openai", name: "OpenAI", endpoint: "https://api.openai.com/v1", ways: [key, { kind: "agent", harness: "Codex" }] },
  { id: "google_gemini", name: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta", wireProfile: "gemini_api", ways: [key, { kind: "plan", profile: "antigravity" }] },
  keyed("mistral", "Mistral", "https://api.mistral.ai/v1"),
  { id: "xai", name: "xAI", endpoint: "https://api.x.ai/v1", ways: [key, { kind: "plan", profile: "xai_grok" }] },
  keyed("deepseek", "DeepSeek", "https://api.deepseek.com/v1"),
  { id: "moonshot_ai", name: "Moonshot AI", endpoint: "https://api.moonshot.ai/v1", ways: [key, { kind: "plan", profile: "kimi_code" }] },
  keyed("z_ai", "Z.AI", "https://api.z.ai/api/paas/v4"),
  keyed("minimax", "MiniMax", "https://api.minimax.io/v1"),
  keyed("qwen", "Qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
  keyed("cohere", "Cohere", "https://api.cohere.ai/compatibility/v1"),
  closed("perplexity", "Perplexity", "https://api.perplexity.ai"),
  { id: "meta", name: "Meta", endpoint: "https://api.llama.com/compat/v1", ways: [key, { kind: "plan", profile: "muse_code" }] },
  keyed("writer", "Writer", "https://api.writer.com/v1"),
  keyed("ai21_labs", "AI21 Labs", "https://api.ai21.com/studio/v1"),
  keyed("reka_ai", "Reka AI", "https://api.reka.ai/v1"),
  closed("ibm_watsonx", "IBM watsonx", "https://us-south.ml.cloud.ibm.com/ml/v1"),
  keyed("liquid_ai", "Liquid AI", "https://inference-1.liquid.ai/v1"),
  closed("ai2", "Ai2", "https://api.allenai.org/v1"),
  keyed("nous_research", "Nous Research", "https://inference-api.nousresearch.com/v1"),
  keyed("inception", "Inception", "https://api.inceptionlabs.ai/v1"),
  keyed("upstage", "Upstage", "https://api.upstage.ai/v1"),
  keyed("aleph_alpha", "Aleph Alpha", "https://api.aleph-alpha.com/v1"),
  closed("tii", "TII", "https://api.falconllm.tii.ae/v1"),
  keyed("baidu", "Baidu", "https://qianfan.baidubce.com/v2"),
  keyed("bytedance", "ByteDance", "https://ark.cn-beijing.volces.com/api/v3"),
  keyed("tencent", "Tencent", "https://api.hunyuan.cloud.tencent.com/v1"),
  keyed("stepfun", "StepFun", "https://api.stepfun.com/v1"),
  closed("01_ai", "01.AI", "https://api.lingyiwanwu.com/v1"),
  keyed("openrouter", "OpenRouter", "https://openrouter.ai/api/v1"),
  keyed("opencode_zen", "OpenCode Zen", "https://opencode.ai/zen/v1"),
  keyed("opencode_go", "OpenCode Go", "https://opencode.ai/zen/go/v1"),
  keyed("vercel_ai_gateway", "Vercel AI Gateway", "https://ai-gateway.vercel.sh/v1"),
  keyed("hugging_face", "Hugging Face", "https://router.huggingface.co/v1"),
  { id: "github_copilot", name: "GitHub Copilot", endpoint: "https://api.githubcopilot.com", ways: [{ kind: "plan", profile: "github_copilot" }] },
  closed("cloudflare_workers_ai", "Cloudflare Workers AI", "https://api.cloudflare.com/client/v4"),
  closed("aws_bedrock", "AWS Bedrock", "https://bedrock-runtime.eu-west-1.amazonaws.com"),
  closed("azure_ai_foundry", "Azure AI Foundry", "https://eu.services.ai.azure.com"),
  { id: "google_vertex_ai", name: "Google Vertex AI", endpoint: "https://aiplatform.googleapis.com/v1/publishers/google", wireProfile: "gemini_api", ways: [key, { kind: "vertex" }] },
  keyed("nvidia_nim", "NVIDIA NIM", "https://integrate.api.nvidia.com/v1"),
  closed("snowflake_cortex", "Snowflake Cortex", "https://enclavis.snowflakecomputing.com"),
  keyed("groq", "Groq", "https://api.groq.com/openai/v1"),
  keyed("cerebras", "Cerebras", "https://api.cerebras.ai/v1"),
  keyed("together_ai", "Together AI", "https://api.together.xyz/v1"),
  keyed("fireworks_ai", "Fireworks AI", "https://api.fireworks.ai/inference/v1"),
  keyed("baseten", "Baseten", "https://inference.baseten.co/v1"),
  keyed("replicate", "Replicate", "https://api.replicate.com/v1"),
  keyed("deepinfra", "DeepInfra", "https://api.deepinfra.com/v1/openai"),
  keyed("sambanova", "SambaNova", "https://api.sambanova.ai/v1"),
  keyed("nebius", "Nebius", "https://api.studio.nebius.com/v1"),
  keyed("novita", "Novita", "https://api.novita.ai/openai"),
  keyed("hyperbolic", "Hyperbolic", "https://api.hyperbolic.xyz/v1"),
  { id: "custom", name: "Any OpenAI compatible endpoint", ways: [key] },
];
