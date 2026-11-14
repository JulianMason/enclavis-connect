import { LOCAL_COST } from "./ways-in";

/** Somewhere a model can come from. `kit` is what it puts on your shelf, so a
 *  place that said "11 found" can never then stand empty. */
export interface Place {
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
  wire?: "anthropic_api";
  /** The plan sign in Connect can run for it. */
  signIn?: "claude_subscription" | "codex_subscription";
  /** Why Connect cannot add it from here, in the owner's words. */
  unavailable?: string;
  /** The shelf it stands on. Written by SHELVES, never by hand. */
  aisle?: string;
  /** Two letters, for a place nobody drew a mark for. Written below. */
  letters?: string;
  kit?: Array<[name: string, context: string]>;
}

/* Everywhere a model can come from, shelf by shelf. Search covers what the
   shelves do not: a place is findable by its own name, by its address, or by
   the name of what it sells, because that is what a person types. */

/** A run of places that belong together on one shelf. The order they stand in
 *  is the order people reach: this Mac first, then the labs, then the things
 *  that carry many makers at once, then the clouds, then the houses that host
 *  open weights on their own metal. */
export const SHELVES: Array<{ name: string; of: Place[] }> = [
  {
    name: "Local",
    of: [
    { name: "Ollama", logo: "ollama.svg", note: "Local", local: true, address: "http://127.0.0.1:11434/v1", cost: LOCAL_COST,
      kit: [["llama3.1:70b", "40k"], ["qwen3-coder:30b", "128k"], ["deepseek-r1:32b", "64k"], ["nomic-embed-text", "8k"]] },
    { name: "LM Studio", logo: "lmstudio.svg", note: "Local", local: true, address: "http://127.0.0.1:1234/v1", cost: LOCAL_COST,
      kit: [["gpt-oss-20b", "128k"], ["qwen3-coder-30b", "256k"], ["gemma-3-27b", "128k"], ["phi-4", "16k"], ["mistral-small-3.2", "128k"], ["deepseek-r1-distill-14b", "64k"]] },
    { name: "llama.cpp", icon: "engine", note: "Local", local: true, address: "http://127.0.0.1:8080/v1", also: "gguf", cost: LOCAL_COST,
      kit: [["qwen3-8b.gguf", "32k"], ["llama-3.2-3b.gguf", "128k"]] },
    ],
  },
  {
    name: "Labs",
    of: [
    { name: "Anthropic", logo: "anthropic.svg", note: "Key or plan", address: "https://api.anthropic.com/v1", wire: "anthropic_api", signIn: "claude_subscription", also: "claude pro max", plan: "Claude Pro or Max",
      cost: "$15 per million output tokens",
      kit: [["claude-opus-5", "200k"], ["claude-sonnet-5", "200k"], ["claude-haiku-4.5", "200k"]] },
    { name: "OpenAI", logo: "openai.svg", note: "Key or plan", address: "https://api.openai.com/v1", signIn: "codex_subscription", also: "gpt chatgpt o series", plan: "ChatGPT Plus or Pro",
      cost: "$10 per million output tokens",
      kit: [["gpt-5.4", "128k"], ["gpt-5.4-mini", "128k"], ["text-embedding-4", "8k"]] },
    { name: "Google Gemini", logo: "gemini.svg", note: "Needs a key", address: "https://generativelanguage.googleapis.com/v1beta/openai", also: "google ai pro",
      cost: "$8 per million output tokens",
      kit: [["gemini-3-pro", "1M"], ["gemini-3-flash", "1M"]] },
    { name: "Mistral", logo: "mistral.svg", note: "Needs a key", address: "https://api.mistral.ai/v1", also: "codestral",
      cost: "$6 per million output tokens",
      kit: [["mistral-large", "128k"], ["codestral-2", "256k"]] },
    { name: "xAI", logo: "xai.svg", note: "Needs a key", address: "https://api.x.ai/v1", also: "grok", cost: "$15 per million output tokens",
      kit: [["grok-4", "256k"], ["grok-4-fast", "2M"], ["grok-code-fast-1", "256k"]] },
    { name: "DeepSeek", logo: "deepseek.svg", note: "Needs a key", address: "https://api.deepseek.com/v1", cost: "$1.68 per million output tokens",
      kit: [["deepseek-chat", "128k"], ["deepseek-reasoner", "128k"]] },
    { name: "Moonshot AI", logo: "moonshot.svg", note: "Needs a key", address: "https://api.moonshot.ai/v1", also: "kimi", cost: "$2.50 per million output tokens",
      kit: [["kimi-k2", "256k"], ["kimi-k2-turbo", "256k"], ["moonshot-v1-128k", "128k"]] },
    { name: "Z.AI", logo: "zhipu.svg", note: "Needs a key", address: "https://api.z.ai/api/paas/v4", also: "glm zhipu", cost: "$1.90 per million output tokens",
      kit: [["glm-4.6", "200k"], ["glm-4.5-air", "128k"], ["glm-4.5v", "64k"]] },
    { name: "MiniMax", logo: "minimax.svg", note: "Needs a key", address: "https://api.minimax.io/v1", cost: "$1.20 per million output tokens",
      kit: [["minimax-m2", "204k"], ["minimax-text-01", "1M"]] },
    { name: "Qwen", logo: "qwen.svg", note: "Needs a key", address: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", also: "alibaba dashscope", cost: "$1.20 per million output tokens",
      kit: [["qwen3-max", "256k"], ["qwen3-coder-plus", "1M"], ["qwen3-235b-a22b", "128k"], ["qwen-plus", "128k"], ["qwen-turbo", "1M"]] },
    { name: "Cohere", logo: "cohere.svg", note: "Needs a key", address: "https://api.cohere.ai/compatibility/v1", also: "command", cost: "$2.50 per million output tokens",
      kit: [["command-a", "256k"], ["command-r-plus", "128k"], ["command-r7b", "128k"], ["embed-v4", "128k"]] },
    { name: "Perplexity", logo: "perplexity.svg", note: "Needs a key", address: "https://api.perplexity.ai", unavailable: "Connect cannot add Perplexity yet. It lists its models and answers at two different addresses.", also: "sonar", cost: "$1 per million output tokens",
      kit: [["sonar", "128k"], ["sonar-pro", "200k"], ["sonar-reasoning-pro", "128k"]] },
    { name: "Meta", note: "Needs a key", address: "https://api.llama.com/compat/v1", also: "llama", cost: "$0.60 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["llama-4-scout", "10M"], ["llama-3.3-70b", "128k"]] },
    { name: "Writer", mark: "writer.com.jpg", note: "Needs a key", address: "https://api.writer.com/v1", also: "palmyra", cost: "$8 per million output tokens",
      kit: [["palmyra-x5", "1M"], ["palmyra-x4", "128k"], ["palmyra-med", "32k"]] },
    { name: "AI21 Labs", mark: "ai21.com.jpg", note: "Needs a key", address: "https://api.ai21.com/studio/v1", also: "jamba", cost: "$3.50 per million output tokens",
      kit: [["jamba-large", "256k"], ["jamba-mini", "256k"]] },
    { name: "Reka AI", note: "Needs a key", address: "https://api.reka.ai/v1", cost: "$2 per million output tokens",
      kit: [["reka-core", "128k"], ["reka-flash", "128k"], ["reka-edge", "64k"]] },
    { name: "IBM watsonx", mark: "ibm.com.jpg", note: "Needs a key", address: "https://us-south.ml.cloud.ibm.com/ml/v1", unavailable: "Connect cannot add IBM watsonx yet. It needs a short lived IBM Cloud token, not a key.", also: "granite", cost: "$0.60 per million output tokens",
      kit: [["granite-4-h-small", "128k"], ["granite-3.3-8b", "128k"], ["granite-vision", "128k"]] },
    { name: "Liquid AI", mark: "liquid.ai.png", note: "Needs a key", address: "https://inference-1.liquid.ai/v1", also: "lfm", cost: "$0.30 per million output tokens",
      kit: [["lfm-2-8b", "32k"], ["lfm-1.3b", "32k"]] },
    { name: "Ai2", mark: "allenai.org.png", note: "Needs a key", address: "https://api.allenai.org/v1", unavailable: "Ai2 has no public address for its models.", also: "olmo tulu allen institute", cost: "$0.50 per million output tokens",
      kit: [["olmo-3-32b", "64k"], ["tulu-3-70b", "128k"]] },
    { name: "Nous Research", mark: "nousresearch.com.png", note: "Needs a key", address: "https://inference-api.nousresearch.com/v1", also: "hermes", cost: "$1.20 per million output tokens",
      kit: [["hermes-4-405b", "128k"], ["hermes-4-70b", "128k"]] },
    { name: "Inception", note: "Needs a key", address: "https://api.inceptionlabs.ai/v1", also: "mercury diffusion", cost: "$1 per million output tokens",
      kit: [["mercury-coder", "128k"], ["mercury", "128k"]] },
    { name: "Upstage", note: "Needs a key", address: "https://api.upstage.ai/v1", also: "solar", cost: "$0.50 per million output tokens",
      kit: [["solar-pro-2", "64k"], ["solar-mini", "32k"]] },
    { name: "Aleph Alpha", mark: "aleph-alpha.com.svg", note: "Needs a key", address: "https://api.aleph-alpha.com/v1", also: "pharia luminous", cost: "$4 per million output tokens",
      kit: [["pharia-1-7b", "8k"]] },
    { name: "TII", note: "Needs a key", address: "https://api.falconllm.tii.ae/v1", unavailable: "TII has no public address for its models.", also: "falcon", cost: "$0.40 per million output tokens",
      kit: [["falcon-h1-34b", "256k"], ["falcon-3-10b", "32k"]] },
    { name: "Baidu", note: "Needs a key", address: "https://qianfan.baidubce.com/v2", also: "ernie qianfan", cost: "$1.10 per million output tokens",
      kit: [["ernie-5.0", "128k"], ["ernie-4.5-turbo", "128k"]] },
    { name: "ByteDance", note: "Needs a key", address: "https://ark.cn-beijing.volces.com/api/v3", also: "doubao seed volcano", cost: "$0.80 per million output tokens",
      kit: [["doubao-seed-1.6", "256k"], ["doubao-pro", "32k"]] },
    { name: "Tencent", mark: "tencent.com.png", note: "Needs a key", address: "https://api.hunyuan.cloud.tencent.com/v1", also: "hunyuan", cost: "$1 per million output tokens",
      kit: [["hunyuan-turbos", "256k"], ["hunyuan-large", "128k"]] },
    { name: "StepFun", mark: "stepfun.com.svg", note: "Needs a key", address: "https://api.stepfun.com/v1", also: "step", cost: "$1.30 per million output tokens",
      kit: [["step-3", "64k"], ["step-2-16k", "16k"]] },
    { name: "01.AI", mark: "01.ai.png", note: "Needs a key", address: "https://api.lingyiwanwu.com/v1", unavailable: "01.AI has closed its model service.", also: "yi lingyiwanwu", cost: "$0.90 per million output tokens",
      kit: [["yi-lightning", "16k"], ["yi-large", "32k"]] },
    ],
  },
  {
    name: "Routers and gateways",
    of: [
    { name: "OpenRouter", logo: "openrouter.svg", note: "Needs a key", address: "https://openrouter.ai/api/v1", cost: "Billed per model, at the maker's price",
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "400k"], ["gemini-3-pro", "1M"], ["grok-4", "256k"], ["deepseek-v3.2", "164k"], ["qwen3-coder", "262k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"]] },
    { name: "OpenCode Zen", logo: "opencode.svg", note: "Needs a key", address: "https://opencode.ai/zen/v1", also: "sst", cost: "Billed per token",
      kit: [["grok-code", "256k"], ["qwen3-coder", "262k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"], ["minimax-m2", "204k"], ["gpt-oss-120b", "128k"]] },
    { name: "OpenCode Go", logo: "opencode.svg", note: "Needs a key", address: "https://opencode.ai/zen/go/v1", also: "sst subscription", cost: "On a plan",
      plan: "OpenCode Go",
      kit: [["kimi-k3", "256k"], ["glm-5.2", "200k"], ["deepseek-v3.2", "164k"], ["minimax-m2", "204k"], ["qwen3-coder", "262k"], ["grok-code", "256k"]] },
    { name: "Vercel AI Gateway", logo: "vercel.svg", note: "Needs a key", address: "https://ai-gateway.vercel.sh/v1", cost: "Billed per model, at the maker's price",
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "400k"], ["gemini-3-pro", "1M"], ["grok-4", "256k"], ["llama-4-maverick", "1M"]] },
    { name: "Hugging Face", logo: "huggingface.svg", note: "Needs a key", address: "https://router.huggingface.co/v1", also: "hf", cost: "$0.90 per million output tokens",
      kit: [["Llama-4-Maverick", "1M"], ["Qwen3-235B", "128k"], ["DeepSeek-V3.2", "164k"], ["Mistral-Small-3.2", "128k"], ["gemma-3-27b", "128k"]] },
    { name: "GitHub Copilot", logo: "copilot.svg", note: "Sign in", address: "https://api.githubcopilot.com", unavailable: "Connect cannot sign in to GitHub Copilot yet.", cost: "On a plan",
      plan: "GitHub Copilot", noKey: true,
      kit: [["claude-sonnet-4.5", "200k"], ["gpt-5.1", "128k"], ["gpt-5.1-mini", "128k"], ["gemini-3-pro", "1M"], ["o4-mini", "200k"]] },
    { name: "Cloudflare Workers AI", logo: "cloudflare.svg", note: "Needs a key", address: "https://api.cloudflare.com/client/v4", unavailable: "Connect cannot add Cloudflare Workers AI yet. Its address holds your account, and it does not list its models there.", cost: "$0.75 per million output tokens",
      kit: [["llama-4-scout", "128k"], ["qwen3-coder-30b", "256k"], ["deepseek-r1-distill-32b", "64k"], ["mistral-small-3.1", "128k"]] },
    ],
  },
  {
    name: "Clouds",
    of: [
    { name: "AWS Bedrock", logo: "bedrock.svg", note: "Needs a role", address: "https://bedrock-runtime.eu-west-1.amazonaws.com", unavailable: "Connect cannot add AWS Bedrock yet. It needs signed AWS requests, not a key.", also: "amazon", cost: "Billed to the AWS account",
      kit: [["claude-sonnet-4-5", "200k"], ["claude-haiku-4-5", "200k"], ["nova-pro", "300k"], ["llama4-maverick", "1M"], ["pixtral-large", "128k"]] },
    { name: "Azure AI Foundry", logo: "azureai.svg", note: "Needs a key", address: "https://eu.services.ai.azure.com", unavailable: "Connect cannot add Azure AI Foundry yet. Its address holds your own resource, and it takes its key in a different header.", also: "microsoft", cost: "Billed to the Azure subscription",
      kit: [["gpt-5.1", "400k"], ["gpt-5.1-mini", "400k"], ["o4-mini", "200k"], ["grok-4", "256k"], ["llama-4-maverick", "1M"], ["phi-4", "16k"]] },
    { name: "Google Vertex AI", logo: "vertexai.svg", note: "Needs a role", address: "https://aiplatform.googleapis.com", unavailable: "Connect cannot add Google Vertex AI from here yet. It needs a Google Cloud sign in for your project.", also: "gcp", cost: "Billed to the Google Cloud project",
      kit: [["gemini-3-pro", "1M"], ["gemini-3-flash", "1M"], ["claude-sonnet-4-5", "200k"], ["llama-4-maverick", "1M"]] },
    { name: "NVIDIA NIM", logo: "nvidia.svg", note: "Needs a key", address: "https://integrate.api.nvidia.com/v1", cost: "$0.60 per million output tokens",
      kit: [["llama-3.3-nemotron-super-49b", "128k"], ["qwen3-coder-480b", "262k"], ["deepseek-r1", "164k"], ["llama-4-maverick", "1M"]] },
    { name: "Snowflake Cortex", logo: "snowflake.svg", note: "Needs a key", address: "https://enclavis.snowflakecomputing.com", unavailable: "Connect cannot add Snowflake Cortex yet. Its address holds your own Snowflake account.", cost: "Billed in Snowflake credits",
      kit: [["claude-sonnet-4-5", "200k"], ["llama4-maverick", "1M"], ["mistral-large2", "128k"]] },
    ],
  },
  {
    name: "Hosted open weights",
    of: [
    { name: "Groq", logo: "groq.svg", note: "Needs a key", address: "https://api.groq.com/openai/v1", cost: "$0.60 per million output tokens",
      kit: [["llama-4-maverick-17b", "1M"], ["llama-4-scout-17b", "10M"], ["qwen3-32b", "128k"], ["kimi-k2-instruct", "256k"], ["gpt-oss-120b", "128k"]] },
    { name: "Cerebras", logo: "cerebras.svg", note: "Needs a key", address: "https://api.cerebras.ai/v1", cost: "$0.85 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["qwen-3-235b-a22b", "128k"], ["qwen-3-coder-480b", "128k"], ["gpt-oss-120b", "128k"]] },
    { name: "Together AI", logo: "together.svg", note: "Needs a key", address: "https://api.together.xyz/v1", cost: "$0.88 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["Kimi-K2", "256k"], ["gpt-oss-120b", "128k"]] },
    { name: "Fireworks AI", logo: "fireworks.svg", note: "Needs a key", address: "https://api.fireworks.ai/inference/v1", cost: "$0.90 per million output tokens",
      kit: [["kimi-k2-instruct", "256k"], ["qwen3-coder-480b", "262k"], ["deepseek-v3p2", "164k"], ["llama4-maverick", "1M"], ["glm-4p6", "200k"]] },
    { name: "Baseten", logo: "baseten.svg", note: "Needs a key", address: "https://inference.baseten.co/v1", cost: "$1.10 per million output tokens",
      kit: [["deepseek-v3.2", "164k"], ["qwen3-coder-480b", "262k"], ["gpt-oss-120b", "128k"], ["kimi-k2", "256k"]] },
    { name: "Replicate", logo: "replicate.svg", note: "Needs a key", address: "https://api.replicate.com/v1", cost: "$0.95 per million output tokens",
      kit: [["llama-4-maverick", "1M"], ["deepseek-v3.2", "164k"], ["gpt-oss-120b", "128k"]] },
    { name: "DeepInfra", logo: "deepinfra.svg", note: "Needs a key", address: "https://api.deepinfra.com/v1/openai", cost: "$0.40 per million output tokens",
      kit: [["Qwen3-Coder-480B", "262k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["Kimi-K2", "256k"], ["GLM-4.6", "200k"]] },
    { name: "SambaNova", logo: "sambanova.svg", note: "Needs a key", address: "https://api.sambanova.ai/v1", cost: "$0.70 per million output tokens",
      kit: [["Llama-4-Maverick-17B", "1M"], ["DeepSeek-V3.2", "164k"], ["Qwen3-32B", "128k"]] },
    { name: "Nebius", logo: "nebius.svg", note: "Needs a key", address: "https://api.studio.nebius.com/v1", cost: "$0.60 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"], ["GLM-4.6", "200k"]] },
    { name: "Novita", logo: "novita.svg", note: "Needs a key", address: "https://api.novita.ai/openai", cost: "$0.50 per million output tokens",
      kit: [["qwen3-coder-480b", "262k"], ["deepseek-v3.2", "164k"], ["kimi-k2", "256k"], ["glm-4.6", "200k"]] },
    { name: "Hyperbolic", logo: "hyperbolic.svg", note: "Needs a key", address: "https://api.hyperbolic.xyz/v1", cost: "$0.40 per million output tokens",
      kit: [["Qwen3-235B-A22B", "128k"], ["DeepSeek-V3.2", "164k"], ["Llama-4-Maverick", "1M"]] },
    ],
  },
  {
    name: "Anywhere else",
    of: [
    { name: "Any OpenAI compatible endpoint", icon: "connections", note: "Address and key", open: true, also: "custom openai compatible",
      cost: "Whatever that address charges",
      kit: [["gpt-oss-120b", "128k"], ["qwen3-coder-30b", "256k"]] },
    ],
  },
];

/* A place nobody drew a mark for wears two letters of its own name, the way
   the service catalogue does for the thousands of rows with no logo file. The
   letters are read off the name here rather than typed beside it, so adding a
   lab is one line and never a line and a picture. */
const letterFace = (name: string): string =>
  name.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase();

export const PLACES: Place[] = SHELVES.flatMap((s) => s.of.map((p) => ({
  ...p, aisle: s.name,
  ...(p.logo || p.mark || p.icon ? {} : { letters: letterFace(p.name) }),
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
