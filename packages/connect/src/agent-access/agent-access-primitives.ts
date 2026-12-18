import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { constants, copyFileSync, realpathSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { Catalogue } from "../catalogue/index.js";
import type { AgentAccess } from "./index.js";
import type { Toolkits } from "../toolkits/index.js";
import type { AgentCommandV1, AgentPlanV1, AgentResultV1, PlanRejectReasonV1, ResultRejectReasonV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1, ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import type { CanaryWitness } from "../internal/agents/canary-witness.js";
import type { GrantRegister } from "../internal/agents/grants.js";
import type { AttachmentApplyFailure, CanaryOutcomeV1 } from "../internal/persistence/attachment-store.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { type KeychainState, KeychainUnavailableError, requireReadableKeychain, requireUsableKeychain } from "../internal/credentials/keychain-state.js";
import { connectEnvironment } from "../internal/lifecycle/connect-environment.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * Copies the owner's file before Connect changes it, and returns where.
 *
 * An earlier copy is never written over. A name already taken, say by a retry
 * in the same millisecond, gets the next free number instead.
 */
export const keepCopy = (from: string, wanted: string): string => {
  for (let tried = 0; ; tried += 1) {
    const to = tried === 0 ? wanted : `${wanted}-${tried}`;
    try { copyFileSync(from, to, constants.COPYFILE_EXCL); return to; }
    catch (error) { if (tried >= 99 || !(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  }
};

/**
 * The digest of a configuration source.
 *
 * A file that does not exist and an empty file are different states, and an
 * adapter treats them differently, so they cannot share a digest.
 */
const sourceDigest = (source: string | undefined): string => digest(source === undefined ? "absent" : `present:${source}`);
const binaryIdentity = (path: string): string | undefined => { try { const stat = statSync(path); return `${realpathSync(path)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`; } catch { return undefined; } };
export const nativeProjectionHome = (agentId: string, configPath: string): string => {
  const directory = dirname(configPath);
  // Whole folder names, so a folder such as profile.config/opencode is not taken for .config/opencode.
  const within = (parent: string, child: string): boolean => basename(directory) === child && basename(dirname(directory)) === parent;
  if (agentId === "pi") return within(".pi", "agent") ? dirname(dirname(directory)) : dirname(directory);
  if (agentId === "opencode") return within(".config", "opencode") ? dirname(dirname(directory)) : directory;
  if (agentId === "kilo-code" && within(".config", "kilo")) return join(dirname(dirname(directory)), ".kilo");
  return directory;
};
const canonicalExecutablePath = (path: string): string | undefined => {
  try {
    const canonical = realpathSync(path);
    return isAbsolute(canonical) && statSync(canonical).isFile() ? canonical : undefined;
  } catch { return undefined; }
};

/** A bounded adapter diagnostic; canary reports never carry raw credentials. */
const canaryDiagnosticDetail = (value: string, grantToken: string): string => value.trim().slice(-4_096)
  .replaceAll(grantToken, "[redacted]")
  .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
  .replace(/((?:"(?:api[_-]?key|token|authorization)"|(?:api[_-]?key|token|authorization))\s*(?::|=)\s*"?)[^\s"',}]+/gi, "$1[redacted]");

const planTimeToLiveMs = 5 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
/**
 * The longest a confirmed change may wait for its turn before it is given up on.
 *
 * One change runs at a time, so a confirmation that arrives while another is
 * running waits. The owner is waiting too, and their window gives up after
 * seven minutes. A change that starts later than this cannot finish inside that
 * window, and a change that lands after the owner was told their answer was
 * lost is worse than one that never happened. Thirty seconds of waiting, six
 * minutes of checks and half a minute for everything else is the whole of the
 * seven minutes the owner waits.
 */
const longestWaitBeforeStartMs = 30 * 1000;
/**
 * The longest a canary may take. An agent that has not called by now is not attached.
 *
 * A subscription-backed agent may need time to establish its upstream session.
 * Two minutes remains bounded while avoiding a false rollback of a real call.
 */
const defaultCanaryBudgetMs = 2 * 60 * 1000;
/** The largest configuration file Connect will take responsibility for putting back. */
const longestRestorableSource = 1024 * 1024;
/**
 * A status read must not be held hostage by an executable it has just found.
 *
 * Native CLIs may initialise plug-ins, prompt infrastructure, or simply take
 * seconds to print their version.  That work decides whether an agent can be
 * edited, but it is not a prerequisite for answering the control socket.  A
 * short first-read window lets the ordinary quick probe appear immediately;
 * slower probes keep refreshing in the background.
 */
const discoveryReadBudgetMs = 150;


/**
 * Gives up on work that has taken its whole budget.
 *
 * An adapter runs somebody else's binary. One that never comes back would hold
 * this transition, and with it every other agent operation, until the daemon is
 * restarted. Waiting is bounded here rather than trusted to the adapter.
 */
const within = async <T>(work: Promise<T>, budgetMs: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clock = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    timer.unref?.();
  });
  try { return await Promise.race([work.catch(() => undefined), clock]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
};

/** Settles with the work, or with nothing once the daemon stops: work that only looks is not worth a slower stop. */
const untilStopped = <T>(work: Promise<T>, stopping?: AbortSignal): Promise<T | undefined> => {
  if (stopping === undefined) return work;
  if (stopping.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined);
    stopping.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => stopping.removeEventListener("abort", stop));
  });
};

/** Elapsed time no clock change can move. A plan's five minutes are five real minutes. */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** Everything a plan says, before it is given an identity and a life. */
interface PreparedPlan {
  readonly command: AgentCommandV1;
  readonly toolkitId: string;
  readonly installation: AgentInstallationV1;
  readonly expectedGeneration: number;
  readonly nextGeneration: number;
  readonly binaryIdentity: string;
  readonly expectedSourceDigest: string;
  /** The bytes to write when the owner approves. Nothing means remove the file. */
  readonly bytes: string | undefined;
  /** The bytes that are there now, kept so a rollback restores what was found. */
  readonly restoreBytes: string | undefined;
  /** Clean Connect baseline to restore after a stale owned fragment is repaired. No bytes means no file. */
  readonly restoreAfterApply?: { readonly bytes: string | undefined };
  /** Where each file is copied, as it was, before what an older Connect left is taken out of it. */
  readonly backups?: readonly { readonly from: string; readonly to: string }[];
  /** Connect-owned changes only, in the words the owner is shown. */
  readonly changes: readonly string[];
  /**
   * The address and names these bytes were composed against.
   *
   * The canaries prove exactly what the file says. Reading the catalogue again
   * at apply time could prove a model the file does not name.
   */
  readonly surface: ConnectSurfaceV1 | undefined;
}

interface PendingPlan extends PreparedPlan {
  readonly planId: string;
  readonly planDigest: string;
  readonly deadlineMs: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * The owner-local AgentAccess, plus the one thing a host must do at startup.
 *
 * Recovery is not a public product operation. It is what a new run of the
 * daemon owes the last one, so it is offered here and nowhere else.
 */
export interface LocalAgentAccess extends AgentAccess {
  /** Share an import scan's probe of a previously missing app with the next status read. */
  detectForImport(adapter: AgentAdapter): Promise<AgentInstallationV1 | undefined>;
  /** Undoes any change the last run of this daemon did not finish. After `stopping`, only a change to files and rows already begun is finished. */
  recover(stopping?: AbortSignal): Promise<void>;
  /** Daemon-private current attachment material for the local credential helper. */
  readAttachmentCredential(agentId: string, generation: number): Promise<string | undefined>;
  /** Daemon-private handshake settlement for the fixed external MCP attachment. */
  observeExternalMcpHandshake(attachmentId: string, generation: number, stage: "initialize" | "tools_list"): Promise<boolean>;
}

export interface LocalAgentAccessOptions {
  readonly database: DatabaseSync;
  /** The composed catalogue whose revision namespace attached agents use. */
  readonly catalogue?: Catalogue;
  readonly adapters: readonly AgentAdapter[];
  readonly grants: GrantRegister;
  readonly witness: CanaryWitness;
  /** The address this daemon serves agents on, known only once it is listening. */
  readonly modelOrigin: () => string;
  readonly verifyDatabaseIdentity?: () => void;
  readonly canaryBudgetMs?: number;
  /** How long a confirmed change may wait for its turn before it is given up on. */
  readonly startWaitBudgetMs?: number;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Connect-owned root for immutable acquired agent binaries. */
  readonly acquisitionRoot?: string;
  readonly credentials?: CredentialStore;
  /** Toolkits remain the sole owner of current selectable policy generations. */
  readonly toolkits: Toolkits;
}

const rejectedPlan = (planId: string, reason: PlanRejectReasonV1, detail?: string): AgentPlanV1 => ({ schema: "AgentPlanV1", planId, status: "rejected", reason, ...(detail === undefined ? {} : { detail }) });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1, detail?: string): AgentResultV1 => { const result: AgentResultV1 = { schema: "AgentResultV1", planId, status: "rejected", reason }; return detail === undefined ? result : { ...result, detail }; };

/** Which canary failed, said the way the owner is told. */
const rollbackReason = (model: CanaryOutcomeV1, tool: CanaryOutcomeV1): "model_canary_failed" | "mcp_canary_failed" | "both_canaries_failed" =>
  (model === "pass" || model === "skipped") && tool === "fail" ? "mcp_canary_failed" : model === "fail" && tool === "fail" ? "both_canaries_failed" : "model_canary_failed";

/** A rollback that could not put the owner's file back, told the same way live and after a restart. */
const changedWhileChecking = (planId: string, configPath: string, displayName: string, kept: readonly string[]): AgentResultV1 =>
  rejectedResult(planId, "apply_failed", `${shownPath(configPath)} changed while Connect checked ${displayName}, so Connect left it as it is.${kept.length === 0 ? "" : ` Your files from before are kept at ${kept.map(shownPath).join(" and ")}.`} Detach ${displayName} to end this attempt. Connect shows what it takes out before it changes anything.`);

/** A detach whose file got Connect's lines back before the record moved, so the record keeps owning them. */
const changedWhileDetaching = (planId: string, configPath: string, displayName: string): AgentResultV1 =>
  rejectedResult(planId, "generation_conflict", `${shownPath(configPath)} changed while Connect detached ${displayName}, and Connect's lines are in it again. Connect left the file as it is, and ${displayName} is still attached. Detach ${displayName} again.`);

/**
 * The same attempt once its file reads back without this attempt's lines,
 * because the owner put it back or recovery could take them out later. The
 * first answer said the file was left changed, or kept for repair, and asked
 * for a detach or a repair; that stopped being true then, so the record says
 * what is true now.
 */
const changedThenRestored = (planId: string, configPath: string, displayName: string, kept: readonly string[], failure?: AttachmentApplyFailure, keptForRepair = false): AgentResultV1 => {
  const cause = failure === undefined ? undefined : applyFailureDetail(displayName, failure);
  const first = keptForRepair ? `${displayName} could not finish its check, so Connect kept the new setup in ${shownPath(configPath)} then.` : `${shownPath(configPath)} changed while Connect checked ${displayName}, so Connect left it then.`;
  return rejectedResult(planId, "apply_failed", `${first} It no longer holds this attempt's lines, so the attempt has ended and there is nothing to detach.${kept.length === 0 ? "" : ` Your files from before are kept at ${kept.map(shownPath).join(" and ")}.`}${cause === undefined ? "" : ` What stopped the attempt: ${cause}`}`);
};

/** A failure after an agent cleared its earlier sign in. The new setup stays, since the old one can no longer sign in. */
const keptForRepair = (planId: string, displayName: string): AgentResultV1 =>
  rejectedResult(planId, "apply_failed", `${displayName} could not finish its check, and the earlier Connect sign in it kept may already be cleared. Connect kept the new setup, because the old one cannot sign in now. Repair ${displayName} to check it again.`);

/** An apply stopped before it wrote anything, because the keychain it uses would make macOS raise a dialog. */
const keychainCause = (displayName: string, state: KeychainState): string => {
  const [cause, fix] = state === "missing" ? ["this Mac user has no default keychain", "Open Keychain Access and make a keychain the default."]
    : state === "locked" ? ["your keychain is locked", "Unlock it in Keychain Access."]
      : ["Connect could not check your keychain", "Restart Connect."];
  return `Connect did not change ${displayName}, because ${cause}. This change uses sign ins kept there, so macOS would interrupt it with a dialog. ${fix} Then try again.`;
};
const keychainRefused = (planId: string, displayName: string, state: Exclude<KeychainState, "ready">): AgentResultV1 => ({ schema: "AgentResultV1", planId, status: "rejected", reason: "apply_failed", detail: keychainCause(displayName, state), keychain: state });

/** Connect keeps a harness pass in the keychain only on a Mac with its window; a headless Connect keeps it in its sealed file. A harness that opens the keychain itself still does. */
export const passesInKeychain = (): boolean => !connectEnvironment.noMacDesktop();

/** Whether the agent's own binary may open the keychain for this change: bytes Connect writes over the source there now. */
export const opensKeychain = (adapter: AgentAdapter, installation: AgentInstallationV1, bytes: string | undefined, source: string | undefined): boolean =>
  typeof adapter.opensKeychain === "function" ? adapter.opensKeychain(installation, bytes, source) : adapter.opensKeychain === true;

/**
 * The keychain answer when an apply that uses the keychain cannot use it now; nothing when it can or when the apply does not use it.
 * reads: the harness reads its own sign ins there. writes: Connect stores or removes its pass there.
 */
const keychainRefusal = async (planId: string, displayName: string, reads: boolean, writes: boolean): Promise<AgentResultV1 | undefined> => {
  if (!reads && !writes) return undefined;
  try { await (writes ? requireUsableKeychain() : requireReadableKeychain()); return undefined; }
  catch (error) { return keychainRefused(planId, displayName, error instanceof KeychainUnavailableError ? error.state : "unchecked"); }
};

/** What stopped an apply before any test ran, in the form its attachment row keeps. */
const applyFailureOf = (error: unknown): AttachmentApplyFailure =>
  error instanceof KeychainUnavailableError ? { kind: "keychain", keychain: error.state } : { kind: "write" };

/** Why an apply stopped before any test ran and what to do, when the row kept a cause. */
const applyFailureDetail = (displayName: string, failure: AttachmentApplyFailure): string | undefined => failure.kind === "keychain" ? keychainCause(displayName, failure.keychain) : failure.detail;

/** The answer for an apply that stopped before any test ran, the same live and when its row is replayed. */
const applyFailureResult = (planId: string, displayName: string, failure: AttachmentApplyFailure): AgentResultV1 => failure.kind === "keychain" ? keychainRefused(planId, displayName, failure.keychain) : rejectedResult(planId, "apply_failed", failure.detail);

/** A failed apply: the keychain answer when the keychain stopped it, otherwise the plain failure. */
const failedApply = (planId: string, displayName: string, error: unknown): AgentResultV1 => applyFailureResult(planId, displayName, applyFailureOf(error));

export {
  applyFailureOf,
  applyFailureResult,
  binaryIdentity,
  changedThenRestored,
  changedWhileChecking,
  changedWhileDetaching,
  keptForRepair,
  canaryDiagnosticDetail,
  canonicalExecutablePath,
  confirmationSkewMs,
  defaultCanaryBudgetMs,
  digest,
  discoveryReadBudgetMs,
  elapsedMs,
  failedApply,
  keychainRefusal,
  longestRestorableSource,
  longestWaitBeforeStartMs,
  planTimeToLiveMs,
  rejectedPlan,
  rejectedResult,
  rollbackReason,
  sourceDigest,
  sweepIntervalMs,
  untilStopped,
  within,
};
export type { PendingPlan, PreparedPlan };
