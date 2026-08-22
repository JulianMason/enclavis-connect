import type { PackageCommandV1 } from "../../contracts/types.js";
import type { Packages } from "../../packages/index.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { CommandResponse } from "./connection-commands.js";

const json = (status: number, value: unknown): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const invalid = (error: string): CommandResponse => json(400, { error });
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const parsed = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return undefined; } };

export const parsePackageCommand = (value: unknown): PackageCommandV1 | undefined => {
  if (!record(value) || !text(value.kind)) return undefined;
  if (value.kind === "install") {
    if (!record(value.source) || value.source.kind !== "local_directory" || !text(value.source.rootPath) || !text(value.source.locator) || !text(value.label) || !text(value.license) || (value.desiredState !== "enabled" && value.desiredState !== "disabled")) return undefined;
    return { kind: "install", source: { kind: "local_directory", rootPath: value.source.rootPath, locator: value.source.locator }, label: value.label, license: value.license, desiredState: value.desiredState };
  }
  if ((value.kind === "enable" || value.kind === "disable" || value.kind === "uninstall") && text(value.packageId) && typeof value.revision === "number" && Number.isSafeInteger(value.revision) && value.revision > 0) return { kind: value.kind, packageId: value.packageId, revision: value.revision };
  return undefined;
};

export const handlePackagePrepare = async (packages: Packages, raw: string): Promise<CommandResponse> => {
  const command = parsePackageCommand(parsed(raw));
  if (command === undefined) return invalid("invalid_package_command");
  return json(200, await packages.prepare(command));
};

export const handlePackageApply = async (packages: Packages, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw);
  if (!record(value) || !text(value.planId) || !text(value.planDigest) || (value.decision !== "approve" && value.decision !== "deny")) return invalid("invalid_owner_confirmation");
  const confirmation = createOwnerConfirmation({ planId: value.planId, planDigest: value.planDigest, decision: value.decision, confirmationContext, confirmedAt: new Date().toISOString() });
  return json(200, await packages.apply(value.planId, confirmation));
};
