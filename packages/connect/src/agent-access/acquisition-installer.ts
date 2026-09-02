import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAcquisitionPlanV1, AcquiredAgentResultV1 } from "../contracts/types.js";
import { findAgentAcquisition, type AgentAcquisition } from "./acquisition-registry.js";
import { ownershipMarker } from "../internal/lifecycle/data-directory.js";
import { currentAgentInstallation, findAgentInstallationByPlan, lastAgentInstallationGeneration, settleAgentInstallation, stageAgentInstallation, stagedAgentInstallations, type AgentAcquisitionReceiptV1 } from "../internal/persistence/agent-installation-store.js";

const maxArchiveBytes = 400 * 1024 * 1024;
const maxExtractedBytes = 450 * 1024 * 1024;
const versionBudgetMs = 10_000;
const ownershipFile = ".connect-agent-owner";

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

const targetBelongsTo = (target: string, installationId: string): boolean => {
  try { return lstatSync(target).isDirectory() && readFileSync(join(target, ownershipFile), "utf8") === `${ownershipMarker}${installationId}\n`; }
  catch { return false; }
};

export const createAgentAcquisitionManager = ({ database, root, now, newId }: Options): AgentAcquisitionManager => {
  mkdirSync(root, { recursive: true, mode: 0o700 });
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
    const targetDirectory = join(root, record.agentId, record.packageVersion);
    if (existsSync(targetDirectory)) return { reason: "conflict" };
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
      targetDirectory,
      executablePath: join(targetDirectory, "platform", "package", "vendor", "aarch64-apple-darwin", "bin", record.detectionBinary),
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
    const mainUrl = fixedRegistryUrl(packageUrl(record, record.packageIdentity, record.packageVersion), record).toString();
    const platformUrl = fixedRegistryUrl(packageUrl(record, record.platformPackageIdentity, record.platformPackageVersion), record).toString();
    const staging = mkdtempSync(join(root, ".acquisition-"));
    const installationId = newId();
    const generation = lastAgentInstallationGeneration(database, record.agentId) + 1;
    let staged = false;
    let targetInstalled = false;
    try {
      const main = await download(mainUrl, record.packageIntegrity);
      const platform = await download(platformUrl, record.platformPackageIntegrity);
      const artifactSha256 = digest([main, platform]);
      const receipt: AgentAcquisitionReceiptV1 = { ...plan, installationId, planId, generation, artifactSha256, ownershipMarker, installedAt: now().toISOString() };
      stageAgentInstallation(database, { installationId, agentId: record.agentId, generation, sourceManifest: `${record.officialUrl}#${record.packageVersion}`, publisher: "OpenAI", version: record.packageVersion, artifactSha256, ownershipMarker, receipt }, now().toISOString());
      staged = true;
      extract(main, join(staging, "main"));
      extract(platform, join(staging, "platform"));
      validatePackage(join(staging, "main"), record.packageIdentity, record.packageVersion);
      validatePackage(join(staging, "platform"), record.platformPackageIdentity, record.platformPackageVersion);
      const nativeBinary = join(staging, "platform", "package", "vendor", "aarch64-apple-darwin", "bin", record.detectionBinary);
      if (!lstatSync(nativeBinary).isFile()) throw new Error("official package did not contain the pinned native executable");
      mkdirSync(join(staging, "install"), { recursive: true, mode: 0o700 });
      renameSync(join(staging, "main"), join(staging, "install", "main"));
      renameSync(join(staging, "platform"), join(staging, "install", "platform"));
      writeFileSync(join(staging, "install", ownershipFile), `${ownershipMarker}${installationId}\n`, { mode: 0o600 });
      mkdirSync(join(root, record.agentId), { recursive: true, mode: 0o700 });
      if (existsSync(plan.targetDirectory)) throw new Error("Connect acquisition target appeared during approval");
      renameSync(join(staging, "install"), plan.targetDirectory);
      targetInstalled = true;
      await runVersion(plan.executablePath, plan.packageVersion);
      settleAgentInstallation(database, installationId, "installed", undefined, now().toISOString());
      return { schema: "AgentResultV1", status: "acquired", planId, planDigest: entry.planDigest, agentId: plan.agentId, version: plan.packageVersion, executablePath: plan.executablePath, normalAttachmentRequired: true };
    } catch (error) {
      if (targetInstalled && targetBelongsTo(plan.targetDirectory, installationId)) rmSync(plan.targetDirectory, { recursive: true, force: true });
      if (staged) settleAgentInstallation(database, installationId, "failed", error instanceof Error ? error.message.slice(0, 2048) : "acquisition failed", now().toISOString());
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
      const target = resolve(receipt.targetDirectory);
      const base = resolve(root);
      const child = relative(base, target);
      if (child.length === 0 || child.startsWith(`..${sep}`) || child === ".." || !target.startsWith(`${base}${sep}`)) continue;
      if (targetBelongsTo(target, receipt.installationId)) rmSync(target, { recursive: true, force: true });
      settleAgentInstallation(database, row.installationId, "failed", "acquisition recovered after interrupted install", now().toISOString());
    }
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
