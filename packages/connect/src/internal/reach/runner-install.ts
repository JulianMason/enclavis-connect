/*
 * Set up this computer on a Mac with no Enclavis runner: Connect downloads the runner pinned for this
 * Mac, checks its digest before it unpacks one byte, unpacks it in its own data folder and links
 * ~/.local/bin/enclavis to it. The runner bridge then runs its service install as for any runner.
 * The runner's service install pins the version it runs from, so an installed version folder is never moved.
 * When the pin moves, Connect's own link moves to the new version's folder and the old folder stays.
 * Each version folder holds VERSION with the pin, the floor under the runner's own updates: its bin/enclavis
 * runs a staged update from <folder>.updates only when it is above that. Connect never touches <folder>.updates.
 * A platform with no pin gets a plain notice and no download.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import pins from "../../../../../sources/runtime-pins.json" with { type: "json" };
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { compareVersions } from "../update/update-verify.js";
import { downloadPinned } from "../upstream/pinned-program.js";

export const notAvailable = "The Enclavis runner is not available for this Mac yet.";
export const notConnects = "An enclavis command of your own is in ~/.local/bin, so Connect left it alone.";
// The runner carries its own Node and native modules: about 180 MB packed.
const downloadCap = 256 * 1024 ** 2;
const run = promisify(execFile);

interface RunnerPin { readonly url: string; readonly sha256: string; readonly version: string }
/** newer: the command Connect's link named before, when the pin moved down from its version. */
export interface PutRunner { readonly version: string; readonly folder: string; readonly newer?: { readonly version: string; readonly command: string } }

/** A pin Connect may use: https, or http on 127.0.0.1 for a scratch Connect's own pin, a sha256 and a version that is one folder name. */
const usable = (pin: unknown, scratch: boolean): RunnerPin | undefined => {
  const { url, sha256, version } = (typeof pin === "object" && pin !== null ? pin : {}) as Record<string, unknown>;
  if (typeof url !== "string" || typeof sha256 !== "string" || typeof version !== "string" || !URL.canParse(url)) return undefined;
  const at = new URL(url);
  const secure = at.protocol === "https:" || (scratch && at.protocol === "http:" && at.hostname === "127.0.0.1");
  return secure && /^[a-f0-9]{64}$/.test(sha256) && /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(version) ? { url, sha256, version } : undefined;
};

const pinned = async (): Promise<RunnerPin | undefined> => {
  const own = connectEnvironment.testRunnerPin();
  if (own === null) return undefined;
  if (own !== undefined) return usable(await readFile(own, "utf8").then(JSON.parse, () => undefined), true);
  return usable((pins.enclavis_runner as Readonly<Record<string, unknown>>)[`${process.platform}-${process.arch}`], false);
};

const linkPath = (): string => join(homedir(), ".local", "bin", "enclavis");
const runnerRoot = (): string => join(dataDirectory(), "runner");

/** Connect's own link points into its runner folder. Undefined when nothing is there, false for anything else. */
const ownLink = async (): Promise<boolean | undefined> => {
  try { return (await readlink(linkPath())).startsWith(join(runnerRoot(), sep)); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : false; }
};

/** True when ~/.local/bin/enclavis is Connect's own link to a version other than the pinned one. */
export const runnerBehind = async (): Promise<boolean> => {
  const pin = await pinned();
  const target = await readlink(linkPath()).catch(() => undefined);
  return pin !== undefined && target !== undefined && target.startsWith(join(runnerRoot(), sep)) && target !== join(runnerRoot(), pin.version, "enclavis-runner", "bin", "enclavis");
};

/** Why Set up this computer cannot put the runner here, in plain words, or undefined when it can. Nothing is downloaded. */
export const runnerNote = async (log: (line: Record<string, string>) => void): Promise<string | undefined> => {
  if (await pinned() === undefined) { log({ event: "runner_setup", outcome: "not_pinned" }); return notAvailable; }
  if (await ownLink() === false) { log({ event: "runner_setup", outcome: "left_alone" }); return notConnects; }
  return undefined;
};

/** True when a link in the unpacked tree points outside it. */
const linksOut = async (top: string): Promise<boolean> => {
  for (const entry of await readdir(top, { withFileTypes: true, recursive: true })) {
    if (!entry.isSymbolicLink()) continue;
    const target = resolve(entry.parentPath, await readlink(join(entry.parentPath, entry.name)));
    if (target !== top && !target.startsWith(join(top, sep))) return true;
  }
  return false;
};

/** Downloads, checks and unpacks the pinned runner into a temporary folder, then renames it into place in one step. */
const unpack = async (pin: RunnerPin, folder: string): Promise<void> => {
  await mkdir(runnerRoot(), { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(runnerRoot(), ".unpack-"));
  try {
    const archive = join(work, "runner.tar.gz");
    await downloadPinned(pin, archive, downloadCap);
    const { stdout } = await run("/usr/bin/tar", ["-tzf", archive], { maxBuffer: 64 * 1024 ** 2 });
    if (stdout.split("\n").some((name) => isAbsolute(name) || name.split("/").includes(".."))) throw new Error("entry_outside");
    const out = join(work, "out");
    await mkdir(out);
    await run("/usr/bin/tar", ["-xzf", archive, "-C", out]);
    if (await linksOut(out)) throw new Error("link_outside");
    if (!(await lstat(join(out, "enclavis-runner", "bin", "enclavis")).catch(() => undefined))?.isFile()) throw new Error("not_a_runner");
    await writeFile(join(out, "enclavis-runner", "VERSION"), `${pin.version}\n`);
    await mkdir(resolve(folder, ".."), { recursive: true, mode: 0o700 });
    await rename(join(out, "enclavis-runner"), folder);
  } finally { await rm(work, { recursive: true, force: true }); }
};

/**
 * One try to put the pinned runner on this Mac: unpacked once per version, then ~/.local/bin/enclavis made
 * or moved to it. Only Connect's own link is ever replaced. Each outcome is one log line. Returns what it put,
 * with the newer runner the link named before when the pin moved down.
 */
export const installRunner = async (log: (line: Record<string, string>) => void): Promise<PutRunner | undefined> => {
  const pin = await pinned();
  if (pin === undefined || await ownLink() === false) return undefined;
  const folder = join(runnerRoot(), pin.version, "enclavis-runner");
  try {
    if (await lstat(folder).catch(() => undefined) === undefined) await unpack(pin, folder);
    const link = linkPath();
    const command = join(folder, "bin", "enclavis");
    const before = await readlink(link).catch(() => undefined);
    const was = before?.startsWith(join(runnerRoot(), sep)) ? relative(runnerRoot(), before).split(sep)[0] : undefined;
    await mkdir(resolve(link, ".."), { recursive: true });
    // A new link fails if anything took the name meanwhile; Connect's own is replaced in one step.
    if (await ownLink() === undefined) await symlink(command, link);
    else {
      const next = join(resolve(link, ".."), `.enclavis-${randomUUID()}`);
      await symlink(command, next);
      await rename(next, link).catch(async (error: unknown) => { await rm(next, { force: true }); throw error; });
    }
    log({ event: "runner_setup", outcome: "installed", version: pin.version });
    return { version: pin.version, folder: await realpath(folder), ...(was !== undefined && compareVersions(pin.version, was) < 0 ? { newer: { version: was, command: before! } } : {}) };
  } catch (error) {
    const said = (error as Error).message;
    log({ event: "runner_setup", outcome: "refused", reason: /^[a-z_]+$/.test(said) ? said : (error as NodeJS.ErrnoException).code ?? "failed" });
    return undefined;
  }
};

/**
 * The runner's service install keeps a version it already has (an older npm install, say) and says it is
 * installed. So when that version's t3 in the runner's home runs from another folder, Connect runs service
 * uninstall and renames the version folder aside, never deleting it, before the bridge runs service install.
 */
export const setAsideOther = async (home: string, put: PutRunner, uninstall: () => Promise<unknown>, log: (line: Record<string, string>) => void): Promise<void> => {
  const version = join(home, "runtime", "versions", put.version);
  const t3 = await readFile(join(version, "t3"), "utf8").catch(() => undefined);
  if (t3 === undefined || t3.includes(join(put.folder, sep))) return;
  await uninstall();
  await rename(version, `${version}.replaced-${Date.now()}`);
  log({ event: "runner_setup", outcome: "set_aside", version: put.version });
};
