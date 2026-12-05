import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { copyDatabaseInto } from "../persistence/database-access.js";
import { OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { noteFault } from "../reports/report-faults.js";
import { appUpdateConfig, updateTransportAllowed, type AppUpdateConfigV1, type AppUpdateReasonV1 } from "./update-config.js";
import { bundleIdentity, codeDirectoryHash, codeSignatureProblem, compareVersions, isVersion, stableSignerRequirement, updateSignatureMatches } from "./update-verify.js";
import { createPlanSupersede } from "../plan-supersede.js";
import { createPlanLifecycle } from "../plan-lifecycle.js";
import { otherRuntime, type OtherRuntimeV1 } from "../lifecycle/runtime-versions.js";

const run = promisify(execFile);
const bundleIdentifier = "com.enclavis.connect";
// The update list names each Mac chip the way Tauri does.
const platform = process.arch === "x64" ? "darwin-x86_64" : "darwin-aarch64";
const planLifetimeMs = 10 * 60_000;
const backupsKept = 3;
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
  const file = createWriteStream(path, { mode: 0o600 });
  let status = 0;
  try {
    await sendOutbound({ url, method: "GET", timeoutMs: 30_000, overallTimeoutMs: 30 * 60_000, maximumBytes: 2 * 1024 ** 3, incremental: {
      head: (code) => { status = code; },
      chunk: (bytes) => { if (status < 200 || status > 299) return true; sha.update(bytes); blake.update(bytes); return file.write(bytes); },
      drain: async () => { await once(file, "drain"); },
    } });
  } finally { file.end(); await once(file, "close"); }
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
/** The app at a path by its name, version and signed code, or undefined when it is a link or cannot be read. */
const appIdentity = async (path: string): Promise<{ readonly identifier: string; readonly version: string; readonly code: string } | undefined> => {
  if (isLink(path)) return undefined;
  const identity = await bundleIdentity(path);
  const code = await codeDirectoryHash(path);
  return identity === undefined || code === undefined ? undefined : { ...identity, code };
};

const extractApp = async (dmg: string, work: string): Promise<string> => {
  const mount = join(work, "mount");
  mkdirSync(mount);
  await run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mount, dmg], { timeout: 120_000 });
  try {
    const apps = readdirSync(mount).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) refuse("The update does not hold exactly one app.");
    const staged = join(work, "incoming.app");
    await run("/usr/bin/ditto", [join(mount, apps[0]), staged], { timeout: 300_000 });
    return staged;
  } finally { await run("/usr/bin/hdiutil", ["detach", mount, "-force"], { timeout: 60_000 }).then(() => rmdirSync(mount)).catch(() => undefined); }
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

/** The new app's own service must start and report the version it was built as. Only the exact build that was checked is started. */
const healthProblem = async (path: string, version: string, previousPath: string, code: string): Promise<string | undefined> => {
  const problem = await bundleProblem(path, version, previousPath);
  if (problem !== undefined) return problem;
  if (isLink(path) || await codeDirectoryHash(path) !== code) return "The new version changed after Connect checked it, so Connect did not start it.";
  try {
    const { stdout } = await run(join(path, "Contents", "MacOS", "connectd"), ["lifecycle", "version"], { timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "" } });
    return stdout.trim() === version ? undefined : "The new version's service reported a different version.";
  } catch { return "The new version's service did not start."; }
};

export const createAppUpdater = ({ database, dataDirectory }: { readonly database: DatabaseSync; readonly dataDirectory: string }): AppUpdater => {
  /** The download stays in `work` until the owner answers. Nothing opened from it before then is used. */
  type HeldPlan = { readonly plan: Extract<AppUpdatePlanV1, { status: "ready" }>; readonly planDigest: string; readonly config: AppUpdateConfigV1; readonly work: string; readonly signature: string; readonly updateCode: string; readonly installedCode: string };
  const plans = createPlanLifecycle<HeldPlan, AppUpdateResultV1>({ failed: () => result("failed", "Connect could not finish the update. The previous version is still installed.") });
  const root = join(dataDirectory, "updates");
  const preparing = new Set<string>();
  let busy = false;
  /** Closes a plan nobody took, with its files, so a late confirmation is told why. */
  const discard = (planId: string): void => {
    const held = plans.plan(planId);
    if (held === undefined) return;
    rmSync(held.work, { recursive: true, force: true });
    plans.close(planId, supersede.withdrew(planId) ? result("failed", "A newer update check replaced this one. Nothing changed.", { reason: "plan_withdrawn" }) : result("failed", "This update plan has expired or changed. Check for updates again."));
  };
  const supersede = createPlanSupersede(plans.isOpen, discard);
  const sweep = (): void => {
    for (const [planId, held] of plans.plans()) if (Date.parse(held.plan.expiresAt) <= Date.now()) discard(planId);
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) if (!plans.isOpen(name) && !preparing.has(name) && !busy && !existsSync(join(root, name, "connect.sqlite"))) rmSync(join(root, name), { recursive: true, force: true });
  };
  /** Keeps the newest `kept` update folders that `which` picks, each with its copy of Connect's data from before that update, and lets older ones go. */
  const pruneBackups = (which: (dir: string) => boolean, kept: number): void => {
    const held = readdirSync(root).map((name) => join(root, name)).filter((dir) => existsSync(join(dir, "connect.sqlite")) && which(dir));
    held.sort((a, b) => statSync(join(b, "connect.sqlite")).mtimeMs - statSync(join(a, "connect.sqlite")).mtimeMs);
    for (const dir of held.slice(kept)) rmSync(dir, { recursive: true, force: true });
  };
  /**
   * Whether the app now at the install path is the one the update set out to replace.
   * When it is, folders of updates that did not land, which hold no previous app, keep only the newest for diagnosis.
   */
  const restored = async (installPath: string, version: string): Promise<boolean> => {
    const identity = await bundleIdentity(installPath);
    if (identity?.identifier !== bundleIdentifier || identity.version !== version) return false;
    try { pruneBackups((dir) => !readdirSync(dir).some((name) => name.startsWith("previous-")), 1); } catch { /* an old folder left behind does no harm */ }
    return true;
  };
  const lost = result("failed", "Connect could not finish the update, and it could not put the previous version back in place. Install Connect again from the Enclavis website.");
  /** Swaps the held update in. */
  const install = async (held: HeldPlan): Promise<AppUpdateResultV1> => {
    busy = true;
    const { plan, config, work, signature, updateCode, installedCode } = held;
    const previous = join(work, `previous-${basename(config.installPath)}`);
    const backup = join(work, "connect.sqlite");
    try {
      // The approval is for the download that was checked. Its bytes are checked again
      // and opened into a new folder that only this attempt made, just before the swap.
      const dmg = join(work, "update.dmg");
      const digests = await fileDigests(dmg);
      if (digests?.sha256 !== plan.artifactSha256 || !updateSignatureMatches(config.publicKey, signature, digests.blake2b512)) return result("failed", "The downloaded update changed after Connect checked it. Nothing was replaced. Check for updates again.");
      const fresh = join(work, `apply-${randomUUID()}`);
      mkdirSync(fresh, { mode: 0o700 });
      const staged = await extractApp(dmg, fresh);
      rmSync(dmg, { force: true });
      const stagedProblem = isLink(staged) ? "The update was refused because it is a link to another app." : await bundleProblem(staged, plan.toVersion, config.installPath) ?? (await codeDirectoryHash(staged) !== updateCode ? "The update is not the app Connect checked." : undefined);
      if (stagedProblem !== undefined) return result("failed", `${stagedProblem} Nothing was replaced. Check for updates again.`);
      if (!copyDatabaseInto(database, backup)) return result("failed", "Connect could not make a sound copy of its data. Nothing was replaced.");
      // The app to be replaced is the one that was checked, read again just before it moves.
      const current = await appIdentity(config.installPath);
      if (current?.identifier !== bundleIdentifier || current.version !== plan.fromVersion || current.code !== installedCode) { rmSync(backup, { force: true }); return result("failed", "The installed app changed since the update was checked. Nothing was replaced. Check for updates again."); }
      renameSync(config.installPath, previous);
      renameSync(staged, config.installPath);
      rmSync(fresh, { recursive: true, force: true });
      const problem = await healthProblem(config.installPath, plan.toVersion, previous, updateCode);
      if (problem === undefined) {
        try { pruneBackups((dir) => existsSync(join(dir, basename(previous))), backupsKept); } catch { /* an old backup left behind does no harm */ }
        return result("applied", `Connect ${plan.toVersion} is installed. Restart Connect to use it.`, { version: plan.toVersion, backup: { app: previous, database: backup } });
      }
      renameSync(config.installPath, join(work, "refused.app"));
      renameSync(previous, config.installPath);
      return await restored(config.installPath, plan.fromVersion) ? result("rolled_back", `${problem} Connect put version ${plan.fromVersion} back. Your data was not changed.`, { version: plan.fromVersion }) : lost;
    } catch {
      // Whatever stopped the swap, the previous app goes back in place and the app it replaced moves aside.
      try {
        if (existsSync(previous) && existsSync(config.installPath)) renameSync(config.installPath, join(work, "refused.app"));
        if (existsSync(previous)) renameSync(previous, config.installPath);
      } catch { /* the check below tells the owner */ }
      return await restored(config.installPath, plan.fromVersion) ? result("failed", "Connect could not finish the update. The previous version is still installed.") : lost;
    } finally { busy = false; }
  };
  return {
    kept: async () => {
      const held = existsSync(root) ? readdirSync(root).map((name) => join(root, name)).filter((dir) => existsSync(join(dir, "connect.sqlite"))) : [];
      const found = await Promise.all(held.map(async (dir) => {
        const app = readdirSync(dir).find((name) => name.startsWith("previous-"));
        const identity = app === undefined || isLink(join(dir, app)) ? undefined : await bundleIdentity(join(dir, app));
        return identity === undefined ? undefined : { version: identity.version, at: statSync(join(dir, "connect.sqlite")).mtime.toISOString() };
      }));
      return { schema: "ConnectUpdateKeptV1", kept: found.filter((item) => item !== undefined).sort((a, b) => b.at.localeCompare(a.at)), other: otherRuntime(dataDirectory) ?? null };
    },
    prepare: async (session) => {
      const holdNewest = supersede.claim();
      sweep();
      const configured = appUpdateConfig();
      if (configured.status !== "ready") return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: configured.reason, ...(configured.reasonCode === undefined ? {} : { reasonCode: configured.reasonCode }) };
      const { config } = configured;
      const installed = await appIdentity(config.installPath);
      if (installed?.identifier !== bundleIdentifier || !isVersion(installed.version)) return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: "Connect could not read the installed app's version." };
      const planId = randomUUID();
      const work = join(root, planId);
      mkdirSync(work, { recursive: true, mode: 0o700 });
      preparing.add(planId);
      try {
        if (statSync(work).dev !== statSync(dirname(config.installPath)).dev) refuse("Connect's data and the app are on different disks, so the update cannot be swapped in safely.");
        const answer = await sendOutbound({ url: config.manifestUrl, method: "GET", timeoutMs: 15_000, overallTimeoutMs: 30_000, maximumBytes: 64 * 1024 });
        if (answer.status !== 200) refuse("The update server did not answer.");
        const manifest = parseManifest(answer.body);
        if (compareVersions(manifest.version, installed.version) <= 0) { rmSync(work, { recursive: true, force: true }); return { schema: "ConnectUpdatePlanV1", status: "current", reason: "Connect is up to date.", installedVersion: installed.version }; }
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
        const problem = await bundleProblem(staged, manifest.version, config.installPath);
        if (problem !== undefined) refuse(problem);
        const updateCode = await codeDirectoryHash(staged) ?? refuse("Connect could not read the update's signature.");
        rmSync(staged, { recursive: true, force: true });
        const sameSigner = await stableSignerRequirement(config.installPath).then((requirement) => requirement !== undefined, () => false);
        const checks = ["The download matches the update list.", "The update is signed with Connect's update key.", sameSigner ? "The new app is signed by the same certificate as the app you have." : "The new app's signature is intact. The app you have is a test build, so its signer was not compared."];
        const base = { planId, expiresAt: new Date(Date.now() + planLifetimeMs).toISOString(), fromVersion: installed.version, toVersion: manifest.version, artifactSha256: manifest.sha256, releaseMode: config.releaseMode, checks };
        const plan = { schema: "ConnectUpdatePlanV1" as const, status: "ready" as const, ...base, planDigest: createHash("sha256").update(JSON.stringify({ ...base, installPath: config.installPath })).digest("hex") };
        plans.open(planId, { plan, planDigest: plan.planDigest, config, work, signature: manifest.signature, updateCode, installedCode: installed.code });
        setTimeout(() => discard(planId), planLifetimeMs).unref();
        holdNewest(session, [], planId);
        return plan;
      } catch (error) {
        rmSync(work, { recursive: true, force: true });
        if (!(error instanceof OutboundTransportError) && !(error instanceof UpdateRefusal && error.message === "The update server did not answer.")) noteFault("update", "updater", error, { reproduce: ["Check for updates from the Connect window."] });
        return { schema: "ConnectUpdatePlanV1", status: "unavailable", reason: error instanceof UpdateRefusal ? error.message : "Connect could not check for an update.", ...(error instanceof UpdateRefusal && error.reasonCode !== undefined ? { reasonCode: error.reasonCode } : {}), installedVersion: installed.version };
      } finally { preparing.delete(planId); }
    },
    apply: async (confirmation) => {
      sweep();
      const already = await plans.answered(confirmation.planId, confirmation);
      if (already !== undefined) return already;
      // A confirmed plan ends with its first answer, so the same confirmation sent again is told it again.
      return await plans.take(confirmation.planId, (held) => held.planDigest === confirmation.planDigest, async (held) => {
        if (confirmation.decision === "deny" || busy) rmSync(held.work, { recursive: true, force: true });
        return confirmation.decision === "deny" ? result("failed", "You declined the update. Nothing changed.", { reason: "owner_denied" })
          : busy ? result("failed", "Another update was being applied, so this one did not start. Check for updates again.")
          : await install(held).then((done) => {
            if (done.status !== "applied") noteFault("update", "installer", Object.assign(new Error(done.message), { name: `UpdateInstall_${done.status}` }), { reproduce: [`Apply the update from ${held.plan.fromVersion} to ${held.plan.toVersion}.`] });
            return done;
          });
      }) ?? result("failed", "This update plan has expired or changed. Check for updates again.");
    },
  };
};
