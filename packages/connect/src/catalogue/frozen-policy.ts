import { createHash } from "node:crypto";
import type { ToolPolicy } from "../internal/catalogue/tool-policy.js";
import type { LoginBindingV1 } from "../internal/logins/login-gate.js";

/** The policy an invocation began under, frozen into its ledger row. */
interface FrozenPolicyContextV1 {
  readonly schema: "InvocationPolicyContextV1";
  readonly version: "no_toolkit" | "toolkit";
  readonly action: "allow" | "require_approval" | "block";
  readonly sourceMinimum: ToolPolicy;
  readonly policyDigest: string;
  /** Whether this invocation began through a durable agent attachment. */
  readonly attachmentBound?: boolean;
  readonly toolkitId?: string;
  readonly toolkitGeneration?: number;
  readonly matchedRuleId?: string;
  /** What the Toolkit said before the source minimum: allow means only the source minimum asked. */
  readonly toolkitAction?: "allow" | "require_approval" | "block";
  /** The project the caller was started in, by id and by the name it had then. */
  readonly projectId?: string;
  readonly projectName?: string;
  /** Why the owner's rules on this tool's input blocked or asked, in their words. */
  readonly inputReason?: string;
  /** For a use of a saved login: the login, site and method it was judged on, and its vault item when Logins was open. */
  readonly loginBinding?: LoginBindingV1;
}

export interface AttachmentPolicyV1 { readonly action: FrozenPolicyContextV1["action"]; readonly context: string; readonly refusal?: string }
export const policyContext = (value: Omit<FrozenPolicyContextV1, "policyDigest">): string => {
  const canonical = JSON.stringify(value);
  return JSON.stringify({ ...value, policyDigest: createHash("sha256").update(canonical).digest("hex") } satisfies FrozenPolicyContextV1);
};
export const noToolkitPolicyContext = policyContext({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "require_approval", sourceMinimum: "require_approval" });
export const frozenPolicyAction = (context: string): FrozenPolicyContextV1["action"] | undefined => {
  try {
    const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>;
    return parsed.schema === "InvocationPolicyContextV1" && (parsed.action === "allow" || parsed.action === "require_approval" || parsed.action === "block") ? parsed.action : undefined;
  } catch { return undefined; }
};
export const frozenPolicyDigest = (context: string): string | undefined => {
  try { const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>; return parsed.schema === "InvocationPolicyContextV1" && typeof parsed.policyDigest === "string" && /^[0-9a-f]{64}$/.test(parsed.policyDigest) ? parsed.policyDigest : undefined; } catch { return undefined; }
};
/** Older rows did not record this fact, so keep their conservative release check. */
export const frozenAttachmentBound = (context: string): boolean => {
  try {
    const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>;
    return parsed.schema !== "InvocationPolicyContextV1" || parsed.attachmentBound !== false;
  } catch { return true; }
};
/** The project a call began in, so a resumed or held call runs in it again. */
export const frozenProject = (context: string): string | undefined => {
  try { const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>; return parsed.schema === "InvocationPolicyContextV1" && typeof parsed.projectId === "string" ? parsed.projectId : undefined; } catch { return undefined; }
};
/** Why the owner's input rules asked for this call, for the approval card. */
export const frozenInputReason = (context: string): string | undefined => {
  try { const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>; return parsed.schema === "InvocationPolicyContextV1" && typeof parsed.inputReason === "string" ? parsed.inputReason : undefined; } catch { return undefined; }
};
/** The login a use of a saved login was judged on, or nothing for any other call. */
export const frozenLoginBinding = (context: string | undefined): LoginBindingV1 | undefined => {
  try { const parsed = context === undefined ? undefined : JSON.parse(context) as Partial<FrozenPolicyContextV1>; const binding = parsed?.schema === "InvocationPolicyContextV1" ? parsed.loginBinding : undefined; return typeof binding?.title === "string" && typeof binding.origin === "string" && typeof binding.method === "string" ? binding : undefined; } catch { return undefined; }
};
/** Whether only the source minimum asked: the Toolkit allowed and no input rule asked. Older rows did not record it, so they never qualify. */
export const frozenPlainAsk = (context: string): boolean => {
  try {
    const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>;
    return parsed.schema === "InvocationPolicyContextV1" && parsed.version === "toolkit" && parsed.action === "require_approval" && parsed.sourceMinimum === "require_approval" && parsed.toolkitAction === "allow" && parsed.inputReason === undefined && typeof parsed.toolkitId === "string";
  } catch { return false; }
};
/** The Toolkit a call began under, when it had one. */
export const frozenToolkit = (context: string): string | undefined => {
  try { const parsed = JSON.parse(context) as Partial<FrozenPolicyContextV1>; return parsed.schema === "InvocationPolicyContextV1" && typeof parsed.toolkitId === "string" ? parsed.toolkitId : undefined; } catch { return undefined; }
};
