import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, resolve, join } from "node:path";
import { access, realpath, stat } from "node:fs/promises";
import type { HerdrProvenanceV1, WorkbenchPaneRefusalV1, WorkbenchSnapshotV1, WorkbenchUpdatePlanV1, WorkbenchUpdateResultV1 } from "../../contracts/types.js";
import type { AgentAttachmentLeafV1 } from "../../agent-access/index.js";
import type { AgentPaneV1 } from "../agents/agent-adapter.js";
import { shownPath } from "../agents/adapters/owned-file.js";
import { COMMAND_TIMEOUT_MS, commandEnvironment, execFileAsync, launchEnvironment, runHerdrApi, SYSTEM_PATH, text } from "./herdr-command.js";
import { HERDR_OPENCODE_FILES, hasCurrentOpenCodeIntegration, installCurrentOpenCodeIntegration, type OpenCodeIntegrationInstall } from "./herdr-opencode-integration.js";
import { type HerdrOpenOutcome, openInPane, type PaneHarness } from "./herdr-panes.js";
import { digest, inspectBinary, type Inspection, inspectUpdateCandidate, installHerdrRelease, managedHerdrPath, stableManifest, UPDATE_INSPECTION_TTL_MS } from "./herdr-release.js";
import { ensureServer, openHerdrClient, SERVER_START_TIMEOUT_MS, type ServerReadiness, type ServerState, serverState } from "./herdr-server.js";
import { createPlanSupersede } from "../plan-supersede.js";
import { createPlanLifecycle } from "../plan-lifecycle.js";

const FOLDER_HANDLE_TTL_MS = 10 * 60 * 1000;
const HERDR_PROVENANCE: HerdrProvenanceV1 = { source: "herdr", expectedRevision: "065ef9d6a531c49fb8bee7e818ef837065b21ee9", update: "direct_handoff" };
const UPDATE_PLAN_TTL_MS = 30_000;
type FolderHandle = { readonly path: string; readonly device: bigint; readonly inode: bigint; readonly expiresAt: number };
export type HerdrFolderHandleResult = { readonly status: "issued"; readonly folderHandle: string } | { readonly status: "unavailable"; readonly reason: "folder_missing_or_replaced" | "folder_not_directory" | "folder_access_denied" };
export type HerdrUpdatePlan = WorkbenchUpdatePlanV1;
export type HerdrUpdateResult = WorkbenchUpdateResultV1;
type HerdrAttachmentLeaf = AgentAttachmentLeafV1;
/** An open refused before any pane was touched. */
export type HerdrRefusal = Exclude<HerdrOpenOutcome, { readonly paneId: string }>;
/** A harness cleared to open in a pane, with the pane server it opens in. */
export type PreparedPane = { readonly binaryPath: string; readonly harness: PaneHarness; readonly leaf: HerdrAttachmentLeaf; readonly environment: Readonly<Record<string, string>>; readonly readiness: ServerReadiness };

export interface HerdrHost {
  snapshot(): Promise<WorkbenchSnapshotV1>;
  /** `session` names the owner session asking. Its newer plan for the same subject withdraws its older open one. */
  prepareUpdate(session: string | undefined): Promise<HerdrUpdatePlan>;
  applyUpdate(planId: string, confirmation: { readonly planId: string; readonly planDigest: string; readonly decision: "approve" | "deny" }): Promise<HerdrUpdateResult>;
  issueFolderHandle(folderPath: string): Promise<HerdrFolderHandleResult>;
  openAgentPane(input: { readonly folderHandle: string; readonly agentKind: string }): Promise<HerdrOpenOutcome>;
  /** Spends a folder handle: the folder it names, if it is still the same folder. */
  takeFolder(folderHandle: string): Promise<string | HerdrRefusal>;
  /** Clears a harness to open in a pane in this folder, with the pane server it opens in. */
  preparePane(agentKind: string, folder: string): Promise<PreparedPane | HerdrRefusal>;
  /** Puts Herdr's OpenCode files in place for the OpenCode attachment that is live now, once per attachment generation.
   *  `again` is a change the owner confirmed, such as a Repair that keeps the generation, so it tries once more. */
  settleOpenCode(again?: boolean): Promise<void>;
}

const agentLaunchEnvironment = async (harness: PaneHarness, leaf: HerdrAttachmentLeaf): Promise<Readonly<Record<string, string>> | undefined> => {
  const kind = harness.kind;
  const direct = basename(leaf.executablePath) === kind ? [dirname(leaf.executablePath)] : [];
  const configured = (process.env.PATH ?? "").split(delimiter).filter((value) => value.length > 0);
  for (const directory of new Set([...direct, ...configured, ...SYSTEM_PATH.split(delimiter)])) {
    try {
      if (await realpath(join(directory, kind)) === leaf.executablePath) return {
        PATH: `${directory}:${SYSTEM_PATH}`,
        ...(harness.configEnvironment === undefined ? {} : {
          [harness.configEnvironment.file]: leaf.configPath,
          [harness.configEnvironment.folder]: dirname(leaf.configPath),
        }),
      };
    }
    catch { /* This search path entry does not own the certified executable. */ }
  }
  return undefined;
};


/** Only a harness that fetches its pass through the credential helper runs in a
 *  pane: a pass in its environment would outlive it in the pane server. */
const isAttachmentLeaf = async (leaf: HerdrAttachmentLeaf | undefined, folder?: string): Promise<boolean> => {
  if (leaf === undefined || leaf.credentialHelper !== true || (leaf.environment !== undefined && Object.keys(leaf.environment).length > 0) || leaf.grantTokenEnvironmentVariable !== undefined || !Number.isSafeInteger(leaf.attachmentGeneration) || leaf.attachmentGeneration < 1 || !text(leaf.installationVersion) || !isAbsolute(leaf.executablePath) || !isAbsolute(leaf.configPath) || !Array.isArray(leaf.argv) || leaf.argv.length === 0 || !leaf.argv.every(text) || leaf.argv[0] !== leaf.executablePath || !isAbsolute(leaf.cwd)) return false;
  try {
    if (!(await stat(leaf.executablePath)).isFile() || await realpath(leaf.executablePath) !== leaf.executablePath) return false;
    return folder === undefined || await realpath(leaf.cwd) === folder;
  } catch {
    return false;
  }
};
const listed = (paths: readonly string[]): string => { const shown = paths.map(shownPath); return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`; };
/** What an integration install that did not settle left behind, said for the owner. */
type FailedInstall = Extract<OpenCodeIntegrationInstall, { readonly status: "failed" }>;
const wroteSaid = (written: readonly string[]): string => written.length === 0 ? "Herdr changed no files." : `Herdr wrote ${listed(written)}.`;
const unsettled = (install: FailedInstall): string => [
  wroteSaid(install.written),
  install.mismatched.length === 0 ? "" : `${listed(install.mismatched)} ${install.mismatched.length === 1 ? "is" : "are"} not what the Harness Orchestration Pane needs.`,
].filter(Boolean).join(" ");
const unsettledFix = (install: FailedInstall): string => install.reason === "opencode_profile_not_canonical"
  ? "Make the OpenCode settings folder a plain folder, not a link, then repair again."
  : install.reason === "opencode_integration_not_settled" && install.mismatched.length > 0
    ? `Move ${listed(install.mismatched)} out of the folder, so Herdr writes ${install.mismatched.length === 1 ? "it as a plain file" : "them as plain files"}, then repair again.`
    : "Repair again. If it fails again, check for a Connect update.";
/** Where the Harness Orchestration Pane changes OpenCode, for a plan to name before it runs. */
const integrationChanges = (leaf: HerdrAttachmentLeaf): readonly string[] => [
  `Herdr writes its OpenCode files again: ${listed(HERDR_OPENCODE_FILES.map((file) => join(dirname(leaf.configPath), file)))}.`,
  "Your own OpenCode settings and plugins stay as they are.",
];

const sameAttachmentLeaf = (left: HerdrAttachmentLeaf, right: HerdrAttachmentLeaf): boolean => left.attachmentGeneration === right.attachmentGeneration
  && left.installationVersion === right.installationVersion
  && left.executablePath === right.executablePath
  && left.configPath === right.configPath
  && left.cwd === right.cwd
  && JSON.stringify(left.argv) === JSON.stringify(right.argv);

export const createHerdrHost = (options: { readonly panes: ReadonlyMap<string, AgentPaneV1>; readonly attachmentLeaf?: (agentId: string, cwd?: string) => Promise<HerdrAttachmentLeaf | undefined> }): HerdrHost => {
  const compatibleAgentIds = [...options.panes].flatMap(([agentId, pane]) => pane.opens ? [agentId] : []);
  const refusedAgents = [...options.panes].flatMap(([agentId, pane]) => pane.opens ? [] : [{ agentId, reason: pane.reason, cause: pane.cause, fix: pane.fix, ...(pane.startsInTerminal ? { startsInTerminal: true as const } : {}) }]);
  /* The harness whose sessions Herdr reports through its OpenCode integration. */
  const integrated = [...options.panes].find((entry): entry is [string, PaneHarness] => entry[1].opens && entry[1].integration === "opencode");
  const integrationLeaf = async (): Promise<HerdrAttachmentLeaf | undefined> => {
    const leaf = integrated === undefined ? undefined : await options.attachmentLeaf?.(integrated[0]);
    return await isAttachmentLeaf(leaf) ? leaf : undefined;
  };
  /* Herdr's OpenCode files are part of an OpenCode attachment, as its attach plan says. They go in when the
     attach settles, and whenever Connect sees a live attachment whose files are not current: one made from the
     command line with no app open, one from before a restart, one from before an update. Each attachment
     generation gets one try on its own, so a failed install is reported and left for Repair, never repeated.
     Files found current count as that try, so a later edit by the owner is reported until a Repair.
     A Repair keeps the generation, so a change the owner confirms forgets that try and makes another. */
  const installs = new Map<number, OpenCodeIntegrationInstall>();
  const attempts = new Map<number, Promise<void>>();
  const settleAttachment = async (binaryPath: string, leaf: HerdrAttachmentLeaf, again = false): Promise<void> => {
    const generation = leaf.attachmentGeneration;
    if (again && !attempts.has(generation)) installs.delete(generation);
    if (installs.has(generation)) return;
    const running = attempts.get(generation);
    if (running !== undefined) return running;
    const attempt = (async () => {
      if (await hasCurrentOpenCodeIntegration(leaf)) { installs.set(generation, { status: "settled", written: [] }); return; }
      installs.set(generation, await installCurrentOpenCodeIntegration(binaryPath, leaf));
      snapshotCache = undefined;
    })().finally(() => attempts.delete(generation));
    attempts.set(generation, attempt);
    return attempt;
  };
  const staleRefusal = (agentId: string, leaf: HerdrAttachmentLeaf): WorkbenchPaneRefusalV1 => {
    const install = installs.get(leaf.attachmentGeneration);
    return install?.status === "failed"
      ? { agentId, reason: "herdr_integration_unavailable", cause: `Connect set up OpenCode for the Harness Orchestration Pane, but it did not settle. ${unsettled(install)}`, fix: `${unsettledFix(install)} Repair is in Needs you.` }
      : { agentId, reason: "herdr_integration_unavailable", cause: `OpenCode needs the current Harness Orchestration Pane setup in ${shownPath(dirname(leaf.configPath))}.`, fix: "Open Needs you and choose Repair." };
  };
  const handles = new Map<string, FolderHandle>();
  type HeldUpdate = Extract<HerdrUpdatePlan, { readonly status: "ready" }> & { readonly targetProtocol: number; readonly integrationLeaf?: HerdrAttachmentLeaf };
  const updateFailed: HerdrUpdateResult = { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_update_failed", detail: "Try again. If it fails again, check for a Connect update." };
  const expiredUpdate: HerdrUpdateResult = { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_or_expired_update_plan" };
  /* A plan that expired or was withdrawn leaves memory; only its answer stays, bounded, so a late confirmation is told it ran out.
     A confirmed plan keeps its last answer the same way, and while its change runs it is still held, so a newer plan cannot withdraw it. */
  const plans = createPlanLifecycle<HeldUpdate, HerdrUpdateResult>({ failed: () => updateFailed });
  const closeUpdate = (planId: string): void => plans.close(planId, { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "plan_expired" });
  const dropExpiredUpdates = (): void => { const now = Date.now(); for (const [planId, update] of plans.plans()) if (Date.parse(update.expiresAt) <= now) closeUpdate(planId); };
  setInterval(dropExpiredUpdates, UPDATE_PLAN_TTL_MS).unref();
  const supersede = createPlanSupersede(plans.isOpen, closeUpdate);
  /* The one Herdr change running now. Two at once would replace the same binary or write the same OpenCode files together. */
  let applying: { readonly planId: string; readonly planDigest: string; readonly answer: Promise<HerdrUpdateResult> } | undefined;
  let snapshotCache: { readonly at: number; readonly value: WorkbenchSnapshotV1 } | undefined;
  let serverStartAttempt: Promise<ServerReadiness> | undefined;
  const ensureInstanceServer = (binaryPath: string, expectedVersion: string, environment: Readonly<Record<string, string>>): Promise<ServerReadiness> => {
    serverStartAttempt ??= ensureServer(binaryPath, expectedVersion, environment).finally(() => { serverStartAttempt = undefined; });
    return serverStartAttempt;
  };
  const purgeExpiredHandles = () => { const now = Date.now(); for (const [key, handle] of handles) if (handle.expiresAt <= now) handles.delete(key); };
  const takeFolder = async (folderHandle: string): Promise<string | HerdrRefusal> => {
    purgeExpiredHandles();
    const handle = handles.get(folderHandle);
    if (handle === undefined || handle.expiresAt <= Date.now()) return { status: "unavailable", reason: "folder_handle_expired" };
    handles.delete(folderHandle);
    try {
      const [folder, details] = await Promise.all([realpath(handle.path), stat(handle.path, { bigint: true })]);
      if (!details.isDirectory() || folder !== handle.path || details.dev !== handle.device || details.ino !== handle.inode) return { status: "unavailable", reason: "folder_missing_or_replaced" };
      await access(handle.path, constants.R_OK | constants.X_OK);
    }
    catch (error) { const code = (error as { code?: string }).code; return { status: "unavailable", reason: code === "EACCES" || code === "EPERM" ? "folder_access_denied" : "folder_missing_or_replaced" }; }
    return handle.path;
  };
  const preparePane = async (agentKind: string, folder: string): Promise<PreparedPane | HerdrRefusal> => {
    const harness = options.panes.get(agentKind);
    if (harness === undefined) return { status: "unsupported", reason: "native_session_incompatible" };
    if (!harness.opens) return { status: "unsupported", reason: harness.reason, cause: harness.cause, fix: harness.fix };
    const leaf = await options.attachmentLeaf?.(agentKind, folder);
    if (!await isAttachmentLeaf(leaf, folder) || leaf === undefined) return { status: "unavailable", reason: "attachment_not_active" };
    const environment = await agentLaunchEnvironment(harness, leaf);
    if (environment === undefined) return { status: "unavailable", reason: "agent_or_herdr_version_drift" };
    const inspection = await inspectBinary();
    if ("reason" in inspection) return inspection.reason === "herdr_response_unknown" ? { status: "unknown", reason: "open_outcome_unknown" } : { status: "unavailable", reason: inspection.reason };
    const readiness = await ensureInstanceServer(inspection.path, inspection.version, environment);
    if ((readiness === "already_running" || readiness === "started") && harness.integration === "opencode") {
      await settleAttachment(inspection.path, leaf);
      if (!await hasCurrentOpenCodeIntegration(leaf)) { const { reason, cause, fix } = staleRefusal(agentKind, leaf); return { status: "unsupported", reason, cause, fix }; }
    }
    return { binaryPath: inspection.path, harness, leaf, environment, readiness };
  };
  /** Runs one confirmed Herdr change. Only `applyUpdate` calls it, one change at a time. */
  const runUpdate = async (plan: HeldUpdate): Promise<HerdrUpdateResult> => {
    try {
      const manifest = await stableManifest();
      if (manifest === undefined) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_manifest_unavailable" };
      let settledPath: string;
      let serverBefore: ServerState = "absent";
      if (plan.operation === "install") {
        await installHerdrRelease(plan, manifest);
        settledPath = plan.targetPath;
      } else if (plan.observedPath === undefined || plan.observedVersion === undefined || plan.observedDigest === undefined) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_plan" };
      else {
        settledPath = plan.observedPath;
        if (plan.strategy === "direct_handoff" || plan.strategy === "integration_repair") {
          const managed = await managedHerdrPath();
          if (plan.observedPath !== managed || await realpath(plan.observedPath) !== managed || !(await stat(plan.observedPath)).isFile() || await digest(plan.observedPath) !== plan.observedDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_observed_bytes_changed" };
        } else if (plan.strategy === "homebrew") {
          if (await digest(plan.observedPath) !== plan.observedDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_observed_bytes_changed" };
        } else return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_strategy" };
        /* A Repair after an update whose OpenCode setup failed can find the old server still running, so it hands off too. */
        serverBefore = await serverState(plan.observedPath, plan.observedVersion, 1_000);
        if (plan.operation !== "repair") {
          if (plan.strategy === "direct_handoff") await execFileAsync(plan.observedPath, ["update", "--handoff"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
          else if (plan.command?.length === 3 && plan.command[1] === "upgrade" && plan.command[2] === "herdr") await execFileAsync(plan.command[0], [plan.command[1], plan.command[2]], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" });
          else return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_update_strategy" };
        }
      }
      const settledDigest = await digest(settledPath);
      const { stdout: settledVersionOutput } = await execFileAsync(settledPath, ["--version"], { cwd: homedir(), env: commandEnvironment(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" });
      const settledVersion = /herdr\s+(\d+\.\d+\.\d+)/i.exec(settledVersionOutput)?.[1];
      if (settledVersion !== plan.targetVersion || settledDigest !== plan.targetDigest) return { schema: "WorkbenchUpdateResultV1", status: "pending", reason: "herdr_update_not_yet_settled" };
      if (plan.integration !== undefined) {
        const plannedLeaf = plan.integrationLeaf;
        const currentLeaf = await integrationLeaf();
        if (plannedLeaf === undefined || currentLeaf === undefined || !sameAttachmentLeaf(plannedLeaf, currentLeaf) || currentLeaf.attachmentGeneration !== plan.integration.attachmentGeneration || createHash("sha256").update(currentLeaf.configPath).digest("hex") !== plan.integration.configPathDigest) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "opencode_attachment_changed" };
        const install = await installCurrentOpenCodeIntegration(settledPath, currentLeaf);
        installs.set(currentLeaf.attachmentGeneration, install);
        if (install.status === "failed") return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: install.reason, detail: `${unsettled(install)} ${unsettledFix(install)}` };
        const settledLeaf = await integrationLeaf();
        if (settledLeaf === undefined || !sameAttachmentLeaf(currentLeaf, settledLeaf)) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "opencode_attachment_changed", detail: `${wroteSaid(install.written)} Repair again.` };
      }
      if (serverBefore !== "absent") {
        let runtimeState = await serverState(settledPath, plan.targetVersion, 1_000);
        if (runtimeState !== "running") {
          try { await runHerdrApi("server.live_handoff", { expected_protocol: plan.targetProtocol, expected_version: plan.targetVersion, import_exe: settledPath }); } catch { /* Poll the postcondition because handoff can close the old socket before replying. */ }
          const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            runtimeState = await serverState(settledPath, plan.targetVersion, 500);
            if (runtimeState === "running") break;
          }
        }
        if (runtimeState !== "running" && launchEnvironment() === "isolated") {
          const leaf = await integrationLeaf();
          const environment = leaf === undefined || integrated === undefined ? undefined : await agentLaunchEnvironment(integrated[1], leaf);
          if (environment !== undefined) {
            const recovery = await ensureServer(settledPath, plan.targetVersion, environment);
            if (recovery === "already_running" || recovery === "started") runtimeState = "running";
          }
        }
        if (runtimeState !== "running") return { schema: "WorkbenchUpdateResultV1", status: "pending", reason: "herdr_server_handoff_not_settled" };
      }
      return { schema: "WorkbenchUpdateResultV1", status: "settled", version: settledVersion, digest: plan.targetDigest };
    } catch { return updateFailed; }
    finally { snapshotCache = undefined; }
  };
  return {
    settleOpenCode: async (again = false) => {
      const inspection = await inspectBinary();
      if ("reason" in inspection) return;
      const leaf = await integrationLeaf().catch(() => undefined);
      if (leaf !== undefined) await settleAttachment(inspection.path, leaf, again);
      snapshotCache = undefined;
    },
    snapshot: async () => {
      // ponytail: the pane installs and drives the macOS build only; Herdr's Windows zip (ConPTY) is not wired yet.
      if (process.platform === "win32") return { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_platform_asset_unavailable", desktopOnly: true, provenance: HERDR_PROVENANCE };
      if (snapshotCache !== undefined && Date.now() - snapshotCache.at < UPDATE_INSPECTION_TTL_MS) return snapshotCache.value;
      const manifest = await stableManifest();
      const found = await inspectBinary();
      // A Workbench Connect cannot use, with no managed copy beside it, is fixed
      // by installing the verified release, so it is reported as not installed.
      const unusable = "reason" in found && found.reason !== "herdr_not_installed" && found.reason !== "herdr_update_available";
      const candidate = unusable && manifest !== undefined ? await inspectUpdateCandidate(manifest) : undefined;
      const inspection: Inspection = candidate !== undefined && "operation" in candidate && candidate.operation === "install" ? { reason: "herdr_not_installed" } : found;
      const leaf = "reason" in inspection ? undefined : await integrationLeaf();
      const server = "reason" in inspection ? undefined : await serverState(inspection.path, inspection.version, 1_000);
      if (leaf !== undefined && !("reason" in inspection)) await settleAttachment(inspection.path, leaf);
      /* A stale OpenCode setup keeps only OpenCode out of the pane; every other harness still opens. */
      const stale = leaf !== undefined && integrated !== undefined && !await hasCurrentOpenCodeIntegration(leaf) ? staleRefusal(integrated[0], leaf) : undefined;
      const value: WorkbenchSnapshotV1 = "reason" in inspection
        ? { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: inspection.reason === "herdr_response_unknown" ? "herdr_incompatible" : inspection.reason, desktopOnly: true, provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version, ...(inspection.reason === "herdr_update_available" ? { updateAvailable: true as const } : {}) }
        : server === "absent" || server === "running"
          ? { schema: "WorkbenchSnapshotV1", status: "ready", desktopOnly: true, compatibleAgentIds: stale === undefined ? compatibleAgentIds : compatibleAgentIds.filter((agentId) => agentId !== stale.agentId), refusedAgents: stale === undefined ? refusedAgents : [...refusedAgents, stale], provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version, ...(inspection.version !== manifest?.version ? { updateAvailable: true as const } : {}) }
          : { schema: "WorkbenchSnapshotV1", status: "unavailable", reason: "herdr_incompatible", desktopOnly: true, provenance: HERDR_PROVENANCE, observedVersion: inspection.version, targetVersion: manifest?.version };
      snapshotCache = { at: Date.now(), value };
      return value;
    },
    prepareUpdate: async (session) => {
      if (process.platform === "win32") return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_platform_asset_unavailable" };
      const holdNewest = supersede.claim();
      const manifest = await stableManifest();
      dropExpiredUpdates();
      if (manifest === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_manifest_unavailable" };
      const inspection = await inspectUpdateCandidate(manifest);
      if ("reason" in inspection) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: inspection.reason };
      const target = manifest.assets;
      if (target === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_platform_asset_unavailable" };
      const attachmentLeaf = await integrationLeaf();
      const repairLeaf = attachmentLeaf !== undefined && !await hasCurrentOpenCodeIntegration(attachmentLeaf) ? attachmentLeaf : undefined;
      const operation = inspection.operation === "update" && inspection.version === manifest.version ? "repair" as const : inspection.operation;
      if (operation === "repair" && repairLeaf === undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_already_current" };
      /* A plan made while a change runs could undo it, so none is made until that change ends. */
      if (applying !== undefined) return { schema: "WorkbenchUpdatePlanV1", status: "unavailable", reason: "herdr_update_in_progress" };
      const planId = randomUUID(); const expiresAt = new Date(Date.now() + UPDATE_PLAN_TTL_MS).toISOString();
      const integration = repairLeaf === undefined || integrated === undefined ? undefined : { agentId: integrated[0], attachmentGeneration: repairLeaf.attachmentGeneration, configPathDigest: createHash("sha256").update(repairLeaf.configPath).digest("hex") };
      const strategy = operation === "repair" ? "integration_repair" as const : inspection.strategy;
      const planBase = { operation, planId, expiresAt, ...(repairLeaf === undefined ? {} : { changeSummary: { redactedChanges: integrationChanges(repairLeaf) } }), targetPath: inspection.path, targetVersion: manifest.version, targetDigest: target.sha256, targetUrl: target.url, strategy, provenance: HERDR_PROVENANCE, ...(integration === undefined ? {} : { integration }), ...(inspection.operation === "update" ? { observedPath: inspection.path, observedVersion: inspection.version, observedDigest: inspection.digest, ...(inspection.command === undefined ? {} : { command: inspection.command }) } : {}) } as const;
      const planDigest = createHash("sha256").update(JSON.stringify(planBase)).digest("hex");
      const plan = { schema: "WorkbenchUpdatePlanV1" as const, status: "ready" as const, ...planBase, planDigest };
      plans.open(planId, { ...plan, targetProtocol: manifest.protocol, ...(repairLeaf === undefined ? {} : { integrationLeaf: repairLeaf }) });
      holdNewest(session, [], planId);
      return plan;
    },
    applyUpdate: async (planId, confirmation) => {
      dropExpiredUpdates();
      const already = await plans.answered(planId, confirmation);
      if (already !== undefined) return already;
      /* The same confirmation sent while its change runs is told how that change ends, and the change runs once. */
      if (applying?.planId === planId && applying.planDigest === confirmation.planDigest) return await applying.answer;
      const plan = plans.plan(planId);
      if (plan === undefined || Date.parse(plan.expiresAt) <= Date.now()) { closeUpdate(planId); return expiredUpdate; }
      /* A confirmation made for another plan, from another window, leaves this one open for the window that made it. */
      if (plan.planDigest !== confirmation.planDigest || plan.planId !== confirmation.planId) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "invalid_confirmation" };
      if (confirmation.decision === "deny") return await plans.take(planId, () => true, () => ({ schema: "WorkbenchUpdateResultV1", status: "failed", reason: "owner_denied" })) ?? expiredUpdate;
      /* One change runs at a time. A plan confirmed while another runs stays open, so it can be confirmed once that one ends. */
      if (applying !== undefined) return { schema: "WorkbenchUpdateResultV1", status: "failed", reason: "herdr_update_in_progress", detail: "Another Harness Orchestration Pane change is running. Try again when it finishes." };
      const answer = plans.take(planId, () => true, runUpdate).then((settled) => settled ?? expiredUpdate);
      applying = { planId, planDigest: plan.planDigest, answer };
      try { return await answer; } finally { applying = undefined; }
    },
    issueFolderHandle: async (folderPath) => {
      purgeExpiredHandles();
      if (!isAbsolute(folderPath)) return { status: "unavailable", reason: "folder_missing_or_replaced" };
      let folder: string;
      try {
        folder = await realpath(resolve(folderPath));
        const details = await stat(folder, { bigint: true });
        if (!details.isDirectory()) return { status: "unavailable", reason: "folder_not_directory" };
        await access(folder, constants.R_OK | constants.X_OK);
        const handle = randomUUID();
        handles.set(handle, { path: folder, device: details.dev, inode: details.ino, expiresAt: Date.now() + FOLDER_HANDLE_TTL_MS });
        return { status: "issued", folderHandle: handle };
      } catch (error) {
        const code = (error as { code?: string }).code;
        return { status: "unavailable", reason: code === "EACCES" || code === "EPERM" ? "folder_access_denied" : "folder_missing_or_replaced" };
      }
    },
    openAgentPane: async ({ folderHandle, agentKind }) => {
      const folder = await takeFolder(folderHandle);
      if (typeof folder !== "string") return folder;
      const prepared = await preparePane(agentKind, folder);
      if (!("binaryPath" in prepared)) return prepared;
      const opened = await openInPane(prepared.binaryPath, folder, prepared.harness, prepared.leaf, prepared.environment, async () => prepared.readiness);
      if (!("paneId" in opened)) return opened;
      const client = await openHerdrClient(prepared.binaryPath);
      return client.status === "open" && client.terminalPid !== undefined ? { ...opened, terminalPid: client.terminalPid } : opened;
    },
    takeFolder,
    preparePane,
  };
};
