import type { ModelWireProfile } from "../../contracts/types.js";

/** Decodes the closed model wire profile at the untrusted command boundary. */
export const parseModelWireProfile = (value: string): ModelWireProfile | undefined =>
  value === "openai_compatible" || value === "anthropic_api" || value === "gemini_api" ? value : undefined;
