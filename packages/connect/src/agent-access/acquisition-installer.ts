import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAcquisitionPlanV1, AcquiredAgentResultV1 } from "../contracts/types.js";
import { findAgentAcquisition, type AgentAcquisition } from "./acquisition-registry.js";
import { ownershipMarker } from "../internal/lifecycle/data-directory.js";
import { currentAgentInstallation, findAgentInstallationByPlan, lastAgentInstallationGeneration, settleAgentInstallation, stageAgentInstallation, stagedAgentInstallations, type AgentAcquisitionReceiptV1 } from "../internal/persistence/agent-installation-store.js";

const maxArchiveBytes = 400 * 1024 * 1024;
const maxExtractedBytes = 450 * 1024 * 1024;
const versionBudgetMs = 10_000;
const ownershipFile = ".connect-agent-owner";
const stagingPrefix = ".acquisition-";

export interface AgentAcquisitionManager {
  prepare(agentId: string, planId: string, expiresAt: string): Promise<AgentAcquisitionPlanV1 | { readonly reason: "unsupported_in_c0" | "conflict" }>;
  pending(planId: string): { readonly plan: AgentAcquisitionPlanV1; readonly planDigest: string; readonly expiresAtMs: number } | undefined;
  cancel(planId: string): void;
  settled(planId: string, planDigest: string): AcquiredAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" } | undefined;
  apply(planId: string, planDigest: string): Promise<AcquiredAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" | "generation_conflict" }>;
  recover(): Promise<void>;
}

interface Options { readonly database: DatabaseSync; readonly root: string; readonly now: () => Date; readonly newId: () => string }
interface Pending { readonly plan: AgentAcquisitionPlanV1; readonly record: AgentAcquisition; readonly planDigest: string; readonly expiresAtMs: number }

const digest = (parts: readonly Uint8Array[]): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

const sri = (bytes: Uint8Array, expected: `sha512-${string}`): void => {
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== expected) throw new Error("official package integrity did not match the pinned registry record");
};

const packageName = (identity: string): string => identity.startsWith("@") ? identity.slice(identity.indexOf("/") + 1) : identity;
const packageUrl = (record: AgentAcquisition, identity: string, version: string): string => {
  const encoded = identity.startsWith("@") ? identity.replace("/", "%2f") : encodeURIComponent(identity);
  return `${record.registryUrl}/${encoded}/-/${packageName(identity)}-${version}.tgz`;
};

const fixedRegistryUrl = (value: string, record: AgentAcquisition): URL => {
  const url = new URL(value);
  const registry = new URL(record.registryUrl);
  if (url.protocol !== "https:" || url.origin !== registry.origin || url.hostname !== "registry.npmjs.org") throw new Error("acquisition URL is outside the pinned official npm registry");
  return url;
};

const download = async (url: string, expected: `sha512-${string}`): Promise<Buffer> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`official package download failed (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > maxArchiveBytes) throw new Error("official package archive is too large");
  sri(bytes, expected);
  return bytes;
};

const text = (header: Buffer, start: number, length: number): string => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/, "");
const archivePath = (name: string): string => {
  const normalized = name.replaceAll("\\", "/");
  if (!normalized.startsWith("package/") || normalized.includes("\0") || normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) throw new Error("official package contains an unsafe archive path");
  return normalized;
};

const extract = (archive: Uint8Array, destination: string): void => {
  const bytes = gunzipSync(archive);
  let offset = 0;
  let extracted = 0;
  while (offset + 512 <= bytes.byteLength) {
    const header = bytes.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((value) => value === 0)) break;
    const name = archivePath(text(header, 0, 100));
    const sizeText = text(header, 124, 12).trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.byteLength || (header[156] !== 0 && header[156] !== 48)) throw new Error("official package contains an unsupported archive entry");
    extracted += size;
    if (extracted > maxExtractedBytes) throw new Error("official package contents are too large");
    const target = resolve(destination, name);
    if (relative(resolve(destination), target).startsWith(`..${sep}`)) throw new Error("official package escaped its target directory");
    const modeText = text(header, 100, 8).trim();
    const mode = modeText.length === 0 ? 0o600 : Number.parseInt(modeText, 8) & 0o777;
    mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes.subarray(offset, offset + size), { mode: mode | 0o600 });
    if ((mode & 0o111) !== 0) chmodSync(target, mode | 0o600);
    offset += Math.ceil(size / 512) * 512;
  }
};

const validatePackage = (directory: string, identity: string, version: string): void => {
  // SAFETY: package.json is read only after the archive has passed SRI and safe
  // extraction; the two fields are checked against the pinned registry record.
  const metadata = JSON.parse(readFileSync(join(directory, "package", "package.json"), "utf8")) as { name?: unknown; version?: unknown };
  if (metadata.name !== identity || metadata.version !== version) throw new Error("official package metadata did not match the pinned identity");
};

const runVersion = (binary: string, expected: string): Promise<void> => new Promise((resolvePromise, reject) => {
  let output = "";
  const process = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp" } });
  const timer = setTimeout(() => { process.kill("SIGKILL"); reject(new Error("acquired agent version check timed out")); }, versionBudgetMs);
  timer.unref();
  process.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8").slice(0, 2048); });
  process.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8").slice(0, 2048); });
  process.on("error", reject);
  process.on("close", (code) => {
    clearTimeout(timer);
    const version = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/m.exec(output)?.[1];
    if (code !== 0 || version !== expected) reject(new Error("acquired agent failed its exact version check")); else resolvePromise();
  });
});

const errorCode = (error: Error): string | undefined => {
  const value = Object.getOwnPropertyDescriptor(error, "code")?.value;
  return Object.prototype.toString.call(value) === "[object String]" ? String(value) : undefined;
};

const noFollow = (path: string) => {
  try { return lstatSync(path); }
  catch (error) {
    if (error instanceof Error && errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
};

/** Makes or verifies a real directory without ever treating a symlink as one. */
const directory = (path: string, create: boolean): void => {
  let current: string = sep;
  for (const segment of resolve(path).split(sep).filter((value) => value.length > 0)) {
    current = join(current, segment);
    let entry = noFollow(current);
    if (entry === undefined) {
      if (!create) throw new Error(`acquisition directory is missing: ${current}`);
      mkdirSync(current, { mode: 0o700 });
      entry = noFollow(current);
    }
    if (entry === undefined || !entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`acquisition path is not a real directory: ${current}`);
  }
};

const vacant = (path: string): void => {
  if (noFollow(path) !== undefined) throw new Error("Connect acquisition target is already present");
};

const targetDirectory = (root: string, record: AgentAcquisition): string => join(root, record.agentId, record.packageVersion);
const executablePath = (target: string, record: AgentAcquisition): string => join(target, "platform", "package", "vendor", "aarch64-apple-darwin", "bin", record.detectionBinary);

const packageTree = (root: string, record: AgentAcquisition): string => {
  const main = join(root, "main", "package");
  const platform = join(root, "platform", "package");
  directory(main, false);
  directory(platform, false);
  validatePackage(join(root, "main"), record.packageIdentity, record.packageVersion);
  validatePackage(join(root, "platform"), record.platformPackageIdentity, record.platformPackageVersion);
  const binary = executablePath(root, record);
  const entry = noFollow(binary);
  if (entry === undefined || !entry.isFile() || entry.isSymbolicLink()) throw new Error("official package did not contain the pinned native executable");
  return binary;
};

const receiptRecord = (root: string, receipt: AgentAcquisitionReceiptV1): AgentAcquisition | undefined => {
  const record = findAgentAcquisition(receipt.agentId);
  if (record === undefined) return undefined;
  const target = targetDirectory(root, record);
  return receipt.displayName === record.displayName
    && receipt.officialUrl === record.officialUrl
    && receipt.registryUrl === record.registryUrl
    && receipt.packageIdentity === record.packageIdentity
    && receipt.packageVersion === record.packageVersion
    && receipt.packageIntegrity === record.packageIntegrity
    && receipt.platformPackageIdentity === record.platformPackageIdentity
    && receipt.platformPackageVersion === record.platformPackageVersion
    && receipt.platformPackageIntegrity === record.platformPackageIntegrity
    && receipt.targetDirectory === target
    && receipt.executablePath === executablePath(target, record)
    && receipt.ownershipMarker === ownershipMarker
    ? record
    : undefined;
};

const verifyOwnedTarget = async (root: string, receipt: AgentAcquisitionReceiptV1, record: AgentAcquisition): Promise<void> => {
  const target = targetDirectory(root, record);
  directory(target, false);
  const marker = noFollow(join(target, ownershipFile));
  if (marker === undefined || !marker.isFile() || marker.isSymbolicLink() || readFileSync(join(target, ownershipFile), "utf8") !== `${ownershipMarker}${receipt.installationId}\n`) throw new Error("acquisition target ownership marker did not match its receipt");
  await runVersion(packageTree(target, record), record.packageVersion);
};

/** A discovery path exists only for a durable, exact, already-installed receipt. */
const canonicalAcquisitionRoot = (root: string): string => {
  const resolved = resolve(root);
  return join(realpathSync(dirname(resolved)), basename(resolved));
};

export const installedAcquisitionBinaryDirectory = (database: DatabaseSync, root: string, agentId: string): string | undefined => {
  const installation = currentAgentInstallation(database, agentId);
  if (installation?.lifecycleState !== "installed" || installation.receipt === undefined) return undefined;
  try {
    const canonicalRoot = canonicalAcquisitionRoot(root);
    const record = receiptRecord(canonicalRoot, installation.receipt);
    if (record === undefined) return undefined;
    const target = targetDirectory(canonicalRoot, record);
    directory(target, false);
    const marker = noFollow(join(target, ownershipFile));
    if (marker === undefined || !marker.isFile() || marker.isSymbolicLink() || readFileSync(join(target, ownershipFile), "utf8") !== `${ownershipMarker}${installation.receipt.installationId}\n`) return undefined;
    return dirname(packageTree(target, record));
  } catch { return undefined; }
};

/** Moves a proven Connect-owned target into a unique staging directory before removal. */
const removeInvalidOwnedTarget = (root: string, receipt: AgentAcquisitionReceiptV1, record: AgentAcquisition): boolean => {
  const target = targetDirectory(root, record);
  try {
    directory(join(root, record.agentId), false);
    const entry = noFollow(target);
    if (entry === undefined) return true;
    if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    const marker = noFollow(join(target, ownershipFile));
    if (marker === undefined || !marker.isFile() || marker.isSymbolicLink() || readFileSync(join(target, ownershipFile), "utf8") !== `${ownershipMarker}${receipt.installationId}\n`) return false;
    const quarantine = mkdtempSync(join(root, stagingPrefix));
    try { renameSync(target, join(quarantine, "target")); }
    finally { rmSync(quarantine, { recursive: true, force: true }); }
    return true;
  } catch { return false; }
};

const sweepAcquisitionStaging = (root: string): void => {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.name.startsWith(stagingPrefix) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    // Staging names are reserved and created by mkdtempSync under Connect's
    // private root. Final installation targets never use this prefix.
    rmSync(join(root, entry.name), { recursive: true, force: true });
  }
};

export const createAgentAcquisitionManager = ({ database, root: requestedRoot, now, newId }: Options): AgentAcquisitionManager => {
  const root = canonicalAcquisitionRoot(requestedRoot);
  directory(root, true);
  const pending = new Map<string, Pending>();
  const planDigest = (plan: AgentAcquisitionPlanV1, planId: string): string => createHash("sha256").update(JSON.stringify({
    planId,
    agentId: plan.agentId,
    displayName: plan.displayName,
    officialUrl: plan.officialUrl,
    registryUrl: plan.registryUrl,
    packageIdentity: plan.packageIdentity,
    packageVersion: plan.packageVersion,
    packageIntegrity: plan.packageIntegrity,
    platformPackageIdentity: plan.platformPackageIdentity,
    platformPackageVersion: plan.platformPackageVersion,
    platformPackageIntegrity: plan.platformPackageIntegrity,
    targetDirectory: plan.targetDirectory,
    executablePath: plan.executablePath,
    normalAttachmentRequired: plan.normalAttachmentRequired,
  })).digest("hex");

  const prepare = async (agentId: string, planId: string, expiresAt: string): Promise<AgentAcquisitionPlanV1 | { readonly reason: "unsupported_in_c0" | "conflict" }> => {
    const record = findAgentAcquisition(agentId);
    if (record === undefined || record.platform !== process.platform || record.architecture !== process.arch) return { reason: "unsupported_in_c0" };
    if (currentAgentInstallation(database, agentId) !== undefined) return { reason: "conflict" };
    const target = targetDirectory(root, record);
    try {
      directory(root, false);
      const agentRoot = join(root, record.agentId);
      if (noFollow(agentRoot) !== undefined) directory(agentRoot, false);
      vacant(target);
    } catch { return { reason: "conflict" }; }
    const plan: AgentAcquisitionPlanV1 = {
      agentId: record.agentId,
      displayName: record.displayName,
      officialUrl: record.officialUrl,
      registryUrl: record.registryUrl,
      packageIdentity: record.packageIdentity,
      packageVersion: record.packageVersion,
      packageIntegrity: record.packageIntegrity,
      platformPackageIdentity: record.platformPackageIdentity,
      platformPackageVersion: record.platformPackageVersion,
      platformPackageIntegrity: record.platformPackageIntegrity,
      targetDirectory: target,
      executablePath: executablePath(target, record),
      normalAttachmentRequired: true,
    };
    const expiresAtMs = Date.parse(expiresAt);
    pending.set(planId, { plan, record, planDigest: planDigest(plan, planId), expiresAtMs });
    return plan;
  };

  const apply = async (planId: string, confirmationDigest: string): Promise<AcquiredAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" | "generation_conflict" }> => {
    const entry = pending.get(planId);
    if (entry === undefined || entry.planDigest !== confirmationDigest) return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict" };
    pending.delete(planId);
    if (!Number.isFinite(entry.expiresAtMs) || entry.expiresAtMs <= now().getTime()) return { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" };
    const { plan, record } = entry;
    try {
      directory(root, true);
      directory(join(root, record.agentId), true);
      vacant(plan.targetDirectory);
    } catch { return { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" }; }
    const mainUrl = fixedRegistryUrl(packageUrl(record, record.packageIdentity, record.packageVersion), record).toString();
    const platformUrl = fixedRegistryUrl(packageUrl(record, record.platformPackageIdentity, record.platformPackageVersion), record).toString();
    const staging = mkdtempSync(join(root, stagingPrefix));
    const installationId = newId();
    const generation = lastAgentInstallationGeneration(database, record.agentId) + 1;
    let staged = false;
    let promoted = false;
    try {
      const main = await download(mainUrl, record.packageIntegrity);
      const platform = await download(platformUrl, record.platformPackageIntegrity);
      const artifactSha256 = digest([main, platform]);
      const receipt: AgentAcquisitionReceiptV1 = { ...plan, installationId, planId, generation, artifactSha256, ownershipMarker, installedAt: now().toISOString() };
      stageAgentInstallation(database, { installationId, agentId: record.agentId, generation, sourceManifest: `${record.officialUrl}#${record.packageVersion}`, publisher: "OpenAI", version: record.packageVersion, artifactSha256, ownershipMarker, receipt }, now().toISOString());
      staged = true;
      extract(main, join(staging, "main"));
      extract(platform, join(staging, "platform"));
      await runVersion(packageTree(staging, record), record.packageVersion);
      mkdirSync(join(staging, "install"), { recursive: true, mode: 0o700 });
      renameSync(join(staging, "main"), join(staging, "install", "main"));
      renameSync(join(staging, "platform"), join(staging, "install", "platform"));
      writeFileSync(join(staging, "install", ownershipFile), `${ownershipMarker}${installationId}\n`, { mode: 0o600 });
      directory(join(root, record.agentId), false);
      vacant(plan.targetDirectory);
      renameSync(join(staging, "install"), plan.targetDirectory);
      promoted = true;
      settleAgentInstallation(database, installationId, "installed", undefined, now().toISOString());
      return { schema: "AgentResultV1", status: "acquired", planId, planDigest: entry.planDigest, agentId: plan.agentId, version: plan.packageVersion, executablePath: plan.executablePath, normalAttachmentRequired: true };
    } catch (error) {
      if (staged && !promoted) settleAgentInstallation(database, installationId, "failed", error instanceof Error ? error.message.slice(0, 2048) : "acquisition failed", now().toISOString());
      return { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" };
    } finally { rmSync(staging, { recursive: true, force: true }); }
  };

  const recover = async (): Promise<void> => {
    for (const row of stagedAgentInstallations(database)) {
      const receipt = row.receipt;
      if (receipt === undefined) {
        settleAgentInstallation(database, row.installationId, "failed", "staged acquisition receipt is malformed; cleanup skipped", now().toISOString());
        continue;
      }
      const record = receiptRecord(root, receipt);
      if (record === undefined) {
        settleAgentInstallation(database, row.installationId, "failed", "staged acquisition receipt does not match the pinned registry record", now().toISOString());
        continue;
      }
      try {
        await verifyOwnedTarget(root, receipt, record);
        settleAgentInstallation(database, row.installationId, "installed", undefined, now().toISOString());
      } catch (error) {
        const removed = removeInvalidOwnedTarget(root, receipt, record);
        const message = error instanceof Error ? error.message.slice(0, 2048) : "acquisition target verification failed";
        settleAgentInstallation(database, row.installationId, "failed", `${message}; target ${removed ? "removed" : "retained"} after recovery`, now().toISOString());
      }
    }
    sweepAcquisitionStaging(root);
  };

  const settled = (planId: string, planDigestValue: string): AcquiredAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" } | undefined => {
    const row = findAgentInstallationByPlan(database, planId);
    if (row === undefined || row.receipt === undefined || row.receipt.planId !== planId) return undefined;
    const expected = planDigest(row.receipt, planId);
    if (expected !== planDigestValue) return undefined;
    if (row.lifecycleState === "installed") return { schema: "AgentResultV1", status: "acquired", planId, planDigest: expected, agentId: row.receipt.agentId, version: row.receipt.packageVersion, executablePath: row.receipt.executablePath, normalAttachmentRequired: true };
    return row.lifecycleState === "failed" ? { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" } : undefined;
  };

  return { prepare, pending: (planId) => { const entry = pending.get(planId); return entry === undefined ? undefined : { plan: entry.plan, planDigest: entry.planDigest, expiresAtMs: entry.expiresAtMs }; }, cancel: (planId) => { pending.delete(planId); }, settled, apply, recover };
};
