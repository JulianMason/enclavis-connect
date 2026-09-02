import * as AjvModule from "ajv/dist/2020.js";
import type { AgentCommandV1, ConnectionCommandV1, ConnectionCredentialInputV1, OwnerDecisionV1, PackageCommandV1, ToolkitCommandV1 } from "../../contracts/types.js";
import { parseAgentCommand } from "./agent-commands.js";
import { parseConnectionCommand, type CommandResponse } from "./connection-commands.js";
import { parsePackageCommand } from "./package-commands.js";
import { parsePackageRecipeReference } from "./package-recipe-commands.js";
import { parseToolkitCommand } from "./toolkit-commands.js";
import { parseProductState, ProductStateConflictError, ProductStateValidationError, type ProductState, type ProductStateV1 } from "./product-state.js";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText } from "../agents/wire-value.js";

export type ProductControlEffectV1 = "owner.query" | "owner.command" | "presentation.intent";
export type ProductControlOperationV1 = "discover" | "describe" | "query" | "validate" | "prepare" | "commit" | "present";
export type ProductControlDescriptorV1 = { readonly actionId: string; readonly version: 1; readonly effect: ProductControlEffectV1; readonly owner: string; readonly legalOperations: readonly ProductControlOperationV1[]; readonly inputContract: string; readonly privacy: "public" | "sensitive"; readonly readiness: "required" | "optional"; readonly path?: string };
export type ProductControlEnvelopeV1 = { readonly schema: "connect.control.v1"; readonly operation: ProductControlOperationV1; readonly actionId?: string; readonly input?: ProductControlActionV1 };
type ProductStateReadV1 = { kind: "product_state_get"; authority?: string };
type ProductStatePatchV1 = { kind: "product_state_patch"; state: ProductStateV1; authority?: string; expectedGeneration?: number };
type ProductStateClearV1 = { kind: "product_state_clear"; authority?: string; expectedGeneration?: number };
type ProductStateWriteV1 = ProductStatePatchV1 | ProductStateClearV1;
type OwnerConfirmationV1 = { readonly kind: "confirmation"; readonly planId: string; readonly planDigest: string; readonly decision: OwnerDecisionV1; recoveryChoice?: "complete_original_generation" | "rollback_original_generation" };
type ProductControlActionV1 = ConnectionCommandV1 | AgentCommandV1 | ToolkitCommandV1 | PackageCommandV1 | { readonly kind: "package_recipe"; readonly packageId: string; readonly revision: number; readonly contributionId: string; readonly credential: ConnectionCredentialInputV1 } | ProductStateReadV1 | ProductStateWriteV1 | OwnerConfirmationV1;

const descriptors: readonly ProductControlDescriptorV1[] = [
  { actionId: "product_state.get", version: 1, effect: "owner.query", owner: "ProductState", legalOperations: ["query"], inputContract: "ProductStateQueryV1", privacy: "public", readiness: "required" },
  { actionId: "product_state.patch", version: 1, effect: "owner.command", owner: "ProductState", legalOperations: ["commit"], inputContract: "ProductStatePatchV1", privacy: "public", readiness: "required" },
  { actionId: "product_state.clear", version: 1, effect: "owner.command", owner: "ProductState", legalOperations: ["commit"], inputContract: "ProductStateClearV1", privacy: "public", readiness: "required" },
  { actionId: "connections.add", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", path: "/connections" },
  { actionId: "connections.add_tool_source", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", path: "/connections" },
  { actionId: "connections.disconnect", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "required", path: "/connections" },
  { actionId: "connections.select_model", version: 1, effect: "owner.command", owner: "Connections", legalOperations: ["prepare", "commit"], inputContract: "ConnectionCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", path: "/connections" },
  { actionId: "agents.attach", version: 1, effect: "owner.command", owner: "AgentAccess", legalOperations: ["prepare", "commit"], inputContract: "AgentCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "required", path: "/agents" },
  { actionId: "toolkits.configure", version: 1, effect: "owner.command", owner: "Toolkits", legalOperations: ["prepare", "commit"], inputContract: "ToolkitCommandV1|OwnerConfirmationV1", privacy: "public", readiness: "optional", path: "/toolkits" },
  { actionId: "packages.install", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["prepare", "commit"], inputContract: "PackageCommandV1|OwnerConfirmationV1", privacy: "sensitive", readiness: "optional", path: "/packages" },
  { actionId: "packages.recipe", version: 1, effect: "owner.command", owner: "Packages", legalOperations: ["prepare"], inputContract: "PackageRecipeReferenceV1", privacy: "sensitive", readiness: "optional", path: "/package-recipes" },
];
export const PRODUCT_CONTROL_DESCRIPTORS = descriptors;

type ControlWire = { readonly schema?: WireValue; readonly operation?: WireValue; readonly actionId?: WireValue; readonly input?: WireValue };
type AjvSchema = { readonly type?: string; readonly required?: readonly string[]; readonly additionalProperties?: boolean; readonly properties?: Readonly<{ [key: string]: AjvSchema }>; readonly const?: string; readonly enum?: readonly string[]; readonly pattern?: string };
type AjvValidator = (value: WireObject) => boolean;
type Ajv = { compile(schema: AjvSchema): AjvValidator };
const ajv: Ajv = new AjvModule.Ajv2020({ allErrors: false, strict: false });
const envelopeValidator = ajv.compile({ type: "object", required: ["schema", "operation"], additionalProperties: false, properties: { schema: { const: "connect.control.v1" }, operation: { enum: ["discover", "describe", "query", "validate", "prepare", "commit", "present"] }, actionId: { type: "string", pattern: "^[a-z][a-z0-9_.-]{1,127}$" }, input: { type: "object" } } });
const controlOperation = (value: WireValue | undefined): ProductControlOperationV1 | undefined => value === "discover" || value === "describe" || value === "query" || value === "validate" || value === "prepare" || value === "commit" || value === "present" ? value : undefined;
const wire = (value: WireObject): ControlWire | undefined => {
  if (!envelopeValidator(value)) return undefined;
  // SAFETY: the AJV schema above establishes the envelope's exact fields and value types.
  return value as ControlWire;
};
const object = (value: WireValue | undefined): WireObject | undefined => isWireObject(value) ? value : undefined;
const confirmation = (value: WireValue | undefined): OwnerConfirmationV1 | undefined => {
  const item = object(value);
  if (item === undefined || !isWireText(item.planId) || !isWireText(item.planDigest) || !/^[a-f0-9]{64}$/.test(item.planDigest) || (item.decision !== "approve" && item.decision !== "deny") || (item.recoveryChoice !== undefined && item.recoveryChoice !== "complete_original_generation" && item.recoveryChoice !== "rollback_original_generation")) return undefined;
  const result: OwnerConfirmationV1 = { kind: "confirmation", planId: item.planId, planDigest: item.planDigest, decision: item.decision };
  if (item.recoveryChoice !== undefined) result.recoveryChoice = item.recoveryChoice;
  return result;
};
const stateAuthority = (item: WireObject): string | undefined => item.authority === undefined ? undefined : isWireText(item.authority) && /^[A-Za-z0-9_-]{1,128}$/.test(item.authority) ? item.authority : undefined;
const action = (id: string, operation: ProductControlOperationV1, value: WireValue | undefined): ProductControlActionV1 | undefined => {
  if (operation === "commit") return confirmation(value);
  if (id === "product_state.get") { const item = object(value); const authority = item === undefined ? undefined : stateAuthority(item); if (item === undefined || (item.authority !== undefined && authority === undefined)) return undefined; const result: ProductStateReadV1 = { kind: "product_state_get" }; if (authority !== undefined) result.authority = authority; return result; }
  if (id === "product_state.patch" || id === "product_state.clear") {
    const item = object(value); if (item === undefined) return undefined;
    const authority = stateAuthority(item); const expected = item.expectedGeneration;
    if ((item.authority !== undefined && authority === undefined) || (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 0))) return undefined;
    if (id === "product_state.clear") { if (!Object.keys(item).every((key) => ["authority", "expectedGeneration"].includes(key))) return undefined; const result: ProductStateClearV1 = { kind: "product_state_clear" }; if (authority !== undefined) result.authority = authority; if (expected !== undefined) result.expectedGeneration = Number(expected); return result; }
    const state = parseProductState(item.state); if (!Object.keys(item).every((key) => ["state", "authority", "expectedGeneration"].includes(key)) || state === undefined) return undefined; const result: ProductStatePatchV1 = { kind: "product_state_patch", state }; if (authority !== undefined) result.authority = authority; if (expected !== undefined) result.expectedGeneration = Number(expected); return result;
  }
  if (id === "connections.add" || id === "connections.add_tool_source" || id === "connections.disconnect" || id === "connections.select_model") return parseConnectionCommand(value);
  if (id === "agents.attach") return parseAgentCommand(value);
  if (id === "toolkits.configure") return parseToolkitCommand(value);
  if (id === "packages.install") return parsePackageCommand(value);
  if (id === "packages.recipe") { const parsed = parsePackageRecipeReference(JSON.stringify(value)); if (parsed === undefined) return undefined; return { kind: "package_recipe", packageId: parsed.reference.packageId, revision: parsed.reference.revision, contributionId: parsed.reference.contributionId, credential: parsed.credential }; }
  return undefined;
};
const error = (status: number, code: string): CommandResponse => ({ status, body: JSON.stringify({ error: code }) });
export const dispatchProductControl = async (raw: WireObject, execute: (path: string, body: string) => Promise<CommandResponse | undefined>, productState?: ProductState, available: (owner: string) => boolean = (owner) => owner === "ProductState" ? productState !== undefined : true): Promise<CommandResponse> => {
  const parsed = wire(raw); if (parsed === undefined) return error(400, "invalid_control_envelope");
  const operation = controlOperation(parsed.operation); if (operation === undefined) return error(400, "invalid_control_envelope");
  if (operation === "discover") return { status: 200, body: JSON.stringify({ schema: "ProductControlDiscoveryV1", contract: "connect.control.v1", descriptors: descriptors.filter((item) => available(item.owner)) }) };
  if (!isWireText(parsed.actionId)) return error(400, "unknown_action");
  const descriptor = descriptors.find((item) => item.actionId === parsed.actionId); if (descriptor === undefined) return error(404, "unknown_action");
  if (!available(descriptor.owner)) return error(503, "owner_unavailable");
  if (operation === "describe") return { status: 200, body: JSON.stringify(descriptor) };
  if (!descriptor.legalOperations.includes(operation)) return error(400, "unsupported_control_operation");
  const typed = action(descriptor.actionId, operation, parsed.input); if (typed === undefined) return error(400, "invalid_control_input");
  if (typed.kind === "product_state_get") {
    try { return { status: 200, body: JSON.stringify(productState!.get(typed.authority)) }; } catch (cause) { return error(cause instanceof ProductStateValidationError ? 400 : 503, cause instanceof ProductStateValidationError ? cause.code : "product_state_unavailable"); }
  }
  if (typed.kind === "product_state_patch" || typed.kind === "product_state_clear") {
    try { const result = typed.kind === "product_state_clear" ? productState!.clear(typed.authority, typed.expectedGeneration) : productState!.patch(typed.state, typed.authority, typed.expectedGeneration); return { status: 200, body: JSON.stringify(result) }; } catch (cause) { return error(cause instanceof ProductStateConflictError ? 409 : cause instanceof ProductStateValidationError ? 400 : 503, cause instanceof ProductStateConflictError ? cause.code : cause instanceof ProductStateValidationError ? cause.code : "product_state_unavailable"); }
  }
  if (typed.kind === "package_recipe") return (await execute("/package-recipes/prepare", JSON.stringify({ packageId: typed.packageId, revision: typed.revision, contributionId: typed.contributionId, credential: typed.credential }))) ?? error(404, "not_found");
  return (await execute(`${descriptor.path}/${operation === "prepare" ? "prepare" : "apply"}`, JSON.stringify(typed))) ?? error(404, "not_found");
};
