import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { storedSchemaVersion } from "../persistence/owner-database.js";
import { compareVersions } from "../update/update-verify.js";

export type KeptRuntimeV1 = { readonly version: string; readonly schemaVersion?: number };
export type OtherRuntimeV1 = { readonly version: string; readonly newer: boolean; readonly refused?: string };

export const runtimeSidecarName = "Enclavis Connect";
const runtimeRoot = (data: string): string => join(data, "runtime");

const keptRuntime = (data: string, version: string): KeptRuntimeV1 | undefined => {
  try {
    const manifest: { schema?: unknown; version?: unknown; schema_version?: unknown } = JSON.parse(readFileSync(join(runtimeRoot(data), version, "runtime-manifest.json"), "utf8"));
    if (manifest.schema !== "ConnectRuntimeIdentityV1" || manifest.version !== version || !existsSync(join(runtimeRoot(data), version, runtimeSidecarName))) return undefined;
    return Number.isInteger(manifest.schema_version) ? { version, schemaVersion: Number(manifest.schema_version) } : { version };
  } catch { return undefined; }
};

/** Every Connect version kept on this Mac, newest first. */
export const keptRuntimes = (data: string): readonly KeptRuntimeV1[] => {
  const names = existsSync(runtimeRoot(data)) ? readdirSync(runtimeRoot(data)) : [];
  return names.map((name) => keptRuntime(data, name)).filter((kept) => kept !== undefined).sort((a, b) => compareVersions(b.version, a.version) || b.version.localeCompare(a.version));
};

/** The version the stable helper link points at, which is the one the service runs. */
export const linkedRuntime = (data: string): string | undefined => {
  try { return readlinkSync(join(runtimeRoot(data), "connectd")).split("/")[0]; } catch { return undefined; }
};

/**
 * The signed release list. Connect has no download host yet, so this answers
 * nothing and every version list comes from what is on this Mac.
 */
export const releasedVersions = (): readonly string[] | undefined => undefined;

/**
 * Why Connect cannot switch to `target`, in words. A version reads the data only
 * up to the schema it was built with, the same check its database open makes, so
 * data that has moved past that keeps the switch from happening.
 */
export const switchRefusal = (data: string, target: KeptRuntimeV1): string | undefined => {
  if (target.schemaVersion === undefined) return `Version ${target.version} did not record which data it can read, so Connect will not switch to it.`;
  const stored = storedSchemaVersion(join(data, "connect.sqlite"));
  return stored !== undefined && stored > target.schemaVersion ? `Your data has changed since version ${target.version}, and that version cannot read it. Connect stays on this version.` : undefined;
};

/** The other kept version Connect can switch to in one step, and why it cannot when it cannot. */
export const otherRuntime = (data: string): OtherRuntimeV1 | undefined => {
  const current = linkedRuntime(data);
  const target = keptRuntimes(data).find((kept) => kept.version !== current);
  if (target === undefined) return undefined;
  const refused = switchRefusal(data, target);
  const newer = current !== undefined && compareVersions(target.version, current) > 0;
  return refused === undefined ? { version: target.version, newer } : { version: target.version, newer, refused };
};
