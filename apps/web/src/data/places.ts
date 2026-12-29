import { LOCAL_COST } from "./ways-in";
import { AGENT_PLANS, MODEL_PROVIDERS, type PlanId } from "../../../../packages/connect/src/contracts/model-providers";

/** Somewhere a model can come from. `kit` is what it puts on your shelf, so a
 *  place that said "11 found" can never then stand empty. */
export interface Place {
  id: string;
  name: string;
  logo?: string;
  /** A colour mark from assets/marks, for a place with no flat logo. */
  mark?: string;
  icon?: string;
  note: string;
  address?: string;
  local?: boolean;
  /** How many models it puts on your shelf. Counted off `kit` and never
   *  typed, so a place that said "11 found" can never then stand empty. */
  found?: number;
  also?: string;
  plan?: string;
  cost?: string;
  noKey?: boolean;
  open?: boolean;
  /** How Connect talks to it when that is not the OpenAI shape. */
  wire?: "anthropic_api" | "gemini_api";
  /** The plan sign in Connect can run for it, or Sign in with Claude, which runs Claude Code's own. */
  signIn?: SignInWay;
  /** It also takes a Google Cloud service account key. */
  serviceAccount?: true;
  /** Why Connect cannot add it from here, in the owner's words. */
  unavailable?: string;
  /** The shelf it stands on. Written by SHELVES, never by hand. */
  aisle?: string;
  kit?: Array<[name: string, context: string]>;
}

/** A plan Connect signs in to, or claude_code: Sign in with Claude, which runs Claude Code's own sign in. */
export type SignInWay = PlanId | "claude_code";

/** What Connect itself knows of a place: its name, address and ways in, read from Connect's own provider list. */
type Facts = "name" | "address" | "local" | "noKey" | "open" | "wire" | "signIn" | "serviceAccount";
type Stock = Omit<Place, Facts | "aisle" | "found">;
const factsOf = (id: string): Pick<Place, Facts> => {
  const provider = MODEL_PROVIDERS.find((candidate) => candidate.id === id)!;
  const kinds = provider.ways.map((way) => way.kind);
  const plan = provider.ways.find((way) => way.kind === "plan" || way.kind === "agent");
  return {
    name: provider.name,
    ...(provider.endpoint ? { address: provider.endpoint } : { open: true }),
    ...(provider.wireProfile ? { wire: provider.wireProfile } : {}),
    ...(kinds.includes("local_app") ? { local: true } : {}),
    ...(kinds.length > 0 && !kinds.includes("api_key") && !kinds.includes("local_app") ? { noKey: true } : {}),
    ...(kinds.includes("vertex") ? { serviceAccount: true as const } : {}),
    ...(plan?.kind === "plan" ? { signIn: plan.profile } : plan?.kind === "agent" ? { signIn: AGENT_PLANS[plan.harness] ?? "claude_code" } : {}),
  };
};

/* Everywhere a model can come from, shelf by shelf. Search covers what the
   shelves do not: a place is findable by its own name, by its address, or by
   the name of what it sells, because that is what a person types. */

/** A run of places that belong together on one shelf. The order they stand in
 *  is the order people reach: this Mac first, then the labs, then the things
 *  that carry many makers at once, then the clouds, then the houses that host
 *  open weights on their own metal. */
const SHELVES: Array<{ name: string; of: Stock[] }> = [
  {
    name: "Local",
    of: [
    { id: "ollama", logo: "ollama.svg", note: "Local", cost: LOCAL_COST,
      kit: [["llama3.1:70b", "40k"], ["qwen3-coder:30b", "128k"], ["deepseek-r1:32b", "64k"], ["nomic-embed-text", "8k"]] },
    { id: "lm_studio", logo: "lmstudio.svg", note: "Local", cost: LOCAL_COST,
      kit: [["gpt-oss-20b", "128k"], ["qwen3-coder-30b", "256k"], ["gemma-3-27b", "128k"], ["phi-4", "16k"], ["mistral-small-3.2", "128k"], ["deepseek-r1-distill-14b", "64k"]] },
    { id: "llama_cpp", icon: "engine", note: "Local", also: "gguf", cost: LOCAL_COST,
      kit: [["qwen3-8b.gguf", "32k"], ["llama-3.2-3b.gguf", "128k"]] },
    ],
  },
  {
    name: "Labs",
    of: [
    { id: "anthropic", logo: "anthropic.svg", note: "Key or plan", also: "claude pro max", plan: "Claude Pro or Max",
      cost: "$15 per million output tokens",
      kit: [["claude-opus-5", "200k"], ["claude-sonnet-5", "200k"], ["claude-haiku-4.5", "200k"]] },
    { id: "openai", logo: "openai.svg", note: "Key or plan", also: "gpt chatgpt o series", plan: "ChatGPT Plus or Pro",
      cost: "$10 per million output tokens",
      kit: [["gpt-5.4", "128k"], ["gpt-5.4-mini", "128k"], ["text-embedding-4", "8k"]] },
    { id: "google_gemini", logo: "gemini.svg", note: "Key or plan", also: "google ai pro antigravity", plan: "Antigravity",
      cost: "$8 per million output tokens",
      kit: [["gemini-3-pro", "1M"], ["gemini-3-flash", "1M"]] },
    { id: "mistral", logo: "mistral.svg", note: "Needs a key", also: "codestral",
      cost: "$6 per million output tokens",
      kit: [["mistral-large", "128k"], ["codestral-2", "256k"]] },
    { id: "xai", logo: "xai.svg", note: "Key or plan", also: "grok supergrok", plan: "Grok", cost: "$15 per million output tokens",
      kit: [["grok-4", "256k"], ["grok-4-fast", "2M"], ["grok-code-fast-1", "256k"]] },
    { id: "deepseek", logo: "deepseek.svg", note: "Needs a key", cost: "$1.68 per million output tokens",
      kit: [["deepseek-chat", "128k"], ["deepseek-reasoner", "128k"]] },
    { id: "moonshot_ai", logo: "moonshot.svg", note: "Key or plan", also: "kimi code", plan: "Kimi Code", cost: "$2.50 per million output tokens",
      kit: [["kimi-k2", "256k"], ["kimi-k2-turbo", "256k"], ["moonshot-v1-128k", "128k"]] },
    { id: "z_ai", logo: "zhipu.svg", note: "Needs a key", also: "glm zhipu", cost: "$1.90 per million output tokens",
      kit: [["glm-4.6", "200k"], ["glm-4.5-air", "128k"], ["glm-4.5v", "64k"]] },
    { id: "minimax", logo: "minimax.svg", note: "Needs a key", cost: "$1.20 per million output tokens",
      kit: [["minimax-m2", "204k"], ["minimax-text-01", "1M"]] },
    { id: "qwen", logo: "qwen.svg", note: "Needs a key", also: "alibaba dashscope", cost: "$1.20 per million output tokens",
      kit: [["qwen3-max", "256k"], ["qwen3-coder-plus", "1M"], ["qwen3-235b-a22b", "128k"], ["qwen-plus", "128k"], ["qwen-turbo", "1M"]] },
    { id: "cohere", logo: "cohere.svg", note: "Needs a key", also: "command", cost: "$2.50 per million output tokens",
      kit: [["command-a", "256k"], ["command-r-plus", "128k"], ["command-r7b", "128k"], ["embed-v4", "128k"]] },
    { id: "perplexity", logo: "perplexity.svg", note: "Needs a key", unavailable: "Connect cannot add Perplexity yet. It lists its models and answers at two different addresses.", also: "sonar", cost: "$1 per million output tokens",
      kit: [["sonar", "128k"], ["sonar-pro", "200k"], ["sonar-reasoning-pro", "128k"]] },
    { id: "meta", note: "Key or plan", also: "llama muse code", plan: "Muse Code", cost: "$0.60 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["llama-4-scout", "10M"], ["llama-3.3-70b", "128k"]] },
    { id: "writer", mark: "writer.com.jpg", note: "Needs a key", also: "palmyra", cost: "$8 per million output tokens",
      kit: [["palmyra-x5", "1M"], ["palmyra-x4", "128k"], ["palmyra-med", "32k"]] },
    { id: "ai21_labs", mark: "ai21.com.jpg", note: "Needs a key", also: "jamba", cost: "$3.50 per million output tokens",
      kit: [["jamba-large", "256k"], ["jamba-mini", "256k"]] },
    { id: "reka_ai", note: "Needs a key", cost: "$2 per million output tokens",
      kit: [["reka-core", "128k"], ["reka-flash", "128k"], ["reka-edge", "64k"]] },
    { id: "ibm_watsonx", mark: "ibm.com.jpg", note: "Needs a key", unavailable: "Connect cannot add IBM watsonx yet. It needs a short lived IBM Cloud token, not a key.", also: "granite", cost: "$0.60 per million output tokens",
      kit: [["granite-4-h-small", "128k"], ["granite-3.3-8b", "128k"], ["granite-vision", "128k"]] },
    { id: "liquid_ai", mark: "liquid.ai.png", note: "Needs a key", also: "lfm", cost: "$0.30 per million output tokens",
      kit: [["lfm-2-8b", "32k"], ["lfm-1.3b", "32k"]] },
    { id: "ai2", mark: "allenai.org.png", note: "Needs a key", unavailable: "Ai2 has no public address for its models.", also: "olmo tulu allen institute", cost: "$0.50 per million output tokens",
      kit: [["olmo-3-32b", "64k"], ["tulu-3-70b", "128k"]] },
    { id: "nous_research", mark: "nousresearch.com.png", note: "Needs a key", also: "hermes", cost: "$1.20 per million output tokens",
      kit: [["hermes-4-405b", "128k"], ["hermes-4-70b", "128k"]] },
    { id: "inception", note: "Needs a key", also: "mercury diffusion", cost: "$1 per million output tokens",
      kit: [["mercury-coder", "128k"], ["mercury", "128k"]] },
    { id: "upstage", note: "Needs a key", also: "solar", cost: "$0.50 per million output tokens",
      kit: [["solar-pro-2", "64k"], ["solar-mini", "32k"]] },
    { id: "aleph_alpha", mark: "aleph-alpha.com.png", note: "Needs a key", also: "pharia luminous", cost: "$4 per million output tokens",
      kit: [["pharia-1-7b", "8k"]] },
    { id: "tii", note: "Needs a key", unavailable: "TII has no public address for its models.", also: "falcon", cost: "$0.40 per million output tokens",
      kit: [["falcon-h1-34b", "256k"], ["falcon-3-10b", "32k"]] },
    { id: "baidu", note: "Needs a key", also: "ernie qianfan", cost: "$1.10 per million output tokens",
      kit: [["ernie-5.0", "128k"], ["ernie-4.5-turbo", "128k"]] },
    { id: "bytedance", note: "Needs a key", also: "doubao seed volcano", cost: "$0.80 per million output tokens",
      kit: [["doubao-seed-1.6", "256k"], ["doubao-pro", "32k"]] },
    { id: "tencent", mark: "tencent.com.png", note: "Needs a key", also: "hunyuan", cost: "$1 per million output tokens",
      kit: [["hunyuan-turbos", "256k"], ["hunyuan-large", "128k"]] },
    { id: "stepfun", note: "Needs a key", also: "step", cost: "$1.30 per million output tokens",
      kit: [["step-3", "64k"], ["step-2-16k", "16k"]] },
    { id: "01_ai", mark: "01.ai.png", note: "Needs a key", unavailable: "01.AI has closed its model service.", also: "yi lingyiwanwu", cost: "$0.90 per million output tokens",
      kit: [["yi-lightning", "16k"], ["yi-large", "32k"]] },
    ],
  },
  {
    name: "Routers and gateways",
    of: [
    { id: "openrouter", logo: "openrouter.svg", note: "Needs a key", cost: "Billed per model, at the maker's price",
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "400k"], ["gemini-3-pro", "1M"], ["grok-4", "256k"], ["deepseek-v3.2", "164k"], ["qwen3-coder", "262k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"]] },
    { id: "opencode_zen", logo: "opencode.svg", note: "Needs a key", also: "sst", cost: "Billed per token",
      kit: [["grok-code", "256k"], ["qwen3-coder", "262k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"], ["minimax-m2", "204k"], ["gpt-oss-120b", "128k"]] },
    { id: "opencode_go", logo: "opencode.svg", note: "Needs a key", also: "sst subscription", cost: "On a plan",
      plan: "OpenCode Go",
      kit: [["kimi-k3", "256k"], ["glm-5.2", "200k"], ["deepseek-v3.2", "164k"], ["minimax-m2", "204k"], ["qwen3-coder", "262k"], ["grok-code", "256k"]] },
    { id: "vercel_ai_gateway", logo: "vercel.svg", note: "Needs a key", cost: "Billed per model, at the maker's price",
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "400k"], ["gemini-3-pro", "1M"], ["grok-4", "256k"], ["llama-4-maverick", "1M"]] },
    { id: "hugging_face", logo: "huggingface.svg", note: "Needs a key", also: "hf", cost: "$0.90 per million output tokens",
      kit: [["Llama-4-Maverick", "1M"], ["Qwen3-235B", "128k"], ["DeepSeek-V3.2", "164k"], ["Mistral-Small-3.2", "128k"], ["gemma-3-27b", "128k"]] },
    { id: "github_copilot", logo: "copilot.svg", note: "Sign in", cost: "On a plan",
      plan: "GitHub Copilot",
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "128k"], ["gpt-5.1-mini", "128k"], ["gemini-3-pro", "1M"], ["o4-mini", "200k"]] },
    { id: "cloudflare_workers_ai", logo: "cloudflare.svg", note: "Needs a key", unavailable: "Connect cannot add Cloudflare Workers AI yet. Its address holds your account, and it does not list its models there.", cost: "$0.75 per million output tokens",
      kit: [["llama-4-scout", "128k"], ["qwen3-coder-30b", "256k"], ["deepseek-r1-distill-32b", "64k"], ["mistral-small-3.1", "128k"]] },
    ],
  },
  {
    name: "Clouds",
    of: [
    { id: "aws_bedrock", logo: "bedrock.svg", note: "Needs a role", unavailable: "Connect cannot add AWS Bedrock yet. It needs signed AWS requests, not a key.", also: "amazon", cost: "Billed to the AWS account",
      kit: [["claude-sonnet-4-5", "200k"], ["claude-haiku-4-5", "200k"], ["nova-pro", "300k"], ["llama4-maverick", "1M"], ["pixtral-large", "128k"]] },
    { id: "azure_ai_foundry", logo: "azureai.svg", note: "Needs a key", unavailable: "Connect cannot add Azure AI Foundry yet. Its address holds your own resource, and it takes its key in a different header.", also: "microsoft", cost: "Billed to the Azure subscription",
      kit: [["gpt-5.1", "400k"], ["gpt-5.1-mini", "400k"], ["o4-mini", "200k"], ["grok-4", "256k"], ["llama-4-maverick", "1M"], ["phi-4", "16k"]] },
    { id: "google_vertex_ai", logo: "vertexai.svg", note: "Needs a key", also: "gcp", cost: "Billed to the Google Cloud project",
      kit: [["gemini-3-pro", "1M"], ["gemini-3-flash", "1M"], ["claude-sonnet-4-5", "200k"], ["llama-4-maverick", "1M"]] },
    { id: "nvidia_nim", logo: "nvidia.svg", note: "Needs a key", cost: "$0.60 per million output tokens",
      kit: [["llama-3.3-nemotron-super-49b", "128k"], ["qwen3-coder-480b", "262k"], ["deepseek-r1", "164k"], ["llama-4-maverick", "1M"]] },
    { id: "snowflake_cortex", logo: "snowflake.svg", note: "Needs a key", unavailable: "Connect cannot add Snowflake Cortex yet. Its address holds your own Snowflake account.", cost: "Billed in Snowflake credits",
      kit: [["claude-sonnet-4-5", "200k"], ["llama4-maverick", "1M"], ["mistral-large2", "128k"]] },
    ],
  },
  {
    name: "Hosted open weights",
    of: [
    { id: "groq", logo: "groq.svg", note: "Needs a key", cost: "$0.60 per million output tokens",
      kit: [["llama-4-maverick-17b", "1M"], ["llama-4-scout-17b", "10M"], ["qwen3-32b", "128k"], ["kimi-k2-instruct", "256k"], ["gpt-oss-120b", "128k"]] },
    { id: "cerebras", logo: "cerebras.svg", note: "Needs a key", cost: "$0.85 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["qwen-3-235b-a22b", "128k"], ["qwen-3-coder-480b", "128k"], ["gpt-oss-120b", "128k"]] },
    { id: "together_ai", logo: "together.svg", note: "Needs a key", cost: "$0.88 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["Kimi-K2", "256k"], ["gpt-oss-120b", "128k"]] },
    { id: "fireworks_ai", logo: "fireworks.svg", note: "Needs a key", cost: "$0.90 per million output tokens",
      kit: [["kimi-k2-instruct", "256k"], ["qwen3-coder-480b", "262k"], ["deepseek-v3p2", "164k"], ["llama4-maverick", "1M"], ["glm-4p6", "200k"]] },
    { id: "baseten", logo: "baseten.svg", note: "Needs a key", cost: "$1.10 per million output tokens",
      kit: [["deepseek-v3.2", "164k"], ["qwen3-coder-480b", "262k"], ["gpt-oss-120b", "128k"], ["kimi-k2", "256k"]] },
    { id: "replicate", logo: "replicate.svg", note: "Needs a key", cost: "$0.95 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["deepseek-v3.2", "164k"], ["gpt-oss-120b", "128k"]] },
    { id: "deepinfra", logo: "deepinfra.svg", note: "Needs a key", cost: "$0.40 per million output tokens",
      kit: [["Qwen3-Coder-480B", "262k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["Kimi-K2", "256k"], ["GLM-4.6", "200k"]] },
    { id: "sambanova", logo: "sambanova.svg", note: "Needs a key", cost: "$0.70 per million output tokens",
      kit: [["Llama-4-Maverick-17B", "1M"], ["DeepSeek-V3.2", "164k"], ["Qwen3-32B", "128k"]] },
    { id: "nebius", logo: "nebius.svg", note: "Needs a key", cost: "$0.60 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["GLM-4.6", "200k"]] },
    { id: "novita", logo: "novita.svg", note: "Needs a key", cost: "$0.50 per million output tokens",
      kit: [["qwen3-coder-480b", "262k"], ["deepseek-v3.2", "164k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"]] },
    { id: "hyperbolic", logo: "hyperbolic.svg", note: "Needs a key", cost: "$0.40 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"]] },
    ],
  },
  {
    name: "Anywhere else",
    of: [
    { id: "custom", icon: "connections", note: "Address and key", also: "custom openai compatible",
      cost: "Whatever that address charges",
      kit: [["gpt-oss-120b", "128k"], ["qwen3-coder-30b", "256k"]] },
    ],
  },
];

export const PLACES: Place[] = SHELVES.flatMap((s) => s.of.map((p) => ({
  ...p, ...factsOf(p.id), aisle: s.name,
  icon: p.icon ?? "models",
})));

/* What the check reports and what lands on the shelf are the same number,
   because they are read from the same place. */
export const PROVIDERS = PLACES.map((p) => ({ ...p, found: (p.kit || []).length }));

/* The last door on the models catalogue, the way "Add it manually" is the last
   door on the other one. It stands under the shelves rather than on one,
   because the thing it opens is an address you know and nobody browses to. */
export const CUSTOM = PROVIDERS[PROVIDERS.length - 1]!;

/** The shelves the models catalogue draws, each with its own count. The last
 *  one is left out: it holds only the custom endpoint, which stands under the
 *  list instead. */
export const MODEL_AISLES = SHELVES.slice(0, -1).map((s) => ({ name: s.name, held: s.of.length }));
