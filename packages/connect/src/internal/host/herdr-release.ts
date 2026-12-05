/* The Herdr vendor manifest, finding and inspecting an installed binary, and installing a release. */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chmod, link, lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import type { WorkbenchUpdatePlanV1 } from "../../contracts/types.js";
import { sendOutbound } from "../upstream/http-request.js";
import { COMMAND_TIMEOUT_MS, commandEnvironment, configuredIsolatedHerdrPath, execFileAsync, expectedCanonicalPath, isRecord, launchEnvironment, responseErrorCode, text } from "./herdr-command.js";

const HERDR_MANIFEST_URL = "https://herdr.dev/latest.json";
const MINIMUM_HERDR_PROTOCOL = 22;
export const UPDATE_INSPECTION_TTL_MS = 15_000;
/* The vendor manifest asset name for each host Connect proves. */
const HERDR_ASSETS: Readonly<Record<string, string>> = { "darwin-arm64": "macos-aarch64", "darwin-x64": "macos-x86_64", "linux-x64": "linux-x86_64", "linux-arm64": "linux-aarch64" };

type HerdrRelease = { readonly version: string; readonly protocol: number; readonly endpointGeneration: number; readonly assets: { readonly platform: string; readonly architecture: string; readonly url: string; readonly sha256: string } };
type HerdrManifest = HerdrRelease & { readonly releases: readonly HerdrRelease[] };
let cachedManifest: { readonly at: number; readonly value: HerdrManifest | undefined } | undefined;
export const stableManifest = async (): Promise<HerdrManifest | undefined> => {
  if (cachedManifest !== undefined && Date.now() - cachedManifest.at < UPDATE_INSPECTION_TTL_MS) return cachedManifest.value;
  const value = await (async (): Promise<HerdrManifest | undefined> => {
  try {
    const response = await sendOutbound({ url: HERDR_MANIFEST_URL, method: "GET", headers: { accept: "application/json" }, timeoutMs: 5_000, overallTimeoutMs: 10_000, maximumBytes: 256 * 1024 });
    if (response.status !== 200) return undefined;
    const value: unknown = JSON.parse(response.body);
    if (!isRecord(value)) return undefined;
    const latest = herdrRelease(value.version, value);
    if (latest === undefined) return undefined;
    const releases = isRecord(value.releases)
      ? Object.entries(value.releases).flatMap(([version, release]) => {
        const parsed = herdrRelease(version, release);
        return parsed === undefined ? [] : [parsed];
      })
      : [];
    const cataloguedLatest = releases.find((release) => release.version === latest.version);
    if (cataloguedLatest !== undefined && (cataloguedLatest.protocol !== latest.protocol || cataloguedLatest.endpointGeneration !== latest.endpointGeneration || cataloguedLatest.assets.url !== latest.assets.url || cataloguedLatest.assets.sha256 !== latest.assets.sha256)) return undefined;
    return { ...latest, releases };
  } catch { return undefined; }
  })();
  cachedManifest = { at: Date.now(), value };
  return value;
};

const herdrRelease = (version: unknown, value: unknown): HerdrRelease | undefined => {
  if (!text(version) || !/^\d+\.\d+\.\d+$/.test(version) || !isRecord(value) || typeof value.protocol !== "number" || !Number.isSafeInteger(value.protocol) || typeof value.endpoint_generation !== "number" || !Number.isSafeInteger(value.endpoint_generation) || !isRecord(value.assets) || !isRecord(value.sha256)) return undefined;
  const asset = HERDR_ASSETS[`${process.platform}-${process.arch}`];
  if (asset === undefined) return undefined;
  const url = value.assets[asset];
  const sha256 = value.sha256[asset];
  if (!text(url) || !text(sha256) || url !== `https://github.com/herdrdev/herdr/releases/download/v${version}/herdr-${asset}` || !/^[a-f0-9]{64}$/.test(sha256)) return undefined;
  return { version, protocol: value.protocol, endpointGeneration: value.endpoint_generation, assets: { platform: process.platform, architecture: process.arch, url, sha256 } };
};
const compareVersions = (left: string, right: string): number => {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
};

const knownExecutables = (): readonly string[] => {
  const launch = launchEnvironment();
  if (launch === "isolated") return [configuredIsolatedHerdrPath() ?? `${homedir()}/.local/bin/herdr`];
  return launch === "production" ? ["/opt/homebrew/bin/herdr", "/usr/local/bin/herdr", `${homedir()}/.local/bin/herdr`] : [];
};
const findBinaries = async (): Promise<readonly string[]> => {
  const binaries: string[] = [];
  const seen = new Set<string>();
  for (const candidate of knownExecutables()) {
    try {
      const resolved = await realpath(candidate);
      if ((await stat(resolved)).isFile() && !seen.has(resolved)) {
        seen.add(resolved);
        binaries.push(resolved);
      }
    } catch {
      // A missing candidate is normal on machines using another package manager.
    }
  }
  return binaries;
};
export const digest = async (path: string): Promise<string> => createHash("sha256").update(await readFile(path)).digest("hex");

const hasCertifiedTestHerdrDigest = async (path: string, actualDigest: string): Promise<boolean> => {
  const configuredPath = configuredIsolatedHerdrPath();
  const configuredDigest = process.env.ENCLAVIS_CONNECT_TEST_HERDR_SHA256;
  if (configuredPath === undefined || configuredDigest === undefined || !/^[a-f0-9]{64}$/.test(configuredDigest) || configuredDigest !== actualDigest) return false;
  try {
    return await realpath(configuredPath) === path;
  } catch {
    return false;
  }
};

export type Inspection = { readonly path: string; readonly version: string; readonly protocol: number } | { readonly reason: "herdr_not_installed" | "herdr_incompatible" | "herdr_protocol_unsupported" | "herdr_response_unknown" | "herdr_update_available"; readonly path?: string; readonly version?: string };
type InspectionFailure = Extract<Inspection, { readonly reason: string }>;
const inspectCandidate = async (path: string, manifest: HerdrManifest | undefined): Promise<Inspection> => {
  try {
    const actualDigest = await digest(path);
    const manifestDigestMatches = manifest !== undefined && actualDigest === manifest.assets.sha256;
    const historicalDigestMatches = manifest?.releases.some((release) => release.assets.sha256 === actualDigest) === true;
    const testDigestMatches = await hasCertifiedTestHerdrDigest(path, actualDigest);
    if (manifest === undefined || (!manifestDigestMatches && !historicalDigestMatches && !testDigestMatches)) return { reason: "herdr_incompatible" };
    const [versionOutput, schemaOutput] = await Promise.all([
      execFileAsync(path, ["--version"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" }),
      execFileAsync(path, ["api", "schema", "--json"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }),
    ]);
    const version = /herdr\s+(\d+\.\d+\.\d+)/i.exec(versionOutput.stdout)?.[1];
    let schema: unknown;
    try { schema = JSON.parse(schemaOutput.stdout) as unknown; } catch { return { reason: "herdr_response_unknown" }; }
    const protocol = isRecord(schema) && typeof schema.protocol === "number" ? schema.protocol : undefined;
    if (version === undefined) return { reason: "herdr_response_unknown" };
    const versionComparison = compareVersions(version, manifest.version);
    const releaseDigestMatches = manifest.releases.some((release) => release.version === version && release.assets.sha256 === actualDigest);
    if (versionComparison < 0 && (releaseDigestMatches || testDigestMatches)) return { reason: "herdr_update_available", path, version };
    if (versionComparison !== 0 || (!manifestDigestMatches && !testDigestMatches)) return { reason: "herdr_incompatible" };
    if (protocol === undefined) return { reason: "herdr_response_unknown" };
    if (protocol < MINIMUM_HERDR_PROTOCOL || protocol < manifest.protocol) return { reason: "herdr_protocol_unsupported" };
    return { path, version, protocol };
  } catch (error) {
    const failure = error as { stdout?: string };
    if (typeof failure.stdout === "string") {
      try {
        if (responseErrorCode(JSON.parse(failure.stdout) as unknown) === "protocol_mismatch") return { reason: "herdr_protocol_unsupported" };
      } catch {
        // The command did not return a structured response.
      }
    }
    return { reason: "herdr_incompatible" };
  }
};
export const inspectBinary = async (): Promise<Inspection> => {
  const manifest = await stableManifest();
  const paths = await findBinaries();
  if (paths.length === 0) return { reason: "herdr_not_installed" };
  const failures: InspectionFailure[] = [];
  for (const path of paths) {
    const inspection = await inspectCandidate(path, manifest);
    if (!("reason" in inspection)) return inspection;
    failures.push(inspection);
  }
  return failures.find((failure) => failure.reason === "herdr_update_available")
    ?? failures.find((failure) => failure.reason === "herdr_protocol_unsupported")
    ?? failures.find((failure) => failure.reason === "herdr_response_unknown")
    ?? { reason: "herdr_incompatible" };
};
export const managedHerdrPath = async (): Promise<string> => {
  const configured = configuredIsolatedHerdrPath();
  return expectedCanonicalPath(configured === undefined ? resolve(await realpath(homedir()), ".local", "bin", "herdr") : configured);
};
type HerdrUpdateCandidate =
  | { readonly operation: "install"; readonly path: string; readonly strategy: "direct_install" }
  | { readonly operation: "update"; readonly path: string; readonly version: string; readonly digest: string; readonly strategy: "direct_handoff" | "homebrew"; readonly command?: readonly string[] };
export const inspectUpdateCandidate = async (manifest: HerdrManifest): Promise<HerdrUpdateCandidate | { readonly reason: string }> => {
  const managed = await managedHerdrPath();
  try {
    const candidate = managed;
    if (await realpath(candidate) !== candidate || !(await stat(candidate)).isFile()) throw new Error("not direct");
    const inspection = await inspectCandidate(candidate, manifest);
    if (!("reason" in inspection)) return { operation: "update", path: candidate, version: inspection.version, digest: await digest(candidate), strategy: "direct_handoff" };
    if (inspection.reason === "herdr_update_available" && inspection.version !== undefined) return { operation: "update", path: candidate, version: inspection.version, digest: await digest(candidate), strategy: "direct_handoff" };
    return { reason: inspection.reason };
  } catch {
    if (launchEnvironment() === "production") {
      for (const [path, brew] of [["/opt/homebrew/bin/herdr", "/opt/homebrew/bin/brew"], ["/usr/local/bin/herdr", "/usr/local/bin/brew"]] as const) try {
        if (!(await stat(path)).isFile() || !(await stat(brew)).isFile()) continue;
        const inspection = await inspectCandidate(path, manifest);
        if (!("reason" in inspection)) return { operation: "update", path, version: inspection.version, digest: await digest(path), strategy: "homebrew", command: [brew, "upgrade", "herdr"] };
        if (inspection.reason === "herdr_update_available" && inspection.version !== undefined) return { operation: "update", path, version: inspection.version, digest: await digest(path), strategy: "homebrew", command: [brew, "upgrade", "herdr"] };
      } catch { /* try the other managed prefix */ }
    }
    return { operation: "install", path: managed, strategy: "direct_install" };
  }
};
const releaseDownloadUrl = (base: string, location: string): string => {
  const target = new URL(location, base);
  const allowed = target.protocol === "https:" && target.username === "" && target.password === "" && ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"].includes(target.hostname);
  if (!allowed) throw new Error("Herdr release redirected outside the approved vendor hosts");
  return target.toString();
};
const downloadHerdrRelease = async (url: string, remainingRedirects = 2): Promise<Buffer> => {
  let status = 0;
  let headers: Readonly<Record<string, string>> = {};
  const chunks: Buffer[] = [];
  const response = await sendOutbound({
    url,
    method: "GET",
    headers: { accept: "application/octet-stream" },
    timeoutMs: 15_000,
    overallTimeoutMs: 60_000,
    maximumBytes: 128 * 1024 * 1024,
    incremental: {
      head: (nextStatus, nextHeaders) => { status = nextStatus; headers = nextHeaders; },
      chunk: (bytes) => { if (status >= 200 && status < 300) chunks.push(Buffer.from(bytes)); return true; },
    },
  });
  if (status >= 200 && status < 300) return Buffer.concat(chunks);
  if ([301, 302, 303, 307, 308].includes(response.status) && remainingRedirects > 0 && typeof headers.location === "string") return downloadHerdrRelease(releaseDownloadUrl(url, headers.location), remainingRedirects - 1);
  throw new Error(`Herdr release download failed with status ${response.status}`);
};
export const installHerdrRelease = async (plan: Extract<WorkbenchUpdatePlanV1, { readonly status: "ready" }>, manifest: HerdrManifest): Promise<void> => {
  if (plan.operation !== "install" || plan.strategy !== "direct_install" || plan.targetVersion !== manifest.version || plan.targetDigest !== manifest.assets.sha256 || plan.targetUrl !== manifest.assets.url) throw new Error("Herdr install plan no longer matches the vendor manifest");
  const target = await managedHerdrPath();
  if (plan.targetPath !== target) throw new Error("Herdr install target changed");
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== expectedCanonicalPath(parent)) throw new Error("Herdr install directory is not canonical");
  try { await lstat(target); throw new Error("Herdr appeared before installation completed"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const bytes = await downloadHerdrRelease(plan.targetUrl);
  if (createHash("sha256").update(bytes).digest("hex") !== plan.targetDigest) throw new Error("Herdr release digest did not match the vendor manifest");
  const temporary = join(parent, `.herdr-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, bytes, { mode: 0o700, flag: "wx" });
    await chmod(temporary, 0o700);
    const inspection = await inspectCandidate(temporary, manifest);
    if ("reason" in inspection || inspection.version !== plan.targetVersion) throw new Error("Herdr release did not pass compatibility inspection");
    await link(temporary, target);
  } finally {
    try { await unlink(temporary); } catch { /* The temporary may not have been created. */ }
  }
};
