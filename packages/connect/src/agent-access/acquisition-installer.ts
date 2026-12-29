import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sendOutbound } from "../internal/upstream/http-request.js";
import { stopAll } from "../internal/agents/adapters/agent-binary.js";
import type { ConnectManagedAgentAcquisitionPlanV1, AcquiredAgentResultV1, UpdatedAgentResultV1 } from "../contracts/types.js";
import { acquisitionPlatforms, findConnectManagedAgentAcquisition, findConnectManagedAgentAcquisitionRelease, isSafeArchiveExecutablePath, type ConnectManagedAgentAcquisition } from "./acquisition-registry.js";
import { ownershipMarker } from "../internal/lifecycle/data-directory.js";
import { currentAgentInstallation, findAgentInstallationByPlan, lastAgentInstallationGeneration, settleAgentInstallation, settleAgentUpdate, stageAgentInstallation, stageAgentUpdate, stagedAgentInstallations, type AgentAcquisitionReceiptV1 } from "../internal/persistence/agent-installation-store.js";

const maxArchiveBytes = 400 * 1024 * 1024;
const maxExtractedBytes = 450 * 1024 * 1024;
const versionBudgetMs = 10_000;
const commandOutputBudget = 64 * 1024;
const ownershipFile = ".connect-agent-owner";
const stagingPrefix = ".acquisition-";

export interface AgentAcquisitionManager {
  /** Plans an install or update. The caller holds the plan it returns until a confirmation takes it. */
  prepare(agentId: string, planId: string, expiresAt: string, mode?: "acquire" | "update"): Promise<HeldAcquisition | { readonly reason: "unsupported_in_c0" | "platform_not_supported" | "conflict"; readonly detail?: string }>;
  settled(planId: string, planDigest: string): AcquiredAgentResultV1 | UpdatedAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" } | undefined;
  apply(planId: string, held: HeldAcquisition, arrivedAtMs: number): Promise<AcquiredAgentResultV1 | UpdatedAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" | "generation_conflict" }>;
  recover(): Promise<void>;
}

interface Options { readonly database: DatabaseSync; readonly root: string; readonly now: () => Date; readonly newId: () => string }
export interface HeldAcquisition { readonly plan: ConnectManagedAgentAcquisitionPlanV1; readonly record: ConnectManagedAgentAcquisition; readonly planDigest: string; readonly expiresAtMs: number; readonly previous?: { readonly installationId: string; readonly generation: number; readonly version: string; readonly receiptDigest: string } }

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
const packageUrl = (record: Extract<ConnectManagedAgentAcquisition, { distribution: "npm" }>, identity: string, version: string): string => {
  const encoded = identity.startsWith("@") ? identity.replace("/", "%2f") : encodeURIComponent(identity);
  return `${record.registryUrl}/${encoded}/-/${packageName(identity)}-${version}.tgz`;
};

const fixedRegistryUrl = (value: string, record: Extract<ConnectManagedAgentAcquisition, { distribution: "npm" }>): URL => {
  const url = new URL(value);
  const registry = new URL(record.registryUrl);
  if (url.protocol !== "https:" || url.origin !== registry.origin || url.hostname !== "registry.npmjs.org") throw new Error("acquisition URL is outside the pinned official npm registry");
  return url;
};

const requestBytes = async (url: string): Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly bytes: Buffer }> => {
  const chunks: Buffer[] = [];
  let status = 0;
  const response = await sendOutbound({ url, method: "GET", timeoutMs: 60_000, overallTimeoutMs: 300_000, maximumBytes: maxArchiveBytes, incremental: { head: (value) => { status = value; }, chunk: (value) => { chunks.push(value); return true; } } });
  return { status, headers: response.headers, bytes: Buffer.concat(chunks) };
};
const download = async (url: string, expected: `sha512-${string}`): Promise<Buffer> => {
  const response = await requestBytes(url);
  if (response.status < 200 || response.status > 299) throw new Error(`official package download failed (${response.status})`);
  const bytes = response.bytes;
  if (bytes.byteLength > maxArchiveBytes) throw new Error("official package archive is too large");
  sri(bytes, expected);
  return bytes;
};
const downloadArchive = async (url: string, expected: string): Promise<Buffer> => {
  const first = await requestBytes(url);
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.location;
    if (location === undefined) throw new Error("official archive redirect had no location");
    const redirected = new URL(location, url);
    if (redirected.protocol !== "https:" || redirected.hostname !== "release-assets.githubusercontent.com") throw new Error("official archive redirect was outside the pinned GitHub asset host");
    response = await requestBytes(redirected.toString());
    if (response.status >= 300 && response.status < 400) throw new Error("official archive returned more than one redirect");
  }
  if (response.status < 200 || response.status > 299) throw new Error(`official archive download failed (${response.status})`);
  const bytes = response.bytes;
  if (bytes.byteLength > maxArchiveBytes || createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("official archive digest did not match the pinned release record");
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
    const directoryEntry = header[156] === 53;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.byteLength || (header[156] !== 0 && header[156] !== 48 && !(directoryEntry && size === 0))) throw new Error("official package contains an unsupported archive entry");
    extracted += size;
    if (extracted > maxExtractedBytes) throw new Error("official package contents are too large");
    const target = resolve(destination, name);
    if (relative(resolve(destination), target).startsWith(`..${sep}`)) throw new Error("official package escaped its target directory");
    const modeText = text(header, 100, 8).trim();
    const mode = modeText.length === 0 ? 0o600 : Number.parseInt(modeText, 8) & 0o777;
    if (directoryEntry) { mkdirSync(target, { recursive: true, mode: 0o700 }); continue; }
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
  // A home of its own, so a harness that writes its folders when it starts never touches a shared /tmp.
  const home = mkdtempSync(join(tmpdir(), "connect-version-"));
  // Its own process group, so a time limit stops a launcher and the program it started together.
  const child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home } });
  const timer = setTimeout(() => { stopAll(child); reject(new Error("acquired harness version check timed out")); }, versionBudgetMs);
  timer.unref();
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8").slice(0, 2048); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8").slice(0, 2048); });
  child.on("error", (error) => { rmSync(home, { recursive: true, force: true }); reject(error); });
  child.on("close", (code) => {
    clearTimeout(timer);
    rmSync(home, { recursive: true, force: true });
    const version = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/m.exec(output)?.[1];
    if (code !== 0 || version !== expected) reject(new Error("acquired harness failed its exact version check")); else resolvePromise();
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
  const resolved = resolve(path);
  // The walk starts at the path's own root: / on POSIX, the drive such as C:\ on Windows.
  let current = parse(resolved).root;
  for (const segment of resolved.slice(current.length).split(sep).filter((value) => value.length > 0)) {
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

const targetDirectory = (root: string, record: ConnectManagedAgentAcquisition): string => join(root, record.agentId, acquisitionVersion(record));
// The Rust target folder inside each official platform package.
const vendorTriple: Readonly<Record<string, string>> = { "darwin-arm64": "aarch64-apple-darwin", "darwin-x64": "x86_64-apple-darwin", "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl" };
const executablePath = (target: string, record: Extract<ConnectManagedAgentAcquisition, { distribution: "npm" }>): string => {
  if (record.platformExecutablePath !== undefined) return join(target, "platform", "package", record.platformExecutablePath);
  const triple = vendorTriple[`${record.platform}-${record.architecture}`];
  if (triple === undefined) throw new Error("official package has no known native folder for this platform");
  return join(target, "platform", "package", "vendor", triple, "bin", record.detectionBinary);
};
const safeArchiveFilename = (value: string): string => {
  if (!isSafeArchiveExecutablePath(value)) throw new Error("official archive executable path was unsafe");
  return value;
};

const packageTree = (root: string, record: Extract<ConnectManagedAgentAcquisition, { distribution: "npm" }>): string => {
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
const acquisitionVersion = (record: ConnectManagedAgentAcquisition): string => record.distribution === "npm" ? record.packageVersion : record.archiveVersion;
const executableFor = (target: string, record: ConnectManagedAgentAcquisition): string => record.distribution === "npm" ? executablePath(target, record) : join(target, safeArchiveFilename(record.executableRelativePath));
const extractZip = (archive: Uint8Array, destination: string, record: Extract<ConnectManagedAgentAcquisition, { distribution: "archive" }>): void => {
  safeArchiveFilename(record.executableRelativePath);
  if (!existsSync("/usr/bin/unzip")) throw new Error("This machine has no unzip at /usr/bin/unzip. Install the unzip package, then try again.");
  const zip = join(destination, ".archive.zip"); writeFileSync(zip, archive, { mode: 0o600 });
  const listing = spawnSync("/usr/bin/unzip", ["-Z1", zip], { encoding: "utf8", maxBuffer: commandOutputBudget });
  if (listing.status !== 0 || listing.stdout.trim() !== record.executableRelativePath) throw new Error("official archive contained an unexpected file layout");
  const contents = spawnSync("/usr/bin/unzip", ["-p", zip, record.executableRelativePath], { maxBuffer: maxExtractedBytes + 1 });
  if (contents.status !== 0 || contents.stdout.byteLength > maxExtractedBytes) throw new Error("official archive contents are too large");
  const extracted = spawnSync("/usr/bin/unzip", ["-qq", "-o", zip, "-d", destination], { encoding: "utf8", maxBuffer: commandOutputBudget });
  if (extracted.status !== 0) throw new Error("official archive extraction failed");
  const entry = noFollow(join(destination, record.executableRelativePath));
  if (entry === undefined || !entry.isFile() || entry.isSymbolicLink()) throw new Error("official archive executable was not a regular file");
  unlinkSync(zip);
};

const receiptRecord = (root: string, receipt: AgentAcquisitionReceiptV1): ConnectManagedAgentAcquisition | undefined => {
  const record = findConnectManagedAgentAcquisitionRelease(receipt.agentId, receipt);
  if (record === undefined) return undefined;
  const receiptTarget = targetDirectory(root, record);
  return receipt.displayName === record.displayName
    && receipt.officialUrl === record.officialUrl
    && receipt.distribution === record.distribution
    && receipt.targetDirectory === receiptTarget
    && receipt.executablePath === executableFor(receiptTarget, record)
    && receipt.ownershipMarker === ownershipMarker
    ? record
    : undefined;
};

const verifyOwnedTarget = async (root: string, receipt: AgentAcquisitionReceiptV1, record: ConnectManagedAgentAcquisition): Promise<void> => {
  const target = receipt.targetDirectory;
  directory(target, false);
  const marker = noFollow(join(target, ownershipFile));
  if (marker === undefined || !marker.isFile() || marker.isSymbolicLink() || readFileSync(join(target, ownershipFile), "utf8") !== `${ownershipMarker}${receipt.installationId}\n`) throw new Error("acquisition target ownership marker did not match its receipt");
  await runVersion(record.distribution === "npm" ? packageTree(target, record) : executableFor(target, record), acquisitionVersion(record));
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
    const target = installation.receipt.targetDirectory;
    directory(target, false);
    const marker = noFollow(join(target, ownershipFile));
    if (marker === undefined || !marker.isFile() || marker.isSymbolicLink() || readFileSync(join(target, ownershipFile), "utf8") !== `${ownershipMarker}${installation.receipt.installationId}\n`) return undefined;
    return record.distribution === "npm" ? dirname(packageTree(target, record)) : target;
  } catch { return undefined; }
};

/** Moves a proven Connect-owned target into a unique staging directory before removal. */
const removeInvalidOwnedTarget = (root: string, receipt: AgentAcquisitionReceiptV1, record: ConnectManagedAgentAcquisition): boolean => {
  const target = receipt.targetDirectory;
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
  // A fresh Linux home has no ~/.local/share yet, and the root is resolved through its parent.
  mkdirSync(dirname(resolve(requestedRoot)), { recursive: true, mode: 0o700 });
  const root = canonicalAcquisitionRoot(requestedRoot);
  directory(root, true);
  const planDigest = (plan: ConnectManagedAgentAcquisitionPlanV1, planId: string): string => createHash("sha256").update(JSON.stringify({
    planId,
    agentId: plan.agentId,
    displayName: plan.displayName,
    officialUrl: plan.officialUrl,
    distribution: plan.distribution,
    ...(plan.distribution === "npm" ? { registryUrl: plan.registryUrl, packageIdentity: plan.packageIdentity, packageVersion: plan.packageVersion, packageIntegrity: plan.packageIntegrity, platformPackageIdentity: plan.platformPackageIdentity, platformPackageVersion: plan.platformPackageVersion, platformPackageIntegrity: plan.platformPackageIntegrity } : { archiveUrl: plan.archiveUrl, archiveVersion: plan.archiveVersion, archiveSha256: plan.archiveSha256, publisher: plan.publisher, signingIdentity: plan.signingIdentity, notarizationIdentity: plan.notarizationIdentity, executableRelativePath: plan.executableRelativePath }),
    targetDirectory: plan.targetDirectory,
    executablePath: plan.executablePath,
    normalAttachmentRequired: plan.normalAttachmentRequired,
  })).digest("hex");

  const prepare = async (agentId: string, planId: string, expiresAt: string, mode: "acquire" | "update" = "acquire"): Promise<HeldAcquisition | { readonly reason: "unsupported_in_c0" | "platform_not_supported" | "conflict"; readonly detail?: string }> => {
    const record = findConnectManagedAgentAcquisition(agentId);
    if (record === undefined) {
      const platforms = acquisitionPlatforms(agentId);
      return platforms.length === 0 ? { reason: "unsupported_in_c0", detail: "Connect has no way to install this harness for you. Install it yourself, then attach it in Connect." } : { reason: "platform_not_supported", detail: `Connect installs this harness only on ${platforms.join(" and ")}. This machine is ${process.platform} ${process.arch}.` };
    }
    const existing = currentAgentInstallation(database, agentId);
    if (mode === "acquire" && existing !== undefined) return { reason: "conflict" };
    if (mode === "update" && (existing?.lifecycleState !== "installed" || existing.receipt === undefined)) return { reason: "conflict" };
    const previous = mode === "update" && existing?.receipt !== undefined ? (() => {
      const source = receiptRecord(root, existing.receipt);
      if (source === undefined || acquisitionVersion(source) === acquisitionVersion(record)) return undefined;
      return { installationId: existing.installationId, generation: existing.generation, version: acquisitionVersion(source), receiptDigest: createHash("sha256").update(JSON.stringify(existing.receipt)).digest("hex") };
    })() : undefined;
    if (mode === "update" && previous === undefined) return { reason: "conflict" };
    if (previous !== undefined) {
      try { await verifyOwnedTarget(root, existing!.receipt!, receiptRecord(root, existing!.receipt!)!); }
      catch { return { reason: "conflict" }; }
    }
    const target = targetDirectory(root, record);
    try {
      directory(root, false);
      const agentRoot = join(root, record.agentId);
      if (noFollow(agentRoot) !== undefined) directory(agentRoot, false);
      vacant(target);
    } catch { return { reason: "conflict" }; }
    const plan: ConnectManagedAgentAcquisitionPlanV1 = record.distribution === "npm" ? {
      agentId: record.agentId,
      displayName: record.displayName,
      officialUrl: record.officialUrl,
      distribution: "npm", registryUrl: record.registryUrl,
      packageIdentity: record.packageIdentity,
      packageVersion: record.packageVersion,
      packageIntegrity: record.packageIntegrity,
      platformPackageIdentity: record.platformPackageIdentity,
      platformPackageVersion: record.platformPackageVersion,
      platformPackageIntegrity: record.platformPackageIntegrity,
      targetDirectory: target,
      executablePath: executablePath(target, record),
      normalAttachmentRequired: true,
    } : { agentId: record.agentId, displayName: record.displayName, officialUrl: record.officialUrl, distribution: "archive", archiveUrl: record.archiveUrl, archiveVersion: record.archiveVersion, archiveSha256: record.archiveSha256, publisher: record.publisher, signingIdentity: record.signingIdentity, notarizationIdentity: record.notarizationIdentity, executableRelativePath: record.executableRelativePath, targetDirectory: target, executablePath: executableFor(target, record), normalAttachmentRequired: true };
    const expiresAtMs = Date.parse(expiresAt);
    const baseDigest = planDigest(plan, planId);
    const updateDigest = previous === undefined ? baseDigest : createHash("sha256").update(JSON.stringify({ baseDigest, previous, targetRecord: record, nextGeneration: lastAgentInstallationGeneration(database, record.agentId) + 1 })).digest("hex");
    return { plan, record, planDigest: updateDigest, expiresAtMs, ...(previous === undefined ? {} : { previous }) };
  };

  const apply = async (planId: string, entry: HeldAcquisition, arrivedAtMs: number): Promise<AcquiredAgentResultV1 | UpdatedAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" | "generation_conflict" }> => {
    if (!Number.isFinite(entry.expiresAtMs) || entry.expiresAtMs <= arrivedAtMs) return { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" };
    const { plan, record } = entry;
    if (entry.previous !== undefined) {
      const current = currentAgentInstallation(database, record.agentId);
      if (current?.installationId !== entry.previous.installationId || current.generation !== entry.previous.generation || current.receipt === undefined || createHash("sha256").update(JSON.stringify(current.receipt)).digest("hex") !== entry.previous.receiptDigest) return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict" };
      const source = receiptRecord(root, current.receipt);
      try { if (source === undefined || acquisitionVersion(source) !== entry.previous.version) throw new Error(); await verifyOwnedTarget(root, current.receipt, source); }
      catch { return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict" }; }
    } else if (currentAgentInstallation(database, record.agentId) !== undefined) return { schema: "AgentResultV1", status: "rejected", planId, reason: "generation_conflict" };
    try {
      directory(root, true);
      directory(join(root, record.agentId), true);
      vacant(plan.targetDirectory);
    } catch { return { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" }; }
    const staging = mkdtempSync(join(root, stagingPrefix));
    const installationId = newId();
    const generation = lastAgentInstallationGeneration(database, record.agentId) + 1;
    let staged = false;
    let promoted = false;
    let receipt: AgentAcquisitionReceiptV1 | undefined;
    try {
      if (record.distribution === "archive") {
        receipt = { ...plan, installationId, planId, generation, artifactSha256: record.archiveSha256, ownershipMarker, installedAt: now().toISOString(), ...(entry.previous === undefined ? {} : { previousInstallationId: entry.previous.installationId, updatePlanDigest: entry.planDigest }) };
        const stagedReceipt = { installationId, agentId: record.agentId, generation, sourceManifest: `${record.officialUrl}#${acquisitionVersion(record)}`, publisher: record.publisher, version: acquisitionVersion(record), artifactSha256: record.archiveSha256, ownershipMarker, receipt };
        if (entry.previous === undefined) stageAgentInstallation(database, stagedReceipt, now().toISOString()); else stageAgentUpdate(database, entry.previous.installationId, stagedReceipt, now().toISOString());
        staged = true;
      }
      const archive = record.distribution === "archive" ? await downloadArchive(record.archiveUrl, record.archiveSha256) : undefined;
      const main = record.distribution === "npm" ? await download(fixedRegistryUrl(packageUrl(record, record.packageIdentity, record.packageVersion), record).toString(), record.packageIntegrity) : undefined;
      const platform = record.distribution === "npm" ? await download(fixedRegistryUrl(packageUrl(record, record.platformPackageIdentity, record.platformPackageVersion), record).toString(), record.platformPackageIntegrity) : undefined;
      const artifactSha256 = digest([...(main === undefined ? [] : [main]), ...(platform === undefined ? [] : [platform]), ...(archive === undefined ? [] : [archive])]);
      if (record.distribution === "npm") {
        receipt = { ...plan, installationId, planId, generation, artifactSha256, ownershipMarker, installedAt: now().toISOString(), ...(entry.previous === undefined ? {} : { previousInstallationId: entry.previous.installationId, updatePlanDigest: entry.planDigest }) };
        const stagedReceipt = { installationId, agentId: record.agentId, generation, sourceManifest: `${record.officialUrl}#${acquisitionVersion(record)}`, publisher: record.publisher, version: acquisitionVersion(record), artifactSha256, ownershipMarker, receipt };
        if (entry.previous === undefined) stageAgentInstallation(database, stagedReceipt, now().toISOString()); else stageAgentUpdate(database, entry.previous.installationId, stagedReceipt, now().toISOString());
        staged = true;
      }
      if (record.distribution === "npm") { extract(main!, join(staging, "main")); extract(platform!, join(staging, "platform")); } else { extractZip(archive!, staging, record); }
      await runVersion(record.distribution === "npm" ? packageTree(staging, record) : executableFor(staging, record), acquisitionVersion(record));
      mkdirSync(join(staging, "install"), { recursive: true, mode: 0o700 });
      if (record.distribution === "npm") { renameSync(join(staging, "main"), join(staging, "install", "main")); renameSync(join(staging, "platform"), join(staging, "install", "platform")); } else { const executable = safeArchiveFilename(record.executableRelativePath); renameSync(join(staging, executable), join(staging, "install", executable)); }
      writeFileSync(join(staging, "install", ownershipFile), `${ownershipMarker}${installationId}\n`, { mode: 0o600 });
      directory(join(root, record.agentId), false);
      vacant(plan.targetDirectory);
      renameSync(join(staging, "install"), plan.targetDirectory);
      promoted = true;
      if (entry.previous === undefined) settleAgentInstallation(database, installationId, "installed", undefined, now().toISOString()); else settleAgentUpdate(database, installationId, entry.previous.installationId, "installed", undefined, now().toISOString());
      return entry.previous === undefined
        ? { schema: "AgentResultV1", status: "acquired", planId, planDigest: entry.planDigest, agentId: plan.agentId, version: acquisitionVersion(record), executablePath: plan.executablePath, normalAttachmentRequired: true }
        : { schema: "AgentResultV1", status: "updated", planId, planDigest: entry.planDigest, agentId: plan.agentId, version: acquisitionVersion(record), executablePath: plan.executablePath, previousInstallationId: entry.previous.installationId, normalAttachmentRequired: true };
    } catch (error) {
      // A record that could not settle after the move takes the new copy back out, so the answer, the row and the disk agree it did not install.
      const removed = promoted && receipt !== undefined && removeInvalidOwnedTarget(root, receipt, record);
      if (staged && (!promoted || removed)) {
        const message = error instanceof Error ? error.message.slice(0, 2048) : "acquisition failed";
        try { if (entry.previous === undefined) settleAgentInstallation(database, installationId, "failed", message, now().toISOString()); else settleAgentUpdate(database, installationId, entry.previous.installationId, "failed", message, now().toISOString()); }
        catch { /* recovery settles the staged row from what is on disk */ }
      }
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
        if (receipt.previousInstallationId === undefined) settleAgentInstallation(database, row.installationId, "installed", undefined, now().toISOString()); else settleAgentUpdate(database, row.installationId, receipt.previousInstallationId, "installed", undefined, now().toISOString());
      } catch (error) {
        const removed = removeInvalidOwnedTarget(root, receipt, record);
        const message = error instanceof Error ? error.message.slice(0, 2048) : "acquisition target verification failed";
        const recoveryError = `${message}; target ${removed ? "removed" : "retained"} after recovery`;
        if (receipt.previousInstallationId === undefined) settleAgentInstallation(database, row.installationId, "failed", recoveryError, now().toISOString()); else settleAgentUpdate(database, row.installationId, receipt.previousInstallationId, "failed", recoveryError, now().toISOString());
      }
    }
    sweepAcquisitionStaging(root);
  };

  const settled = (planId: string, planDigestValue: string): AcquiredAgentResultV1 | UpdatedAgentResultV1 | { readonly schema: "AgentResultV1"; readonly status: "rejected"; readonly planId: string; readonly reason: "apply_failed" } | undefined => {
    const row = findAgentInstallationByPlan(database, planId);
    if (row === undefined || row.receipt === undefined || row.receipt.planId !== planId) return undefined;
    const expected = row.receipt.updatePlanDigest ?? planDigest(row.receipt, planId);
    if (expected !== planDigestValue) return undefined;
    if (row.lifecycleState === "installed") return row.receipt.previousInstallationId === undefined
      ? { schema: "AgentResultV1", status: "acquired", planId, planDigest: expected, agentId: row.receipt.agentId, version: row.receipt.distribution === "npm" ? row.receipt.packageVersion : row.receipt.archiveVersion, executablePath: row.receipt.executablePath, normalAttachmentRequired: true }
      : { schema: "AgentResultV1", status: "updated", planId, planDigest: expected, agentId: row.receipt.agentId, version: row.receipt.distribution === "npm" ? row.receipt.packageVersion : row.receipt.archiveVersion, executablePath: row.receipt.executablePath, previousInstallationId: row.receipt.previousInstallationId, normalAttachmentRequired: true };
    return row.lifecycleState === "failed" ? { schema: "AgentResultV1", status: "rejected", planId, reason: "apply_failed" } : undefined;
  };

  return { prepare, settled, apply, recover };
};
