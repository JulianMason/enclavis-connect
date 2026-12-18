import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { copyDatabaseInto } from "../persistence/database-access.js";
import { OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { noteFault } from "../reports/report-faults.js";
import { appUpdateConfig, updateTransportAllowed, type AppUpdateConfigV1, type AppUpdateReasonV1 } from "./update-config.js";
import { bundleIdentity, codeDirectoryHash, codeSignatureIntact, codeSignatureProblem, compareVersions, isVersion, stableSignerRequirement, updateSignatureMatches } from "./update-verify.js";
import { createPlanSupersede } from "../plan-supersede.js";
import { createPlanLifecycle } from "../plan-lifecycle.js";
import { otherRuntime, type OtherRuntimeV1 } from "../lifecycle/runtime-versions.js";
import { withLifecycleLock } from "../lifecycle/owner-lock.js";

const run = promisify(execFile);
const bundleIdentifier = "com.enclavis.connect";
// The update list names each Mac chip the way Tauri does.
const platform = process.arch === "x64" ? "darwin-x86_64" : "darwin-aarch64";
const planLifetimeMs = 10 * 60_000;
const backupsKept = 3;
/** The refusal shown when the update server answers without the update list. Expected, so not reported as a fault. */
const updateListUnavailable = "The update list is not available right now. Connect was not changed. Check for updates again later.";
/** Servers other than the update list's own that an update may come from. None today: a release puts its download beside its list. */
const downloadHosts: readonly string[] = [];

/** `reason` is the sentence to show. `reasonCode` names the cause when a window words it for itself. */
export type AppUpdatePlanV1 =
  | { readonly schema: "ConnectUpdatePlanV1"; readonly status: "unavailable" | "current"; readonly reason: string; readonly reasonCode?: AppUpdateReasonV1; readonly installedVersion?: string }
  | { readonly schema: "ConnectUpdatePlanV1"; readonly status: "ready"; readonly planId: string; readonly planDigest: string; readonly expiresAt: string; readonly fromVersion: string; readonly toVersion: string; readonly artifactSha256: string; readonly releaseMode: boolean; readonly checks: readonly string[] };
export type AppUpdateResultV1 = { readonly schema: "ConnectUpdateResultV1"; readonly status: "applied" | "rolled_back" | "failed"; readonly message: string; readonly reason?: AppUpdateReasonV1; readonly version?: string; readonly backup?: { readonly app: string; readonly database: string } };
export interface AppUpdater {
  /** `session` names the owner session asking. Its newer plan for the same subject withdraws its older open one. */
  prepare(session: string | undefined): Promise<AppUpdatePlanV1>;
  apply(confirmation: { readonly planId: string; readonly planDigest: string; readonly decision: "approve" | "deny" }): Promise<AppUpdateResultV1>;
  /** The versions Connect keeps from before its updates, newest first, each with when it was set aside. Reads only this Mac. */
  kept(): Promise<AppUpdateKeptV1>;
}
export type AppUpdateKeptV1 = { readonly schema: "ConnectUpdateKeptV1"; readonly kept: readonly { readonly version: string; readonly at: string }[]; readonly other: OtherRuntimeV1 | null };

class UpdateRefusal extends Error { override name = "UpdateRefusal"; constructor(message: string, readonly reasonCode?: AppUpdateReasonV1) { super(message); } }
const refuse = (message: string, reasonCode?: AppUpdateReasonV1): never => { throw new UpdateRefusal(message, reasonCode); };
const result = (status: AppUpdateResultV1["status"], message: string, extra: Partial<AppUpdateResultV1> = {}): AppUpdateResultV1 => ({ schema: "ConnectUpdateResultV1", status, message, ...extra });

const parseManifest = (body: string): { version: string; url: string; signature: string; sha256: string } => {
  let value: Record<string, unknown>;
  try { value = JSON.parse(body) as Record<string, unknown>; } catch { return refuse("The update server sent something that is not an update list."); }
  const entry = (value.platforms as Record<string, Record<string, unknown>> | undefined)?.[platform];
  const { url, signature, artifact_sha256: sha256 } = entry ?? {};
  if (value.schema !== "ConnectUpdaterManifestV1" || typeof value.version !== "string" || !isVersion(value.version) || typeof url !== "string" || typeof signature !== "string" || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return refuse("The update list is not one Connect can read.");
  return { version: value.version, url, signature, sha256 };
};

const download = async (url: string, path: string): Promise<{ sha256: string; blake2b512: Buffer }> => {
  const sha = createHash("sha256");
  const blake = createHash("blake2b512");
  const handle = await open(path, "wx", 0o600);
  const file = handle.createWriteStream({ flush: true });
  // Observe failures immediately: a disk error can arrive while waiting for the next network chunk.
  const closed = finished(file).then(() => undefined, (error: Error) => error);
  let status = 0;
  try {
    await sendOutbound({ url, method: "GET", timeoutMs: 30_000, overallTimeoutMs: 30 * 60_000, maximumBytes: 2 * 1024 ** 3, incremental: {
      head: (code) => { status = code; },
      chunk: (bytes) => { if (file.destroyed) throw new Error("Update download stopped"); if (status < 200 || status > 299) return true; sha.update(bytes); blake.update(bytes); return file.write(bytes); },
      drain: async () => { if (file.destroyed) throw new Error("Update download stopped"); await once(file, "drain"); },
    } });
  } finally { file.end(); const failure = await closed; if (failure) throw failure; }
  if (status < 200 || status > 299) refuse("The update could not be downloaded.");
  return { sha256: sha.digest("hex"), blake2b512: blake.digest() };
};

/** The digests of a file already on disk, read again from its bytes. */
const fileDigests = async (path: string): Promise<{ sha256: string; blake2b512: Buffer } | undefined> => {
  const sha = createHash("sha256");
  const blake = createHash("blake2b512");
  try { for await (const chunk of createReadStream(path)) { sha.update(chunk as Buffer); blake.update(chunk as Buffer); } } catch { return undefined; }
  return { sha256: sha.digest("hex"), blake2b512: blake.digest() };
};
const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const fileId = (path: string, directory = false): string => {
  const stat = lstatSync(path, { bigint: true });
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error("Invalid update file");
  return `${stat.dev}:${stat.ino}`;
};
const directoryId = (path: string): string => fileId(path, true);
/** Only clean a bundle on its staging volume. Never recurse onto a nested mount. */
const removeBundle = (app: string, expected: string): void => {
  const volume = lstatSync(dirname(app), { bigint: true }).dev;
  const inspect = (path: string): void => {
    const file = lstatSync(path, { bigint: true });
    if (file.dev !== volume) throw new Error("Unexpected volume in Connect update");
    if (file.isDirectory()) for (const name of readdirSync(path)) inspect(join(path, name));
  };
  if (directoryId(app) !== expected) throw new Error("Unexpected Connect update directory");
  inspect(app);
  if (directoryId(app) !== expected) throw new Error("Connect update directory changed");
  rmSync(app, { recursive: true });
};
// Service diagnostics: never log confirmation material, paths or URLs.
const updateEvent = (id: string, stage: string, status?: string, artifact?: string, manifest?: string): void => {
  console.error(JSON.stringify({ event: "connect_update", at: Date.now(), pid: process.pid, attempt: createHash("sha256").update(id).digest("hex"), stage, status, artifact, manifest }));
};
const helperFor = (app: string) => join(app, "Contents", "Resources", "resources", "connectd-runner");
const placeApp = async (app: string, source: string, id: string, destination: string): Promise<boolean> => {
  try { await run(helperFor(app), ["place-app", source, id, destination], { timeout: 15_000 }); }
  catch { /* Resolve a lost acknowledgement using both names. */ }
  return !lstatSync(source, { throwIfNoEntry: false }) && directoryId(destination) === id;
};
const exchange = async (originalPath: string, original: string, incomingPath: string, incoming: string): Promise<boolean> => {
  // Always run the verified original's helper, including on rollback. A lost
  // process acknowledgement does not say which side of the exchange we are on.
  const helper = helperFor(originalPath);
  try { await run(helper, ["swap-apps", originalPath, original, incomingPath, incoming], { timeout: 15_000 }); }
  catch { /* The names below settle the outcome. */ }
  return directoryId(originalPath) === incoming && directoryId(incomingPath) === original;
};
/** The app at a path by its name, version and signed code, or undefined when it is a link or cannot be read. */
const appIdentity = async (path: string): Promise<{ readonly identifier: string; readonly version: string; readonly code: string } | undefined> => {
  if (isLink(path)) return undefined;
  const identity = await bundleIdentity(path);
  const code = await codeDirectoryHash(path);
  return identity === undefined || code === undefined ? undefined : { ...identity, code };
};

const extractApp = async (dmg: string, work: string): Promise<string> => {
  const workId = directoryId(work);
  const mount = join(work, "mount");
  mkdirSync(mount);
  await run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount, dmg], { timeout: 120_000 });
  try {
    const apps = readdirSync(mount).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) refuse("The update does not hold exactly one app.");
    const staged = join(work, "incoming.app");
    if (!lstatSync(join(mount, apps[0])).isDirectory() || lstatSync(staged, { throwIfNoEntry: false })) refuse("The update needs an empty staging location.");
    mkdirSync(staged, { mode: 0o700 });
    const stagedId = directoryId(staged);
    try {
      await run("/usr/bin/ditto", [join(mount, apps[0]), staged], { timeout: 300_000 });
      if (directoryId(work) !== workId || directoryId(staged) !== stagedId) refuse("The staging location changed during extraction.");
    } catch (error) {
      if (directoryId(work) === workId) removeBundle(staged, stagedId);
      throw error;
    }
    return staged;
  } finally {
    await run("/usr/bin/hdiutil", ["detach", mount, "-force"], { timeout: 60_000 });
    if (lstatSync(mount, { throwIfNoEntry: false })) rmdirSync(mount);
  }
};

/** Why an app at this path is not the build the plan names, or undefined. The installed app sets which signer the update must have. */
const bundleProblem = async (path: string, version: string, installedPath: string): Promise<string | undefined> => {
  const identity = await bundleIdentity(path);
  if (identity?.identifier !== bundleIdentifier) return "The update is not Enclavis Connect.";
  if (identity.version !== version) return "The update's version is not the one the update list names.";
  if (!existsSync(join(path, "Contents", "MacOS", "connectd"))) return "The update is missing Connect's background service.";
  const problem = await codeSignatureProblem(path, installedPath);
  return problem === undefined ? undefined : `The update was refused because ${problem}.`;
};

/** Probe the signed executable before restart. Live daemon identity is checked by lifecycle. */
const healthProblem = async (path: string, version: string, previousPath: string, code: string): Promise<string | undefined> => {
  const problem = await bundleProblem(path, version, previousPath);
  if (problem !== undefined) return problem;
  if (isLink(path) || await codeDirectoryHash(path) !== code) return "The new version changed after Connect checked it, so Connect did not start it.";
  try {
    const { stdout } = await run(join(path, "Contents", "MacOS", "connectd"), ["lifecycle", "version"], { timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" } });
    return stdout.trim() === version ? undefined : "The new version's service reported a different version.";
  } catch { return "The new version's service did not start."; }
};

export const createAppUpdater = ({ database, verifyIdentity, dataDirectory }: { readonly database: DatabaseSync; readonly verifyIdentity: () => void; readonly dataDirectory: string }): AppUpdater => {
  /** The download stays in `work` until the owner answers. Nothing opened from it before then is used. */
  type HeldPlan = { readonly plan: Extract<AppUpdatePlanV1, { status: "ready" }>; readonly planDigest: string; readonly config: AppUpdateConfigV1; readonly work: string; readonly workId: string; readonly original: string; readonly signature: string; readonly updateCode: string; readonly installedCode: string };
  const plans = createPlanLifecycle<HeldPlan, AppUpdateResultV1>({ failed: () => result("failed", "Connect could not confirm the update. Check the installed version before retrying.") });
  const root = join(dataDirectory, "updates");
  const directories = (): string[] => {
    if (!lstatSync(root, { throwIfNoEntry: false })) return [];
    if (!lstatSync(root).isDirectory()) throw new Error("Invalid Connect update folder");
    return readdirSync(root, { withFileTypes: true }).filter(entry => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.name)).map(entry => {
      if (!entry.isDirectory()) throw new Error("Invalid Connect update plan folder");
      return join(root, entry.name);
    });
  };
  const pendingSwap = (dir: string): boolean => !!lstatSync(join(dir, "swap-pending"), { throwIfNoEntry: false });
  const interrupted = (): boolean => directories().some(pendingSwap);
  // A failed detach can leave a volume mounted under a work directory. Never
  // recurse through it or delete a possible backup during cancellation.
  const cleanup = (dir: string, expected?: string): void => {
    try {
      if (!lstatSync(dir).isDirectory() || (expected && directoryId(dir) !== expected)) return;
      const owned = join(dir, "staging-id");
      const marker = lstatSync(owned);
      if (!marker.isFile() || marker.nlink !== 1 || marker.size > 128 || readFileSync(owned, "utf8") !== directoryId(dir)) return;
      // An interrupted extraction can leave an arbitrary directory under a
      // familiar name. Only unlink known regular staging files in a sweep.
      const names = readdirSync(dir);
      for (const name of names) {
        const file = lstatSync(join(dir, name));
        if (name !== "staging-id" && name !== "update.dmg" || !file.isFile() || file.nlink !== 1) return;
      }
      if (names.includes("update.dmg")) rmSync(join(dir, "update.dmg"));
      rmSync(owned);
      rmdirSync(dir);
    } catch { /* Leave it for a later sweep. */ }
  };
  const preparing = new Set<string>();
  let busy = false;
  /** Closes a plan nobody took, with its files, so a late confirmation is told why. */
  const discard = (planId: string): void => {
    const held = plans.plan(planId);
    if (held === undefined) return;
    const withdrawn = supersede.withdrew(planId);
    plans.close(planId, withdrawn ? result("failed", "A newer update check replaced this one. Nothing changed.", { reason: "plan_withdrawn" }) : result("failed", "This update plan has expired or changed. Check for updates again."));
    updateEvent(planId, withdrawn ? "withdrawn" : "expired", "failed");
    cleanup(held.work, held.workId);
  };
  const supersede = createPlanSupersede(plans.isOpen, discard);
  const sweep = (): void => {
    for (const [planId, held] of plans.plans()) if (Date.parse(held.plan.expiresAt) <= Date.now()) discard(planId);
    if (!busy) for (const dir of directories()) if (!plans.isOpen(basename(dir)) && !preparing.has(basename(dir))) cleanup(dir);
  };
  // Only this attempt's settled receipt can identify a backup. Leave legacy,
  // incomplete and foreign folders alone, even when their names look right.
  const retained = (dir: string, refused = false) => {
    try {
      const receipt = join(dir, "settled.json");
      const marker = lstatSync(receipt);
      if (pendingSwap(dir) || !marker.isFile() || marker.nlink !== 1 || marker.size > 4096) return;
      const saved = JSON.parse(readFileSync(receipt, "utf8"));
      if (typeof saved.previous !== "string" || basename(saved.previous) !== saved.previous || !/^previous-.+\.app$/.test(saved.previous)) return;
      if (![saved.original, saved.incoming].every(id => typeof id === "string" && /^\d+:\d+$/.test(id)) || saved.original === saved.incoming) return;
      if (![saved.updateCode, saved.installedCode].every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) return;
      const name = refused ? "refused.app" : saved.previous;
      const app = join(dir, name), db = join(dir, "connect.sqlite");
      const code = refused ? saved.updateCode : saved.installedCode;
      if (saved.work !== directoryId(dir) || fileId(db) !== saved.database || lstatSync(db).size === 0 || lstatSync(db).nlink !== 1 || directoryId(app) !== (refused ? saved.incoming : saved.original)) return;
      return { dir, name, app, id: refused ? saved.incoming : saved.original, code, at: statSync(db).mtime.toISOString() };
    } catch { return; }
  };
  const pruneBackups = async (current: string, refused: boolean): Promise<void> => {
    const newest = retained(current, refused);
    if (!newest || !await codeSignatureIntact(newest.app) || await codeDirectoryHash(newest.app) !== newest.code) return;
    const older = directories().filter(dir => dir !== current).flatMap(dir => retained(dir, refused) ?? []).sort((a, b) => b.at.localeCompare(a.at));
    let preserved = 1;
    for (const item of older) {
      const bundle = await appIdentity(item.app);
      if (bundle?.identifier !== bundleIdentifier || !isVersion(bundle.version) || bundle.code !== item.code || !await codeSignatureIntact(item.app)) continue;
      const checked = retained(item.dir, refused);
      if (checked?.app !== item.app || checked.code !== item.code || !readdirSync(item.dir).every(name => [item.name, "connect.sqlite", "settled.json"].includes(name))) continue;
      if (!refused && preserved++ < backupsKept) continue;
      if (retained(current, refused)?.code !== newest.code) return;
      removeBundle(item.app, item.id);
      rmSync(join(item.dir, "connect.sqlite"));
      rmSync(join(item.dir, "settled.json"));
      rmdirSync(item.dir);
    }
  };
  const lost = result("failed", "Connect could not verify the installed app after the update. Check the app and the saved copies in the updates folder before restarting.");
  /** Swaps the held update in. */
  const install = async (held: HeldPlan): Promise<AppUpdateResultV1> => {
    const { plan, config, work, signature, updateCode, installedCode } = held;
    const previous = join(work, `previous-${basename(config.installPath)}`);
    const backup = join(work, "connect.sqlite");
    const pending = join(work, "swap-pending");
    let attempted = false;
    let discardStaged: (() => void) | undefined;
    try {
      // The approval is for the download that was checked. Its bytes are checked again
      // and opened into a new folder that only this attempt made, just before the swap.
      if (interrupted() || lstatSync(join(dataDirectory, "runtime", "switching.json"), { throwIfNoEntry: false }) || directoryId(work) !== held.workId || directoryId(config.installPath) !== held.original) return lost;
      if (Date.parse(plan.expiresAt) <= Date.now()) return result("failed", "The update plan expired while waiting for Connect. Check for updates again.");
      const dmg = join(work, "update.dmg");
      const dmgId = fileId(dmg);
      const digests = await fileDigests(dmg);
      if (digests?.sha256 !== plan.artifactSha256 || !updateSignatureMatches(config.publicKey, signature, digests.blake2b512)) {
        if (digests) updateEvent(plan.planId, "altered");
        return result("failed", "The downloaded update changed after Connect checked it. Nothing was replaced. Check for updates again.");
      }
      if (directoryId(work) !== held.workId || fileId(dmg) !== dmgId) return lost;
      const fresh = join(work, `apply-${randomUUID()}`);
      mkdirSync(fresh, { mode: 0o700 });
      const freshId = directoryId(fresh);
      const staged = await extractApp(dmg, fresh);
      if (directoryId(work) !== held.workId || directoryId(fresh) !== freshId || fileId(dmg) !== dmgId) return lost;
      rmSync(dmg);
      const original = directoryId(config.installPath);
      const incoming = directoryId(staged);
      discardStaged = () => {
        if (directoryId(work) !== held.workId || directoryId(fresh) !== freshId || directoryId(staged) !== incoming || pendingSwap(work)) return;
        removeBundle(staged, incoming);
        rmdirSync(fresh);
      };
      const occupied = (path: string): boolean => !!lstatSync(path, { throwIfNoEntry: false });
      const receipt = join(work, "settled.json");
      if ([previous, backup, pending, receipt, join(work, "refused.app")].some(occupied)) {
        updateEvent(plan.planId, "occupied");
        return result("failed", "The backup location is occupied. Nothing was replaced.");
      }
      const stagedProblem = isLink(staged) ? "The update was refused because it is a link to another app." : await bundleProblem(staged, plan.toVersion, config.installPath) ?? (await codeDirectoryHash(staged) !== updateCode ? "The update is not the app Connect checked." : undefined);
      if (stagedProblem !== undefined) return result("failed", `${stagedProblem} Nothing was replaced. Check for updates again.`);
      // Do not start a swap with an app we would refuse to put back.
      verifyIdentity();
      if (occupied(backup) || !copyDatabaseInto(database, backup)) return result("failed", "Connect could not make a sound copy of its data. Nothing was replaced.");
      const databaseId = fileId(backup);
      // The app to be replaced is the one that was checked, read again just before it moves.
      const current = await appIdentity(config.installPath);
      if (current?.identifier !== bundleIdentifier || current.version !== plan.fromVersion || current.code !== installedCode || held.original !== original) return result("failed", "The installed app changed since the update was checked. Nothing was replaced. Check for updates again.");
      if (!await codeSignatureIntact(config.installPath) || occupied(previous) || directoryId(config.installPath) !== original || directoryId(staged) !== incoming) return result("failed", "An app or backup path changed during the update. Nothing was replaced.");
      // Reserve the backup name before activation. After the exchange it holds
      // the original even if the daemon is interrupted before health returns.
      if (directoryId(work) !== held.workId || directoryId(fresh) !== freshId || fileId(backup) !== databaseId || lstatSync(backup).size === 0) return lost;
      const record = JSON.stringify({ original, incoming, installedCode, updateCode, previous: basename(previous), database: databaseId, work: held.workId });
      verifyIdentity();
      if (Date.parse(plan.expiresAt) <= Date.now()) return result("failed", "The update plan expired before the app could be replaced. Check for updates again.");
      writeFileSync(pending, record, { flag: "wx", mode: 0o600, flush: true });
      const markerId = fileId(pending);
      const checkRecord = () => {
        verifyIdentity();
        const copy = lstatSync(backup);
        if (fileId(pending) !== markerId || lstatSync(pending).size !== Buffer.byteLength(record) || readFileSync(pending, "utf8") !== record || directoryId(work) !== held.workId || directoryId(fresh) !== freshId || fileId(backup) !== databaseId || copy.size === 0 || copy.nlink !== 1) throw new Error("Update record changed");
      };
      const settle = () => {
        checkRecord();
        rmdirSync(fresh);
        rmSync(join(work, "staging-id"));
        linkSync(pending, receipt);
        rmSync(pending);
      };
      attempted = true;
      if (!await placeApp(config.installPath, staged, incoming, previous)) {
        if (directoryId(config.installPath) !== original || directoryId(staged) !== incoming || !await codeSignatureIntact(config.installPath) || await codeDirectoryHash(config.installPath) !== installedCode) return lost;
        checkRecord();
        if (directoryId(config.installPath) !== original || directoryId(staged) !== incoming) return lost;
        rmSync(pending);
        removeBundle(staged, incoming);
        rmdirSync(fresh);
        return result("failed", "Could not reserve the backup. The previous version is still installed. Use the signed installer to update.");
      }
      checkRecord();
      if (directoryId(config.installPath) !== original || directoryId(previous) !== incoming) return lost;
      const expired = Date.parse(plan.expiresAt) <= Date.now();
      if (expired || !await exchange(config.installPath, original, previous, incoming)) {
        if (directoryId(config.installPath) !== original || directoryId(previous) !== incoming) return lost;
        if (!await placeApp(config.installPath, previous, incoming, staged)) return lost;
        checkRecord();
        if (directoryId(config.installPath) !== original || !await codeSignatureIntact(config.installPath) || await codeDirectoryHash(config.installPath) !== installedCode) return lost;
        checkRecord();
        if (directoryId(config.installPath) !== original || directoryId(staged) !== incoming) return lost;
        rmSync(pending);
        removeBundle(staged, incoming);
        rmdirSync(fresh);
        if (expired) return result("failed", "The update plan expired before the exchange. The previous version is still installed.");
        updateEvent(plan.planId, "exchange-refused");
        return result("failed", "The app could not be exchanged. The previous version is still installed. Use the signed installer to update.");
      }
      updateEvent(plan.planId, "exchanged");
      let problem: string | undefined;
      let verified = false;
      try {
        problem = await healthProblem(config.installPath, plan.toVersion, previous, updateCode);
        if (problem === "The new version's service reported a different version.") updateEvent(plan.planId, "wrong-version");
        if (problem === undefined && await codeSignatureIntact(previous) && await codeDirectoryHash(previous) === installedCode && await codeSignatureIntact(config.installPath) && await codeDirectoryHash(config.installPath) === updateCode && directoryId(config.installPath) === incoming && directoryId(previous) === original) {
          verified = true;
        }
      } catch { /* A failed swap and a failed health check need the same recovery. */ }
      if (verified) {
        settle();
        await pruneBackups(work, false).catch(() => { /* Keep unconfirmed backups. */ });
        return result("applied", `Connect ${plan.toVersion} is installed. Restart Connect to use it.`, { version: plan.toVersion, backup: { app: previous, database: backup } });
      }

      // Only restore our original signed build, and never move aside another installation.
      checkRecord();
      const saved = await appIdentity(previous);
      if (saved?.identifier !== bundleIdentifier || saved.version !== plan.fromVersion || saved.code !== installedCode || !await codeSignatureIntact(previous)) return lost;
      checkRecord();
      if (directoryId(previous) !== original || directoryId(config.installPath) !== incoming || !await exchange(previous, original, config.installPath, incoming)) return lost;
      if (!await codeSignatureIntact(config.installPath) || await codeDirectoryHash(config.installPath) !== installedCode || directoryId(config.installPath) !== original || directoryId(previous) !== incoming || occupied(join(work, "refused.app"))) return lost;
      if (!await placeApp(config.installPath, previous, incoming, join(work, "refused.app"))) return lost;
      if (!await codeSignatureIntact(config.installPath) || await codeDirectoryHash(config.installPath) !== installedCode || directoryId(config.installPath) !== original || directoryId(join(work, "refused.app")) !== incoming) return lost;
      settle();
      await pruneBackups(work, true).catch(() => { /* Keep unconfirmed backups. */ });
      return problem === undefined ? result("failed", "Connect could not finish the update. The previous version is still installed.")
        : result("rolled_back", `${problem} Connect put version ${plan.fromVersion} back. The live database was not replaced.`, { version: plan.fromVersion });
    } catch {
      return attempted ? lost : result("failed", "Connect could not finish the update. Nothing was replaced.");
    } finally {
      if (!attempted) try { discardStaged?.(); } catch { /* Unknown contents stay for inspection. */ }
    }
  };
  return {
    kept: async () => {
      const held = directories().flatMap(dir => retained(dir) ?? []);
      const found = await Promise.all(held.map(async ({ dir, app, code, at }) => {
        const identity = await appIdentity(app);
        if (identity?.identifier !== bundleIdentifier || identity.code !== code || !isVersion(identity.version) || !await codeSignatureIntact(app) || retained(dir)?.code !== code) return;
        return { version: identity.version, at };
      }));
      const other = process.platform === "darwin" && !interrupted() && !busy && !lstatSync(join(dataDirectory, "runtime", "switching.json"), { throwIfNoEntry: false }) ? otherRuntime(dataDirectory) : undefined;
      return { schema: "ConnectUpdateKeptV1", kept: found.filter((item) => item !== undefined).sort((a, b) => b.at.localeCompare(a.at)), other: other ?? null };
    },
    prepare: async (session) => {
      const holdNewest = supersede.claim();
      sweep();
      if (busy || interrupted()) return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: busy ? "Connect is applying an update." : lost.message };
      const configured = appUpdateConfig();
      if (configured.status !== "ready") return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: configured.reason, ...(configured.reasonCode === undefined ? {} : { reasonCode: configured.reasonCode }) };
      const { config } = configured;
      const installed = await appIdentity(config.installPath);
      if (installed?.identifier !== bundleIdentifier || !isVersion(installed.version)) return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: "Connect could not read the installed app's version." };
      if (!await codeSignatureIntact(config.installPath) || config.releaseMode && !await stableSignerRequirement(config.installPath).catch(() => undefined)) return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: "Connect could not verify the installed app's signature." };
      const planId = randomUUID();
      const work = join(root, planId);
      const original = directoryId(config.installPath);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      mkdirSync(work, { mode: 0o700 });
      const workId = directoryId(work);
      preparing.add(planId);
      try {
        writeFileSync(join(work, "staging-id"), workId, { flag: "wx", mode: 0o600 });
        if (statSync(work).dev !== statSync(dirname(config.installPath)).dev) refuse("Connect's data and the app are on different disks, so the update cannot be swapped in safely.");
        const answer = await sendOutbound({ url: config.manifestUrl, method: "GET", timeoutMs: 15_000, overallTimeoutMs: 30_000, maximumBytes: 64 * 1024 });
        if (answer.status !== 200) refuse(updateListUnavailable);
        const manifest = parseManifest(answer.body);
        const releaseManifest = config.releaseMode ? createHash("sha256").update(answer.body).digest("hex") : undefined;
        if (compareVersions(manifest.version, installed.version) <= 0) { cleanup(work, workId); return { schema: "ConnectUpdatePlanV1", status: "current", reason: "Connect is up to date.", installedVersion: installed.version }; }
        let artifactUrl: URL;
        try { artifactUrl = new URL(manifest.url); } catch { return refuse("The update list points to an address that is not valid."); }
        if (!updateTransportAllowed(artifactUrl, config.releaseMode)) refuse("The update must be downloaded over HTTPS.", "download_insecure");
        if (artifactUrl.host !== new URL(config.manifestUrl).host && !downloadHosts.includes(artifactUrl.host)) refuse(`The update list points to a download on ${artifactUrl.hostname}, a server Connect does not get updates from, so Connect did not download it. Check for updates again later. If this happens again, install the newest Connect from the Enclavis website.`);
        const dmg = join(work, "update.dmg");
        const digests = await download(manifest.url, dmg);
        if (digests.sha256 !== manifest.sha256) refuse("The downloaded update does not match the update list.");
        if (!updateSignatureMatches(config.publicKey, manifest.signature, digests.blake2b512)) refuse("The update was refused because it is not signed with Connect's update key.");
        // This copy is opened only to check it and is then removed. Approval opens the kept download again.
        const staged = await extractApp(dmg, work);
        const stagedId = directoryId(staged);
        let updateCode: string;
        try {
          const problem = await bundleProblem(staged, manifest.version, config.installPath);
          if (problem !== undefined) {
            if (problem.includes("not signed by the same signer")) updateEvent(planId, "wrong-signer", "unavailable", digests.sha256, releaseManifest);
            refuse(problem);
          }
          updateCode = await codeDirectoryHash(staged) ?? refuse("Connect could not read the update's signature.");
        } finally {
          if (directoryId(work) !== workId || directoryId(staged) !== stagedId) refuse("An app changed during the update check.");
          removeBundle(staged, stagedId);
        }
        if (directoryId(config.installPath) !== original) refuse("An app changed during the update check.");
        const sameSigner = await stableSignerRequirement(config.installPath).then((requirement) => requirement !== undefined, () => false);
        const checks = ["The download matches the update list.", "The update is signed with Connect's update key.", sameSigner ? "The new app is signed by the same certificate as the app you have." : "The new app's signature is intact. The app you have is a test build, so its signer was not compared."];
        const base = { planId, expiresAt: new Date(Date.now() + planLifetimeMs).toISOString(), fromVersion: installed.version, toVersion: manifest.version, artifactSha256: manifest.sha256, releaseMode: config.releaseMode, checks };
        const plan = { schema: "ConnectUpdatePlanV1" as const, status: "ready" as const, ...base, planDigest: createHash("sha256").update(JSON.stringify({ ...base, installPath: config.installPath })).digest("hex") };
        plans.open(planId, { plan, planDigest: plan.planDigest, config, work, workId, original, signature: manifest.signature, updateCode, installedCode: installed.code });
        setTimeout(() => discard(planId), planLifetimeMs).unref();
        holdNewest(session, [], planId);
        updateEvent(planId, "ready", "ready", digests.sha256, releaseManifest);
        return plan;
      } catch (error) {
        cleanup(work, workId);
        if (!(error instanceof OutboundTransportError) && !(error instanceof UpdateRefusal && error.message === updateListUnavailable)) noteFault("update", "updater", error, { reproduce: ["Check for updates from the Connect window."] });
        return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: error instanceof UpdateRefusal ? error.message : "Connect could not check for an update.", ...(error instanceof UpdateRefusal && error.reasonCode !== undefined ? { reasonCode: error.reasonCode } : {}), installedVersion: installed.version };
      } finally { preparing.delete(planId); }
    },
    apply: async (confirmation) => {
      sweep();
      const already = await plans.answered(confirmation.planId, confirmation);
      if (already !== undefined) {
        if (confirmation.decision === "approve") updateEvent(confirmation.planId, "replay", already.status);
        return already;
      }
      const openPlan = plans.plan(confirmation.planId);
      if (openPlan && confirmation.decision === "approve" && openPlan.planDigest !== confirmation.planDigest) updateEvent(confirmation.planId, "wrong-digest", "failed");
      // A confirmed plan ends with its first answer, so the same confirmation sent again is told it again.
      return await plans.take(confirmation.planId, (held) => held.planDigest === confirmation.planDigest && Date.parse(held.plan.expiresAt) > Date.now() && (confirmation.decision === "approve" || confirmation.decision === "deny"), async (held) => {
        if (confirmation.decision === "deny" || busy) cleanup(held.work, held.workId);
        if (confirmation.decision === "deny") {
          updateEvent(confirmation.planId, "denied", "failed");
          return result("failed", "You declined the update. Nothing changed.", { reason: "owner_denied" });
        }
        if (busy) return result("failed", "Another update was being applied, so this one did not start. Check for updates again.");
        busy = true;
        try {
          const done = await withLifecycleLock(() => install(held));
          updateEvent(confirmation.planId, "finished", done.status);
          if (done.status !== "applied") noteFault("update", "installer", Object.assign(new Error(done.message), { name: `UpdateInstall_${done.status}` }), { reproduce: [`Apply the update from ${held.plan.fromVersion} to ${held.plan.toVersion}.`] });
          return done;
        } finally { busy = false; cleanup(held.work, held.workId); }
      }) ?? result("failed", "This update plan has expired or changed. Check for updates again.");
    },
  };
};
