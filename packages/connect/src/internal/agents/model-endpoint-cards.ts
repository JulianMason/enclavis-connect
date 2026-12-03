/** One model Connect lists: its id, the name shown for it and who serves it. */
export interface ModelCardRow { readonly id: string; readonly label: string; readonly owner: string }

// Connect has no capability data from its providers, so this one rule says which models read
// images, for every harness Connect describes its models to. Models known to read only text say
// so; every other model takes images, and a provider that refuses one answers the harness in words.
const textOnlyModel = /deepseek|glm-|gpt-3\.5|gpt-oss|o[13]-mini|qwen[\d.]*-coder|qwen2\.5|llama-?3|mistral(?![-_]?(?:small|medium|large))|\bphi-?\d|(?<!pali)gemma(?![-_]?3)|gemma-?3\D*\b(?:270m|1b)\b|minimax-m|grok-code|codestral/;
const visionVariant = /vision|-vl|\dvl|llava|multimodal|ocr|\dv\b/;
export const takesImages = (modelId: string): boolean => {
  const id = modelId.toLowerCase();
  return !textOnlyModel.test(id) || visionVariant.test(id);
};
/** What a model reads, as Codex, Pi and OpenClaw name it. */
export const modelInputs = (modelId: string): string[] => takesImages(modelId) ? ["text", "image"] : ["text"];
/** The fields OpenCode and Kilo read to send a model images. */
export const openCodeImageModel = { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } };

const reasoningLevels = [
  { effort: "low", description: "Faster responses with lighter reasoning." },
  { effort: "medium", description: "Balanced speed and reasoning." },
  { effort: "high", description: "More reasoning for complex work." },
];
const codexCardDefaults = {
  apply_patch_tool_type: "freeform",
  web_search_tool_type: "text_and_image",
  supports_image_detail_original: false,
  tool_mode: "conductor_only",
  multi_agent_version: "v1",
  include_skills_usage_instructions: false,
  auto_review_model_override: null,
  auto_compact_token_limit: null,
  comp_hash: "connect",
  base_instructions: "You are Codex operating through Enclavis Connect.",
  availability_nux: null,
  upgrade: null,
  experimental_supported_tools: [],
  available_in_plans: [],
  default_service_tier: null,
  additional_speed_tiers: [],
};

/**
 * One entry per model id. Two sign ins of one provider serve the same ids, and
 * Codex refuses a whole list that names one twice; a call by that id is routed
 * to one sign in by the model route, not by the list.
 */
export const uniqueModels = <Row extends { readonly id: string }>(rows: readonly Row[]): readonly Row[] => {
  const seen = new Set<string>();
  return rows.filter((row) => row.id.trim().length > 0 && !seen.has(row.id) && seen.add(row.id) !== undefined);
};

/**
 * Native Codex accepts the OpenAI list envelope, but its provider
 * catalogue uses a compact model card. These are presentation defaults
 * for Connect's existing operation keys; they do not change upstream
 * routing or advertise a second model identity.
 */
export const modelCards = (rows: readonly ModelCardRow[]) => uniqueModels(rows).map((row, priority) => ({
  ...codexCardDefaults,
  id: row.id,
  slug: row.id,
  object: "model",
  owned_by: row.owner,
  display_name: row.label,
  description: "Available through Enclavis Connect.",
  default_reasoning_level: "medium",
  supported_reasoning_levels: reasoningLevels,
  service_tiers: [],
  prefer_websockets: false,
  support_verbosity: true,
  default_verbosity: "low",
  input_modalities: modelInputs(row.id),
  truncation_policy: { mode: "tokens", limit: 10_000 },
  supports_parallel_tool_calls: true,
  use_responses_lite: false,
  context_window: 272_000,
  max_context_window: 272_000,
  reasoning_summary_format: "experimental",
  default_reasoning_summary: "none",
  shell_type: "shell_command",
  visibility: "list",
  minimal_client_version: "0.124.0",
  supported_in_api: true,
  supports_search_tool: false,
  supports_reasoning_summary_parameter: true,
  supports_reasoning_summaries: true,
  priority: priority + 1,
}));
