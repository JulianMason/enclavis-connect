import type { PackageCommandV1, PackagePlanV1, PackageResultV1 } from "../../contracts/types.js";
import { isAbsolute } from "node:path";
import type { Packages } from "../../packages/index.js";
import type { PackageSourceSearchResultV1, PackageSourceSearchV1 } from "../../packages/index.js";
import { PublishedIntegrationSourceUnavailableError } from "../../packages/published-integration-source.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { CommandResponse } from "./connection-commands.js";

interface PackageSourceWire { readonly kind?: string; readonly rootPath?: string; readonly locator?: string; readonly descriptorPath?: string; readonly capabilityId?: string; readonly domain?: string; readonly surfaceSlug?: string; readonly expectedDigest?: string; readonly descriptor?: object; readonly descriptorDigest?: string; readonly manifest?: unknown; readonly unsupported?: unknown }
interface PackageWireObject { readonly kind?: string; readonly source?: PackageSourceWire; readonly label?: string; readonly license?: string; readonly desiredState?: string; readonly packageId?: string; readonly revision?: number; readonly targetAttachmentId?: string; readonly targetAttachmentGeneration?: number; readonly agentIds?: unknown; readonly agentId?: unknown; readonly planId?: string; readonly planDigest?: string; readonly decision?: "approve" | "deny"; readonly recoveryChoice?: "complete_original_generation" | "rollback_original_generation"; readonly manifest?: unknown; readonly unsupported?: unknown }

type PackageCommandResponse = PackagePlanV1 | PackageResultV1 | { readonly error: string };
const json = (status: number, value: PackageCommandResponse): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const invalid = (error: string): CommandResponse => json(400, { error });
const text = (value: string | undefined): value is string => value !== undefined && value.length > 0;
const sourceKeys = (source: PackageSourceWire, allowed: readonly string[]): boolean => Object.keys(source).every((key) => allowed.includes(key));
const parsed = (raw: string): PackageWireObject | undefined => {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || Array.isArray(value) || Object(value) !== value) return undefined;
    // SAFETY: JSON primitives and arrays are rejected above; the remaining
    // object is validated field-by-field by the command parser below.
    return value as PackageWireObject;
  } catch { return undefined; }
};

export const parsePackageCommand = (input: unknown): PackageCommandV1 | undefined => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as PackageWireObject;
  if (value === undefined || !text(value.kind) || value.manifest !== undefined || value.unsupported !== undefined) return undefined;
  if (value.kind === "install") {
    if (value.source === undefined || !text(value.label) || !text(value.license) || (value.desiredState !== "enabled" && value.desiredState !== "disabled")) return undefined;
    if (value.source.kind === "generated_descriptor" && text(value.source.capabilityId) && value.source.locator === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined) return { kind: "install", source: { kind: "generated_descriptor", capabilityId: value.source.capabilityId }, label: value.label, license: value.license, desiredState: value.desiredState };
    if (value.source.kind === "integrations_surface" && sourceKeys(value.source, ["kind", "domain", "surfaceSlug", "expectedDigest"]) && text(value.source.domain) && text(value.source.surfaceSlug) && typeof value.source.expectedDigest === "string" && /^[a-f0-9]{64}$/.test(value.source.expectedDigest)) return { kind: "install", source: { kind: "integrations_surface", domain: value.source.domain, surfaceSlug: value.source.surfaceSlug, expectedDigest: value.source.expectedDigest }, label: value.label, license: value.license, desiredState: value.desiredState };
    if (value.source.kind === "claude_plugin_directory" && text(value.source.rootPath) && isAbsolute(value.source.rootPath) && text(value.source.locator) && value.source.locator.startsWith("file://") && value.source.capabilityId === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined && value.source.manifest === undefined && value.source.unsupported === undefined) return { kind: "install", source: { kind: "claude_plugin_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license, desiredState: value.desiredState };
    if (value.source.kind === "codex_plugin_directory" && text(value.source.rootPath) && isAbsolute(value.source.rootPath) && text(value.source.locator) && value.source.locator.startsWith("file://")) return { kind: "install", source: { kind: "codex_plugin_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license, desiredState: value.desiredState };
    if (value.source.kind === "external_descriptor" && text(value.source.descriptorPath) && isAbsolute(value.source.descriptorPath) && value.source.rootPath === undefined && value.source.locator === undefined && value.source.capabilityId === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined && value.source.manifest === undefined && value.source.unsupported === undefined) return { kind: "install", source: { kind: "external_descriptor", descriptorPath: value.source.descriptorPath }, label: value.label, license: value.license, desiredState: value.desiredState };
    if (value.source.kind !== "local_directory" || !text(value.source.rootPath) || !text(value.source.locator)) return undefined;
    return { kind: "install", source: { kind: "local_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license, desiredState: value.desiredState };
  }
  if (value.kind === "update") {
    if (value.source?.kind === "generated_descriptor" && text(value.source.capabilityId) && value.source.locator === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && text(value.label) && text(value.license)) return { kind: "update", packageId: value.packageId, revision: value.revision, source: { kind: "generated_descriptor", capabilityId: value.source.capabilityId }, label: value.label, license: value.license };
    if (value.source?.kind === "integrations_surface" && sourceKeys(value.source, ["kind", "domain", "surfaceSlug", "expectedDigest"]) && text(value.source.domain) && text(value.source.surfaceSlug) && typeof value.source.expectedDigest === "string" && /^[a-f0-9]{64}$/.test(value.source.expectedDigest) && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && text(value.label) && text(value.license)) return { kind: "update", packageId: value.packageId, revision: value.revision, source: { kind: "integrations_surface", domain: value.source.domain, surfaceSlug: value.source.surfaceSlug, expectedDigest: value.source.expectedDigest }, label: value.label, license: value.license };
    if (value.source?.kind === "claude_plugin_directory" && text(value.source.rootPath) && isAbsolute(value.source.rootPath) && text(value.source.locator) && value.source.locator.startsWith("file://") && value.source.capabilityId === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined && value.source.manifest === undefined && value.source.unsupported === undefined && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && text(value.label) && text(value.license)) return { kind: "update", packageId: value.packageId, revision: value.revision, source: { kind: "claude_plugin_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license };
    if (value.source?.kind === "external_descriptor" && text(value.source.descriptorPath) && isAbsolute(value.source.descriptorPath) && value.source.rootPath === undefined && value.source.locator === undefined && value.source.capabilityId === undefined && value.source.descriptor === undefined && value.source.descriptorDigest === undefined && value.source.manifest === undefined && value.source.unsupported === undefined && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && text(value.label) && text(value.license)) return { kind: "update", packageId: value.packageId, revision: value.revision, source: { kind: "external_descriptor", descriptorPath: value.source.descriptorPath }, label: value.label, license: value.license };
    if (value.source === undefined || value.source.kind !== "local_directory" || !text(value.source.rootPath) || !text(value.source.locator) || !text(value.packageId) || value.revision === undefined || !Number.isSafeInteger(value.revision) || value.revision < 1 || !text(value.label) || !text(value.license)) return undefined;
    return { kind: "update", packageId: value.packageId, revision: value.revision, source: { kind: "local_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license };
  }
  if (value.kind === "retarget" && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && text(value.targetAttachmentId) && value.targetAttachmentGeneration !== undefined && Number.isSafeInteger(value.targetAttachmentGeneration) && value.targetAttachmentGeneration > 0) return { kind: "retarget", packageId: value.packageId, revision: value.revision, targetAttachmentId: value.targetAttachmentId, targetAttachmentGeneration: value.targetAttachmentGeneration };
  if (value.kind === "set_targets" && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && Array.isArray(value.agentIds) && value.agentIds.length > 0 && value.agentIds.length <= 32 && value.agentIds.every((agentId) => typeof agentId === "string" && agentId.length > 0 && agentId.length <= 128) && new Set(value.agentIds).size === value.agentIds.length) return { kind: "set_targets", packageId: value.packageId, revision: value.revision, agentIds: [...value.agentIds as string[]].sort() };
  if ((value.kind === "enable" || value.kind === "disable" || value.kind === "uninstall") && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0) return { kind: value.kind, packageId: value.packageId, revision: value.revision };
  if (value.kind === "release_copy" && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0 && typeof value.agentId === "string" && value.agentId.length > 0 && value.agentId.length <= 128) return { kind: "release_copy", packageId: value.packageId, revision: value.revision, agentId: value.agentId };
  if (value.kind === "recover" && text(value.packageId) && value.revision !== undefined && Number.isSafeInteger(value.revision) && value.revision > 0) return { kind: "recover", packageId: value.packageId, revision: value.revision };
  return undefined;
};

export const handlePackagePrepare = async (packages: Packages, raw: string, session: string | undefined): Promise<CommandResponse> => {
  const command = parsePackageCommand(parsed(raw));
  if (command === undefined) return invalid("invalid_package_command");
  return json(200, await packages.prepare(command, session));
};

export const parsePackageSourceSearch = (input: unknown): PackageSourceSearchV1 | undefined => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (!Object.keys(value).every((key) => ["source", "query", "limit", "offset"].includes(key)) || (value.source !== "executor" && value.source !== "integrations") || typeof value.query !== "string" || value.query.length > 256 || !Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 20 || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > 10_000) return undefined;
  return { source: value.source, query: value.query, limit: Number(value.limit), offset: Number(value.offset) };
};

export const handlePackageSourceSearch = async (packages: Packages, raw: string): Promise<CommandResponse> => {
  let input: unknown; try { input = JSON.parse(raw); } catch { return invalid("invalid_package_source_search"); }
  const query = parsePackageSourceSearch(input); if (query === undefined) return invalid("invalid_package_source_search");
  let found: PackageSourceSearchResultV1;
  try { found = await packages.searchSources(query); }
  catch (error) {
    // An outside list that cannot be reached, as with no network, is a normal state, not a failed call: it answers with no results and says so.
    if (!(error instanceof PublishedIntegrationSourceUnavailableError)) throw error;
    found = { schema: "PackageSourceSearchResultV1", source: query.source, results: [], total: 0, sourceRevision: "", unavailable: true };
  }
  return { status: 200, body: JSON.stringify(found) };
};

export const handlePackageApply = async (packages: Packages, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (value === undefined || !text(value.planId) || !text(value.planDigest) || (value.decision !== "approve" && value.decision !== "deny") || (value.recoveryChoice !== undefined && value.recoveryChoice !== "complete_original_generation" && value.recoveryChoice !== "rollback_original_generation")) return invalid("invalid_owner_confirmation");
  const confirmation = createOwnerConfirmation({ planId: value.planId, planDigest: value.planDigest, decision: value.decision, confirmationContext, confirmedAt: new Date().toISOString(), recoveryChoice: value.recoveryChoice });
  return json(200, await packages.apply(value.planId, confirmation));
};
