import { getAsset, isSea } from "node:sea";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDirectory } from "../../../packages/connect/src/internal/persistence/owner-database.js";
import { keptRuntimes, linkedRuntime, runtimeSidecarName } from "../../../packages/connect/src/internal/lifecycle/runtime-versions.js";
import { latestSchemaVersion } from "../../../packages/connect/src/internal/persistence/migrations.js";
import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";
import packageManifest from "../../../package.json" with { type: "json" };

export const sidecarPath = (): string => {
  if (process.env.ENCLAVIS_CONNECT_SIDECAR) return process.env.ENCLAVIS_CONNECT_SIDECAR;
  if (isSea()) return process.execPath;
  throw new Error("packaged connectd lifecycle requires ENCLAVIS_CONNECT_SIDECAR outside a Node SEA");
};
// A SEA cannot read its checked-out package manifest at runtime, so esbuild
// embeds this one authoritative build-time identity.  The environment remains
// the explicit override used by isolated lifecycle tests.
export const runtimeVersion = (): string => process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION ?? packageManifest.version;
/** The owner's pick of a kept version, made with `lifecycle upgrade`. Every other store follows it. */
export const chosenPath = () => join(dataDirectory(), "runtime", "chosen.json");
/** A switch that has started and not yet finished: written before any store moves, cleared after all have. */
export const switchIntentPath = () => join(dataDirectory(), "runtime", "switching.json");
/**
 * The version the service runs: the owner's pick while it is kept and this build
 * is one of the two it was picked between, else this build. A build outside that
 * pair is a newer install, which replaces the pick.
 */
export const serviceVersion = (): string => {
  try {
    const chosen: { version?: unknown; over?: unknown } = JSON.parse(readFileSync(chosenPath(), "utf8"));
    const kept = keptRuntimes(dataDirectory()).find((runtime) => runtime.version === chosen.version);
    if (kept !== undefined && (chosen.over === runtimeVersion() || kept.version === runtimeVersion())) return kept.version;
  } catch {}
  return runtimeVersion();
};
export const runtimeDirectory = () => join(dataDirectory(), "runtime", serviceVersion());
// macOS names a launch agent in Login Items by its program's file name unless it can tie the
// agent to its app, so the installed copy carries the product's name.
const installedSidecarName = runtimeSidecarName;
export const installedSidecarPath = () => join(runtimeDirectory(), installedSidecarName);
const installedConductorRuntimePath = () => join(runtimeDirectory(), "conductor-runtime.cjs");
const installedConductorManifestPath = () => join(runtimeDirectory(), "conductor-runtime-manifest.json");
export const installedPiExtensionPath = () => join(runtimeDirectory(), "pi-connect-extension.mjs");
const runtimeManifestPath = () => join(runtimeDirectory(), "runtime-manifest.json");
/** The helper path agents keep in their files. It outlives every runtime version. */
const stableHelperPath = () => join(dataDirectory(), "runtime", "connectd");
/* The npm package keeps the conductor files beside its sidecar. The app keeps them in Contents/Resources/resources
   while the sidecar is Contents/MacOS/connectd, the folder the desktop app passes; its bundled commands pass none. */
const conductorSourceDirectory = () => {
  const configured = process.env.ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR;
  if (configured !== undefined) return configured;
  const beside = dirname(sidecarPath());
  const bundled = join(beside, "..", "Resources", "resources");
  return !existsSync(join(beside, "conductor-runtime-manifest.json")) && existsSync(join(bundled, "conductor-runtime-manifest.json")) ? bundled : beside;
};
const conductorSourcePath = () => join(conductorSourceDirectory(), "conductor-runtime.cjs");
const conductorSourceManifestPath = () => join(conductorSourceDirectory(), "conductor-runtime-manifest.json");

const fileSha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
/** Whether the installed service runs this app's own sidecar. A missing one is another build. */
export const installedIsPackaged = (): boolean => {
  try { return fileSha(installedSidecarPath()) === fileSha(sidecarPath()); } catch { return false; }
};
const validateConductorSource = (): void => {
  const manifest = JSON.parse(readFileSync(conductorSourceManifestPath(), "utf8")) as Record<string, unknown>;
  if (manifest.schema !== "ConductorRuntimeManifestV1" || manifest.fileName !== "conductor-runtime.cjs" || typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) throw new Error("Conductor runtime source manifest is invalid");
  if (!existsSync(conductorSourcePath()) || !lstatSync(conductorSourcePath()).isFile() || fileSha(conductorSourcePath()) !== manifest.sha256) throw new Error("Conductor runtime source does not match its manifest");
};
/**
 * Replaces `destination` whole: `write` fills a temporary beside it and a rename puts it in place,
 * so a reader sees the old file or the new one, never part of one. A failed write leaves nothing behind.
 */
export const replaceFile = async (destination: string, write: (temporary: string) => unknown): Promise<void> => {
  const temporary = `${destination}.tmp-${process.pid}`;
  removePath(temporary);
  try {
    await write(temporary);
    renameSync(temporary, destination);
  } catch (error) {
    removePath(temporary);
    throw error;
  }
};
export const installStableConductor = async (): Promise<boolean> => {
  mkdirSync(runtimeDirectory(), { recursive: true, mode: 0o700 });
  validateConductorSource();
  const files: (readonly [string, string])[] = [[conductorSourcePath(), installedConductorRuntimePath()], [conductorSourceManifestPath(), installedConductorManifestPath()]];
  // On Linux and a Mac the code runner's guard (apps/daemon/runner/connectd-runner.rs) ships beside the conductor.
  const runnerGuard = join(conductorSourceDirectory(), "connectd-runner"), installedGuard = join(runtimeDirectory(), "connectd-runner");
  const guarded = process.platform !== "win32" && existsSync(runnerGuard);
  // A guard root owns came with a system package, the deb, whose AppArmor profile names its path.
  // A link keeps that path in force; a copy in the person's home would lose it.
  const linkGuard = guarded && lstatSync(runnerGuard).uid === 0;
  if (guarded && !linkGuard) files.push([runnerGuard, installedGuard]);
  const guardLinked = (): boolean => { try { return readlinkSync(installedGuard) === runnerGuard; } catch { return false; } };
  if ((!linkGuard || guardLinked()) && files.every(([source, destination]) => existsSync(destination) && lstatSync(destination).isFile() && fileSha(destination) === fileSha(source))) return false;
  for (const [source, destination] of files) {
    await replaceFile(destination, (temporary) => runOwnedCommand("cp", ["-p", source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle conductor asset copy", stdio: "ignore" }));
  }
  if (linkGuard && !guardLinked()) await replaceFile(installedGuard, (temporary) => symlinkSync(runnerGuard, temporary));
  return true;
};
export const installStableSidecar = async (source: string): Promise<boolean> => {
  const destination = installedSidecarPath();
  mkdirSync(runtimeDirectory(), { recursive: true, mode: 0o700 });
  if (!existsSync(source) || !lstatSync(source).isFile()) throw new Error("packaged connectd sidecar is unavailable");
  try { accessSync(source, fsConstants.X_OK); } catch { throw new Error("packaged connectd sidecar is not executable"); }
  let destinationExecutable = false;
  try { accessSync(destination, fsConstants.X_OK); destinationExecutable = true; } catch {}
  if (existsSync(destination) && lstatSync(destination).isFile() && destinationExecutable && fileSha(destination) === fileSha(source)) {
    return false;
  }
  // Preserve the signed source mode byte-for-byte; never chmod a signed
  // resource during lifecycle installation. The source is the app's own
  // running helper, so Gatekeeper has already passed it. A web download marks
  // every file in the app with com.apple.quarantine, and `cp -p` (even with -X)
  // carries that mark onto the copy, where launchd would meet it as a new,
  // unapproved download. `ditto --noextattr --noqtn` copies the bytes and mode only.
  // Linux has no ditto and no quarantine mark, so a plain copy of the bytes and mode does the same there.
  const [copier, flags] = process.platform === "darwin" ? ["ditto", ["--noextattr", "--noqtn"]] : ["cp", ["-p"]];
  await replaceFile(destination, (temporary) => runOwnedCommand(copier, [...flags, source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle sidecar copy", stdio: "ignore" }));
  return true;
};
/** Records what this build is, including the newest data schema it can read. */
export const writeRuntimeManifest = async (): Promise<void> => {
  const manifest = `${JSON.stringify({ schema: "ConnectRuntimeIdentityV1", version: runtimeVersion(), sha256: fileSha(installedSidecarPath()), conductor_sha256: fileSha(installedConductorRuntimePath()), schema_version: latestSchemaVersion })}\n`;
  if (!existsSync(runtimeManifestPath()) || readFileSync(runtimeManifestPath(), "utf8") !== manifest) await replaceFile(runtimeManifestPath(), (temporary) => writeFileSync(temporary, manifest, { mode: 0o600 }));
};

/**
 * Points the stable helper path at this version's sidecar.
 *
 * An agent's file names this path, so an upgrade only moves the link and every
 * attached agent keeps asking the daemon that is running now.
 */
export const linkStableHelper = async (): Promise<boolean> => {
  const target = join(serviceVersion(), installedSidecarName);
  try { if (readlinkSync(stableHelperPath()) === target) return false; } catch {}
  const previous = linkedRuntime(dataDirectory());
  await replaceFile(stableHelperPath(), (temporary) => symlinkSync(target, temporary));
  // Connect keeps the version it moved away from, for one-step going back, and lets older ones go.
  for (const kept of keptRuntimes(dataDirectory())) if (kept.version !== serviceVersion() && kept.version !== previous) rmSync(join(dataDirectory(), "runtime", kept.version), { recursive: true, force: true });
  return true;
};

/** The Pi bridge is a signed SEA asset, materialized beside its matching sidecar. */
export const installPiExtension = async (): Promise<boolean> => {
  const source = isSea() ? getAsset("pi-connect-extension.mjs", "utf8") : undefined;
  if (source === undefined) return false;
  const destination = installedPiExtensionPath();
  if (existsSync(destination) && lstatSync(destination).isFile() && readFileSync(destination, "utf8") === source) return false;
  await replaceFile(destination, (temporary) => writeFileSync(temporary, source, { mode: 0o600, flag: "wx" }));
  return true;
};

export const removePath = (path: string): void => {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) rmdirSync(path);
    else unlinkSync(path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "ENOENT") throw error;
  }
};
export const writeJson = (path: string, value: unknown): Promise<void> => replaceFile(path, (temporary) => writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 }));
