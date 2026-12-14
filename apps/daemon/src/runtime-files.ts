import { getAsset, isSea } from "node:sea";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDirectory } from "../../../packages/connect/src/internal/persistence/owner-database.js";
import { keptRuntimes, linkedRuntime, runtimeSidecarName, switchRefusal } from "../../../packages/connect/src/internal/lifecycle/runtime-versions.js";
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
export const runtimeVersion = (): string => {
  const version = process.env.ENCLAVIS_CONNECT_RUNTIME_VERSION ?? packageManifest.version;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) throw new Error("Invalid Connect runtime version");
  return version;
};
/** The owner's pick of a kept version, made with `lifecycle upgrade`. Every other store follows it. */
export const chosenPath = () => join(dataDirectory(), "runtime", "chosen.json");
/** A switch that has started and not yet finished: written before any store moves, cleared after all have. */
export const switchIntentPath = () => join(dataDirectory(), "runtime", "switching.json");
/** Never silently turn a damaged owner selection into a request for this build. */
export const savedChoice = (): { version: string; over: string } | undefined => {
  const file = lstatSync(chosenPath(), { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.size > 4096 || file.nlink !== 1 || file.uid !== process.getuid?.()) throw new Error("Invalid saved Connect selection.");
  const value = JSON.parse(readFileSync(chosenPath(), "utf8"));
  if (![value?.version, value?.over].every(name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(name))) throw new Error("Invalid saved Connect selection.");
  return { version: value.version, over: value.over };
};
/** A build outside the selected pair is a new install. Check the selected assets before activation. */
export const serviceVersion = (): string => {
  const chosen = savedChoice();
  if (chosen && (chosen.over === runtimeVersion() || chosen.version === runtimeVersion())) return chosen.version;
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
export const assertBuildCompatible = (): void => {
  const problem = switchRefusal(dataDirectory(), { version: runtimeVersion(), schemaVersion: latestSchemaVersion });
  if (problem) throw new Error(problem);
};
/** A manifest's presence alone is not proof the two kept files are intact. */
export const assertKeptRuntime = (version: string): void => {
  const data = dataDirectory();
  const target = keptRuntimes(data).find((entry) => entry.version === version);
  if (!target) throw new Error("The selected Connect runtime is incomplete.");
  const problem = switchRefusal(data, target);
  if (problem) throw new Error(problem);
  const dir = join(data, "runtime", version);
  const manifest = JSON.parse(readFileSync(join(dir, "runtime-manifest.json"), "utf8")) as Record<string, unknown>;
  const conductor = join(dir, "conductor-runtime.cjs");
  const sidecar = join(dir, installedSidecarName);
  accessSync(sidecar, fsConstants.X_OK);
  if (!lstatSync(conductor).isFile() || fileSha(conductor) !== manifest.conductor_sha256 || fileSha(sidecar) !== manifest.sha256) throw new Error("The selected Connect runtime no longer matches its saved checksums.");
  // Legacy manifests did not record the hashes of the auxiliary files.
  const metadata = join(dir, "conductor-runtime-manifest.json");
  if (!lstatSync(metadata).isFile() || JSON.parse(readFileSync(metadata, "utf8")).sha256 !== manifest.conductor_sha256) throw new Error("The saved conductor manifest does not match its runtime.");
  if (isSea() && !lstatSync(join(dir, "pi-connect-extension.mjs")).isFile()) throw new Error("The saved Connect extension is missing.");
  if (manifest.runner_sha256 !== undefined) accessSync(join(dir, "connectd-runner"), fsConstants.X_OK);
  for (const [name, sha] of [["pi-connect-extension.mjs", manifest.pi_sha256], ["conductor-runtime-manifest.json", manifest.conductor_manifest_sha256], ["connectd-runner", manifest.runner_sha256]] as const) {
    if (sha !== undefined && (!lstatSync(join(dir, name)).isFile() || fileSha(join(dir, name)) !== sha)) throw new Error("A saved Connect runtime asset failed verification.");
  }
};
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
  if (!lstatSync(runtimeDirectory()).isDirectory()) throw new Error("Invalid Connect runtime directory");
  validateConductorSource();
  const files: (readonly [string, string])[] = [[conductorSourcePath(), installedConductorRuntimePath()], [conductorSourceManifestPath(), installedConductorManifestPath()]];
  // On Linux and a Mac the code runner's guard (apps/daemon/runner/connectd-runner.rs) ships beside the conductor.
  const runnerGuard = join(conductorSourceDirectory(), "connectd-runner"), installedGuard = join(runtimeDirectory(), "connectd-runner");
  const guarded = process.platform !== "win32" && existsSync(runnerGuard);
  if (guarded) accessSync(runnerGuard, fsConstants.X_OK);
  // A guard root owns came with a system package, the deb, whose AppArmor profile names its path.
  // A link keeps that path in force; a copy in the person's home would lose it.
  // An AppImage can present root-owned files from a temporary mount. A link
  // into it would break as soon as the desktop exits.
  const linkGuard = process.platform === "linux" && !process.env.APPIMAGE && guarded && lstatSync(runnerGuard).uid === 0;
  if (guarded && !linkGuard) files.push([runnerGuard, installedGuard]);
  const guardLinked = (): boolean => { try { return readlinkSync(installedGuard) === runnerGuard; } catch { return false; } };
  const ready = ([source, destination]: readonly [string, string]): boolean => {
    if (!existsSync(destination) || !lstatSync(destination).isFile()) return false;
    if (destination === installedGuard) try { accessSync(destination, fsConstants.X_OK); } catch { return false; }
    return fileSha(destination) === fileSha(source);
  };
  if ((!linkGuard || guardLinked()) && files.every(ready)) return false;
  for (const [source, destination] of files) {
    if (destination === installedGuard && process.platform === "darwin") await copyVerified(source, destination, "ditto", ["--noextattr", "--noqtn"]);
    else await copyVerified(source, destination, "cp", ["-p"]);
  }
  if (linkGuard && !guardLinked()) await replaceFile(installedGuard, (temporary) => symlinkSync(runnerGuard, temporary));
  return true;
};
const copyVerified = async (source: string, destination: string, copier: string, flags: readonly string[]): Promise<void> => {
  const expected = fileSha(source);
  await replaceFile(destination, async (temporary) => {
    await runOwnedCommand(copier, [...flags, source, temporary], { timeoutMs: 30_000, label: "daemon lifecycle runtime copy", stdio: "ignore" });
    if (!lstatSync(temporary).isFile() || fileSha(temporary) !== expected) throw new Error("The staged Connect runtime copy failed verification.");
    const fd = openSync(temporary, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  });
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
  await copyVerified(source, destination, copier, flags);
  return true;
};
/** Records what this build is, including the newest data schema it can read. */
export const writeRuntimeManifest = async (): Promise<void> => {
  const runner = join(runtimeDirectory(), "connectd-runner");
  const manifest = { schema: "ConnectRuntimeIdentityV1", version: runtimeVersion(), sha256: fileSha(installedSidecarPath()), conductor_sha256: fileSha(installedConductorRuntimePath()), schema_version: latestSchemaVersion,
    conductor_manifest_sha256: fileSha(installedConductorManifestPath()), pi_sha256: isSea() ? fileSha(installedPiExtensionPath()) : undefined,
    runner_sha256: lstatSync(runner, { throwIfNoEntry: false })?.isFile() ? fileSha(runner) : undefined };
  if (!lstatSync(runtimeManifestPath(), { throwIfNoEntry: false })?.isFile() || readFileSync(runtimeManifestPath(), "utf8") !== `${JSON.stringify(manifest)}\n`) await writeJson(runtimeManifestPath(), manifest);
};

/**
 * Points the stable helper path at this version's sidecar.
 *
 * An agent's file names this path, so an upgrade only moves the link and every
 * attached agent keeps asking the daemon that is running now.
 */
export const linkStableHelper = async (version = serviceVersion()): Promise<boolean> => {
  const target = join(version, installedSidecarName);
  try { if (readlinkSync(stableHelperPath()) === target) return false; } catch {}
  await replaceFile(stableHelperPath(), (temporary) => symlinkSync(target, temporary));
  return true;
};

/** Only a verified activation retires older generations. Never prune on a failed or interrupted switch. */
export const retireOlderRuntimes = (previous: string | undefined): void => {
  const current = linkedRuntime(dataDirectory());
  if (!previous || !current || current === previous) return;
  for (const kept of keptRuntimes(dataDirectory())) if (kept.version !== current && kept.version !== previous) {
    try {
      const dir = join(dataDirectory(), "runtime", kept.version);
      const assets = [installedSidecarName, "conductor-runtime.cjs", "conductor-runtime-manifest.json", "pi-connect-extension.mjs", "connectd-runner", "runtime-manifest.json"];
      if (readdirSync(dir).some(name => !assets.includes(name))) continue;
      for (const name of assets) removePath(join(dir, name));
      rmdirSync(dir);
    } catch { /* Keep it for the next upgrade. */ }
  }
};

/** The Pi bridge is a signed SEA asset, materialized beside its matching sidecar. */
export const installPiExtension = async (): Promise<boolean> => {
  const source = isSea() ? getAsset("pi-connect-extension.mjs", "utf8") : undefined;
  if (source === undefined) return false;
  const destination = installedPiExtensionPath();
  if (existsSync(destination) && lstatSync(destination).isFile() && readFileSync(destination, "utf8") === source) return false;
  await replaceFile(destination, (temporary) => writeFileSync(temporary, source, { mode: 0o600, flag: "wx", flush: true }));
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
export const writeJson = (path: string, value: unknown): Promise<void> => replaceFile(path, (temporary) => writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx", flush: true }));
