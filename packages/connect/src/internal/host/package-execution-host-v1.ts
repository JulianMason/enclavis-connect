import { createHash, randomUUID } from "node:crypto";
import { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isSea } from "node:sea";
import { dirname, join, relative, resolve } from "node:path";
import {
  decodeExecutableIntegrationEnvelope,
  encodeExecutableIntegrationEnvelope,
  type ExecutableIntegrationEnvelopeV1,
  type ExecutableIntegrationManifestV1,
  type CredentialLeaseDenialV1,
  executableIntegrationProtocolContractDigestV1,
} from "@enclavis/connect-sdk/contracts";
import { verifyPrebuiltExecutableIntegrationIdentity } from "@enclavis/connect-sdk/admission";
import type { PackageExecutableTrustGrantV1, PackageInstallationTrustV1, PackageRevisionFileV1 } from "../persistence/package-store.js";
import { spawnOwnedChild, terminateOwnedChild } from "../../../../../scripts/bounded-io.mjs";
import { dataDirectory } from "../persistence/owner-database.js";
import type { ExecutableIntegrationBridgeV1, ExecutableIntegrationPackageBindingV1, ExecutableIntegrationRegistration, ExecutableIntegrationRegistrationMap } from "../executable-integrations/registration.js";

const MAX_LINE_BYTES = 256 * 1024;
const EXCHANGE_TIMEOUT_MS = 15_000;
const HOST_DIRECTORY_PREFIX = "enclavis-package-host-";
const protocolContractDigest = executableIntegrationProtocolContractDigestV1;
const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

export interface PackageExecutionHostCandidateV1 {
  readonly installationId: string;
  readonly packageId: string;
  readonly packageRevision: number;
  readonly installationGeneration: number;
  readonly packageContentDigest: string;
  readonly files: readonly PackageRevisionFileV1[];
  readonly trust: PackageInstallationTrustV1;
}

export interface PackageExecutionHostSourceV1 {
  readonly listEnabledExecutableIntegrations: () => readonly PackageExecutionHostCandidateV1[];
  /** Candidates used by an in-process lifecycle transition.  Rehydrate never
   * consults this list, so a crash cannot promote a staged installation. */
  readonly listDesiredExecutableIntegrations?: () => readonly PackageExecutionHostCandidateV1[];
}

export type ExecutableIntegrationRetirementReasonV1 =
  | "child_error"
  | "child_exit"
  | "child_stderr"
  | "protocol_invalid"
  | "protocol_uncorrelated"
  | "protocol_limit"
  | "termination_failed";

export interface PackageExecutionHostV1 {
  readonly registrations: ExecutableIntegrationRegistrationMap;
  rehydrate(): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

interface RunningChild {
  readonly sourceKey: string;
  readonly root: string;
  readonly child: ChildProcess;
  readonly hostSessionId: string;
  readonly manifest: ExecutableIntegrationManifestV1;
  registration: ExecutableIntegrationRegistration | undefined;
  readonly pending: Map<string, { readonly settle: (value: string) => void; readonly fail: (reason: Error) => void; readonly timer: ReturnType<typeof setTimeout>; readonly invocationId: string | undefined }>;
  readonly activeInvocations: Set<string>;
  readonly invocationDeadlines: Map<string, number | undefined>;
  buffer: string;
  serving: boolean;
  closed: boolean;
  terminationError?: Error;
  closePromise?: Promise<void>;
}

const isRelativePath = (path: string): boolean => path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.split("/").some((part) => part === "" || part === "." || part === "..");
const inRoot = (root: string, path: string): boolean => {
  const remainder = relative(root, path);
  return remainder === "" || !remainder.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && remainder !== "..";
};
const sourceKey = (candidate: PackageExecutionHostCandidateV1, integrationId: string): string => `${candidate.packageId}:${candidate.packageRevision}:${integrationId}`;
const executableGrant = (candidate: PackageExecutionHostCandidateV1): PackageExecutableTrustGrantV1 => {
  const grant = candidate.trust.grant;
  if (!("integrationId" in grant)) throw new Error("enabled executable Package has no executable trust identity");
  return grant;
};

const verifyGrant = async (candidate: PackageExecutionHostCandidateV1, root: string): Promise<ExecutableIntegrationManifestV1> => {
  const identity = await verifyPrebuiltExecutableIntegrationIdentity({ admitted_bundle_directory: root });
  const grant = executableGrant(candidate);
  if (identity.manifest.integration_id !== grant.integrationId
    || identity.manifestDigest !== grant.manifestSha256
    || identity.admittedTreeDigest !== grant.admittedTreeSha256
    || identity.bundleDigest !== grant.bundleSha256
    || identity.dependencyLockDigest !== grant.dependencyLockSha256
    || identity.sbomDigest !== grant.sbomSha256
    || identity.contractDigest !== grant.contractSha256
    || identity.compatibilityDigest !== grant.compatibilitySha256
    || candidate.packageId !== grant.packageId
    || candidate.packageRevision !== grant.packageRevision
    || candidate.packageContentDigest !== grant.contentSha256
    || candidate.trust.digest !== digest(candidate.trust.documentJson)
    || grant.contentSha256 === "") throw new Error("executable Package trust identity does not match admitted bytes");
  if (identity.manifest.entry_point !== grant.entryPoint || `${identity.manifest.runtime.kind}@${identity.manifest.runtime.version}` !== grant.runtimeIdentity) throw new Error("executable Package runtime identity changed");
  const manifestCallback = identity.manifest.oauth_callback;
  const grantedCallback = grant.oauthCallback;
  if (manifestCallback?.path !== grantedCallback?.path
    || manifestCallback?.scopes.length !== grantedCallback?.scopes.length
    || manifestCallback?.scopes.some((scope, index) => scope !== grantedCallback?.scopes[index])) throw new Error("executable Package OAuth authority changed after approval");
  if (identity.manifest.allowed_hosts.join("\u0000") !== grant.allowedHosts.join("\u0000")
    || identity.manifest.filesystem.read_paths.join("\u0000") !== grant.filesystemNeeds.readPaths.join("\u0000")
    || identity.manifest.filesystem.write_paths.join("\u0000") !== grant.filesystemNeeds.writePaths.join("\u0000")
    || identity.manifest.storage.read_paths.join("\u0000") !== grant.storageNeeds.readPaths.join("\u0000")
    || identity.manifest.storage.write_paths.join("\u0000") !== grant.storageNeeds.writePaths.join("\u0000")
    || identity.manifest.credential_fields.join("\u0000") !== grant.credentialFields.join("\u0000")
    || identity.manifest.raw_secret_fields.join("\u0000") !== grant.rawSecretFields.join("\u0000")
    || identity.manifest.operations.join("\u0000") !== grant.operations.join("\u0000")) throw new Error("executable Package authority changed after approval");
  return identity.manifest;
};

const materialize = (candidate: PackageExecutionHostCandidateV1): string => {
  // macOS exposes the temporary directory through `/var` while `realpath` may
  // canonicalize it to `/private/var`; establish one canonical root before
  // checking every materialized path.
  const root = realpathSync(mkdtempSync(join(tmpdir(), HOST_DIRECTORY_PREFIX)));
  const written = new Set<string>();
  try {
    for (const file of candidate.files) {
      if (!isRelativePath(file.path) || written.has(file.path) || digest(file.bytes) !== file.sha256 || file.bytes.byteLength !== file.size) throw new Error("executable Package snapshot is not an exact immutable file set");
      const destination = resolve(root, file.path);
      if (!inRoot(root, destination)) throw new Error("executable Package snapshot escapes host directory");
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, file.bytes, { mode: file.executable ? 0o700 : 0o600 });
      if (file.executable) chmodSync(destination, 0o700);
      written.add(file.path);
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
};

const realOr = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
/*
 * Each package runs apart from every other one, as each Executor app runs in
 * its own isolate: it reads and writes its own folder but not another
 * package's folder or Connect's data, holds no keychain, and opens no socket.
 * It reaches the network only through Connect's egress over stdio. The rest of
 * the Mac stays as open to it as before. Later rules win in a profile.
 */
const isolationProfile = (root: string): string => [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  `(deny file-read* file-write* (subpath ${JSON.stringify(realOr(dataDirectory()))}) (prefix ${JSON.stringify(join(realOr(tmpdir()), HOST_DIRECTORY_PREFIX))}))`,
  `(allow file-read* file-write* (subpath ${JSON.stringify(root)}))`,
  "(deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd.xpc\"))",
].join("\n");

const envelopeBase = (hostSessionId: string, requestId: string) => ({ protocol_version: "1.0" as const, host_session_id: hostSessionId, request_id: requestId });
const denialFor = (request: Extract<ExecutableIntegrationEnvelopeV1, { readonly kind: "credential_lease_request" }>, hostSessionId: string, code: CredentialLeaseDenialV1["code"] = "policy_denied"): CredentialLeaseDenialV1 => ({
  ...envelopeBase(hostSessionId, request.request_id),
  kind: "credential_lease_denial",
  request_digest: digest(encodeExecutableIntegrationEnvelope(request)),
  code,
});

const errorMessage = (error: Error | undefined): string => error?.message ?? "operation failed with a non-Error rejection";

const closeRunningChild = async (running: RunningChild): Promise<void> => {
  if (running.closePromise !== undefined) return running.closePromise;
  if (running.closed && running.terminationError === undefined) return;
  const close = (async (): Promise<void> => {
    running.closed = true;
    for (const pending of running.pending.values()) {
      clearTimeout(pending.timer);
      pending.fail(new Error("executable integration host closed"));
    }
    running.pending.clear();
    running.activeInvocations.clear();
    running.invocationDeadlines.clear();
    try {
      await terminateOwnedChild(running.child, { label: `PackageExecutionHost ${running.sourceKey}`, gracefulMs: 500, hardMs: 500 });
    } catch (error) {
      // Keep the process handle and materialized root reachable for a later
      // recovery attempt. Reporting closure here would leave an owned child
      // running without supervision and could destroy its only evidence.
      running.closed = false;
      running.terminationError = error instanceof Error ? error : new Error("operation failed with a non-Error rejection");
      throw running.terminationError;
    }
    running.terminationError = undefined;
    const childProcessIdentityDigest = running.registration?.childProcessIdentityDigest;
    if (childProcessIdentityDigest !== undefined) running.registration?.credentialBridge?.releaseChildSession?.({ hostSessionId: running.hostSessionId, childProcessIdentityDigest });
    try { rmSync(running.root, { recursive: true, force: true }); }
    catch (error) {
      running.closed = false;
      running.terminationError = error instanceof Error ? error : new Error("operation failed with a non-Error rejection");
      throw running.terminationError;
    }
  })();
  running.closePromise = close;
  try { await close; } finally { if (running.closePromise === close) running.closePromise = undefined; }
};

const removeRegistration = (registrations: Map<string, ExecutableIntegrationRegistration>, source: string, manifest: ExecutableIntegrationManifestV1, expected?: ExecutableIntegrationRegistration): void => {
  const registration = registrations.get(source);
  if (registration !== undefined && (expected === undefined || registration === expected)) registrations.delete(source);
  const integration = registrations.get(manifest.integration_id);
  if (integration !== undefined && (expected === undefined || integration === expected)) registrations.delete(manifest.integration_id);
};

const startRunningChild = async (
  candidate: PackageExecutionHostCandidateV1,
  registrations: Map<string, ExecutableIntegrationRegistration>,
  credentialBridge: ExecutableIntegrationBridgeV1 | undefined,
  onRetired: (running: RunningChild, reason: ExecutableIntegrationRetirementReasonV1) => void,
  onStranded: (failure: Error, running: RunningChild) => void,
): Promise<RunningChild> => {
  const root = materialize(candidate);
  let activeRunning: RunningChild | undefined;
  try {
    const manifest = await verifyGrant(candidate, root);
    if (manifest.runtime.kind === "node" && manifest.runtime.version !== process.version) throw new Error("executable Package requires a different Node runtime");
    const entryPoint = resolve(root, manifest.entry_point);
    if (!inRoot(root, entryPoint)) throw new Error("executable Package entry point escapes host directory");
    const executable = manifest.runtime.kind === "node" ? process.execPath : entryPoint;
    // Inside the packaged app process.execPath is connectd, which runs a Package entry point only in its node-package mode.
    const args = manifest.runtime.kind === "node" ? (isSea() ? ["node-package", entryPoint] : [entryPoint]) : [];
    const hostSessionId = randomUUID();
    const childProcessIdentityDigest = digest([candidate.packageId, String(candidate.packageRevision), manifest.package_revision_digest, manifest.integration_id, hostSessionId].join("\u0000"));
    const source = sourceKey(candidate, manifest.integration_id);
    // The Mac sandbox keeps the child off the network and out of Connect's data, sealed secrets included. Where it does not exist the child does not start.
    if (process.platform !== "darwin") throw new Error("executable Package needs the Mac sandbox, which this system does not have");
    const child = spawnOwnedChild("/usr/bin/sandbox-exec", ["-p", isolationProfile(root), executable, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        NODE_ENV: "production",
        ENCLAVIS_CHILD_PROCESS_IDENTITY_DIGEST: childProcessIdentityDigest,
        ENCLAVIS_PACKAGE_REVISION_DIGEST: manifest.package_revision_digest,
      },
      stdio: ["pipe", "pipe", "pipe"],
      label: `PackageExecutionHost ${source}`,
    });
    const pending = new Map<string, { readonly settle: (value: string) => void; readonly fail: (reason: Error) => void; readonly timer: ReturnType<typeof setTimeout>; readonly invocationId: string | undefined }>();
    const running: RunningChild = { sourceKey: source, root, child, hostSessionId, manifest, pending, activeInvocations: new Set(), invocationDeadlines: new Map(), buffer: "", serving: false, closed: false, registration: undefined };
    activeRunning = running;
    const failPending = (error: Error): void => {
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.fail(error); }
      pending.clear();
    };
    const handleLine = (line: string): void => {
      let response: ExecutableIntegrationEnvelopeV1;
      try { response = decodeExecutableIntegrationEnvelope(line); } catch { onRetired(running, "protocol_invalid"); return; }
      if (response.host_session_id !== hostSessionId) { onRetired(running, "protocol_uncorrelated"); return; }
      if (response.kind === "credential_lease_request") {
        const registration = running.registration;
        const activeInvocationId = response.invocation_id;
        const context = registration?.credentialBridge === undefined
          || registration.packageId === undefined
          || registration.packageRevision === undefined
          || registration.packageRevisionDigest === undefined
          || registration.trustGrantDigest === undefined
          ? undefined : {
          manifest,
          hostSessionId,
          childProcessIdentityDigest,
          packageId: registration.packageId,
          packageRevision: registration.packageRevision,
          packageRevisionDigest: registration.packageRevisionDigest,
          trustGrantDigest: registration.trustGrantDigest,
          activeInvocationId,
          invocationDeadlineAtMs: running.invocationDeadlines.get(activeInvocationId),
        };
        void (async (): Promise<void> => {
          let answer: ExecutableIntegrationEnvelopeV1;
          if (!running.activeInvocations.has(response.invocation_id)) answer = denialFor(response, hostSessionId, "child_mismatch");
          else if (context === undefined || registration?.credentialBridge === undefined || registration.packageId === undefined || registration.packageRevision === undefined || registration.packageRevisionDigest === undefined || registration.trustGrantDigest === undefined) answer = denialFor(response, hostSessionId);
          else {
            try { answer = await registration.credentialBridge.credentialLease(response, context); }
            catch { answer = denialFor(response, hostSessionId); }
          }
          if (answer.host_session_id !== hostSessionId || answer.request_id !== response.request_id) { onRetired(running, "protocol_uncorrelated"); return; }
          try { child.stdin?.write(`${encodeExecutableIntegrationEnvelope(answer)}\n`); } catch { failPending(new Error("executable integration credential response could not be delivered")); }
        })();
        return;
      }
      if (response.kind === "egress_request") {
        const registration = running.registration;
        void (async (): Promise<void> => {
          const refusal = (message: string): ExecutableIntegrationEnvelopeV1 => ({ ...envelopeBase(hostSessionId, response.request_id), kind: "error", invocation_id: response.invocation_id, code: "unauthorized", message });
          let answer: ExecutableIntegrationEnvelopeV1;
          if (!running.activeInvocations.has(response.invocation_id) || registration?.credentialBridge === undefined || registration.packageId === undefined || registration.packageRevision === undefined || registration.packageRevisionDigest === undefined || registration.trustGrantDigest === undefined) answer = refusal("outbound requests are unavailable for this invocation");
          else {
            const context = { manifest, hostSessionId, childProcessIdentityDigest, packageId: registration.packageId, packageRevision: registration.packageRevision, packageRevisionDigest: registration.packageRevisionDigest, trustGrantDigest: registration.trustGrantDigest, activeInvocationId: response.invocation_id, invocationDeadlineAtMs: running.invocationDeadlines.get(response.invocation_id) };
            try { answer = await registration.credentialBridge.egress(response, context); }
            catch { answer = refusal("the outbound request was refused"); }
          }
          if (answer.host_session_id !== hostSessionId || answer.request_id !== response.request_id) { onRetired(running, "protocol_uncorrelated"); return; }
          try { child.stdin?.write(`${encodeExecutableIntegrationEnvelope(answer)}\n`); } catch { failPending(new Error("executable integration egress response could not be delivered")); }
        })();
        return;
      }
      if (response.kind === "authorization_assistance") {
        const registration = running.registration;
        void (async (): Promise<void> => {
          let answer: ExecutableIntegrationEnvelopeV1;
          const activeInvocationIds = [...running.activeInvocations];
          const activeInvocationId = activeInvocationIds.length === 1 ? activeInvocationIds[0] : undefined;
          if (registration?.credentialBridge === undefined || registration.packageId === undefined || registration.packageRevision === undefined || registration.packageRevisionDigest === undefined || registration.trustGrantDigest === undefined || registration.childProcessIdentityDigest === undefined || activeInvocationId === undefined) {
            answer = { ...envelopeBase(hostSessionId, response.request_id), kind: "error", code: "unauthorized", message: "authorization assistance is unavailable" };
          } else {
            const context = { manifest, hostSessionId, childProcessIdentityDigest: registration.childProcessIdentityDigest, packageId: registration.packageId, packageRevision: registration.packageRevision, packageRevisionDigest: registration.packageRevisionDigest, trustGrantDigest: registration.trustGrantDigest, activeInvocationId, invocationDeadlineAtMs: running.invocationDeadlines.get(activeInvocationId) };
            try { answer = await registration.credentialBridge.authorizationAssistance(response, context); }
            catch { answer = { ...envelopeBase(hostSessionId, response.request_id), kind: "error", code: "unauthorized", message: "authorization assistance was refused" }; }
          }
          if (answer.host_session_id !== hostSessionId || answer.request_id !== response.request_id) { onRetired(running, "protocol_uncorrelated"); return; }
          try { child.stdin?.write(`${encodeExecutableIntegrationEnvelope(answer)}\n`); } catch { failPending(new Error("executable integration authorization response could not be delivered")); }
        })();
        return;
      }
      const waiter = pending.get(response.request_id);
      if (waiter === undefined) { onRetired(running, "protocol_uncorrelated"); return; }
      if (waiter.invocationId !== undefined && (response.kind === "result" || response.kind === "error")
        && response.invocation_id !== waiter.invocationId) {
        // A terminal response with the right request id but the wrong
        // invocation belongs to neither exchange. Ignore it and retain the
        // legitimate waiter; settling it would cross invocation boundaries.
        return;
      }
      pending.delete(response.request_id);
      if (waiter.invocationId !== undefined) {
        running.activeInvocations.delete(waiter.invocationId);
        running.invocationDeadlines.delete(waiter.invocationId);
      }
      clearTimeout(waiter.timer);
      waiter.settle(line);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      running.buffer += chunk;
      if (Buffer.byteLength(running.buffer) > MAX_LINE_BYTES) { onRetired(running, "protocol_limit"); return; }
      let newline = running.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = running.buffer.slice(0, newline).replace(/\r$/, "");
        running.buffer = running.buffer.slice(newline + 1);
        if (line.length > 0) handleLine(line);
        newline = running.buffer.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", () => onRetired(running, "child_stderr"));
    child.once("error", () => onRetired(running, "child_error"));
    child.once("exit", () => onRetired(running, "child_exit"));
    const exchange = async (request: string): Promise<string> => {
      if (running.closed || child.exitCode !== null || child.signalCode !== null) throw new Error("executable integration is not running");
      const envelope = decodeExecutableIntegrationEnvelope(request);
      if (envelope.host_session_id !== hostSessionId) throw new Error("executable integration request has the wrong host session");
      const activeInvocation = envelope.kind === "deliver" ? envelope.invocation_id : undefined;
      if (activeInvocation !== undefined) {
        running.activeInvocations.add(activeInvocation);
        if (!running.invocationDeadlines.has(activeInvocation)) running.invocationDeadlines.set(activeInvocation, undefined);
      }
      return new Promise<string>((settle, fail) => {
        const timer = setTimeout(() => { pending.delete(envelope.request_id); if (activeInvocation !== undefined) { running.activeInvocations.delete(activeInvocation); running.invocationDeadlines.delete(activeInvocation); } fail(new Error("executable integration response timed out")); }, EXCHANGE_TIMEOUT_MS);
        pending.set(envelope.request_id, { settle, fail, timer, invocationId: activeInvocation });
        try { child.stdin?.write(`${request}\n`); } catch (error) { clearTimeout(timer); pending.delete(envelope.request_id); if (activeInvocation !== undefined) { running.activeInvocations.delete(activeInvocation); running.invocationDeadlines.delete(activeInvocation); } fail(error instanceof Error ? error : new Error(String(error))); }
      });
    };
    const registration: ExecutableIntegrationRegistration = {
      manifest,
      hostSessionId,
      transport: { exchange },
      packageId: candidate.packageId,
      packageRevision: candidate.packageRevision,
      packageRevisionDigest: manifest.package_revision_digest,
      trustGrantDigest: executableGrant(candidate).grantDigest,
      childProcessIdentityDigest,
      credentialBridge,
      setInvocationDeadline: (invocationId, deadlineAtMs) => {
        running.invocationDeadlines.set(invocationId, deadlineAtMs);
      },
    };
    try {
      const negotiate = { ...envelopeBase(hostSessionId, randomUUID()), kind: "negotiate" as const, supported_versions: ["1.0" as const], contract_digest: protocolContractDigest };
      const negotiated = decodeExecutableIntegrationEnvelope(await exchange(encodeExecutableIntegrationEnvelope(negotiate)));
      if (negotiated.kind !== "negotiate_result" || !negotiated.accepted || negotiated.contract_digest !== protocolContractDigest) throw new Error("executable integration protocol negotiation was not accepted");
      const health = { ...envelopeBase(hostSessionId, randomUUID()), kind: "health" as const };
      const healthy = decodeExecutableIntegrationEnvelope(await exchange(encodeExecutableIntegrationEnvelope(health)));
      if (healthy.kind !== "health_result" || !healthy.healthy) throw new Error("executable integration health check failed");
      const discovery = { ...envelopeBase(hostSessionId, randomUUID()), kind: "discover" as const };
      const discovered = decodeExecutableIntegrationEnvelope(await exchange(encodeExecutableIntegrationEnvelope(discovery)));
      if (discovered.kind !== "discovery" || discovered.integration_id !== manifest.integration_id || discovered.operations.length !== manifest.operations.length || discovered.operations.some((operation, index) => operation.name !== manifest.operations[index])) throw new Error("executable integration discovery changed its declared operations");
      // A private child is deliberately invisible to Connections until all
      // activation probes pass. A source name is not authority to serve a
      // staged or unhealthy package revision.
      running.registration = registration;
      registrations.set(source, registration);
      if (!registrations.has(manifest.integration_id)) registrations.set(manifest.integration_id, registration);
      running.serving = true;
      return running;
    } catch (error) {
      removeRegistration(registrations, source, manifest, running.registration);
      try {
        await closeRunningChild(running);
      } catch (terminationError) {
        const failure = new Error("executable integration activation could not terminate its child", { cause: error });
        onStranded(failure, running);
        process.emitWarning(`executable integration activation needs recovery (${source}; ${errorMessage(terminationError instanceof Error ? terminationError : undefined)})`);
        throw failure;
      }
      throw error;
    }
  } catch (error) {
    if (activeRunning?.terminationError === undefined) rmSync(root, { recursive: true, force: true });
    throw error;
  }
};

export const createPackageExecutionHost = ({ source, registrations = new Map(), credentialBridge, onChildRetired }: {
  readonly source: PackageExecutionHostSourceV1;
  readonly registrations?: Map<string, ExecutableIntegrationRegistration>;
  readonly credentialBridge?: ExecutableIntegrationBridgeV1;
  readonly onChildRetired?: (binding: ExecutableIntegrationPackageBindingV1, reason: ExecutableIntegrationRetirementReasonV1) => void | Promise<void>;
}): PackageExecutionHostV1 => {
  const running = new Map<string, RunningChild>();
  // Keep stranded process state separate from thrown errors; only this host
  // can recover a child when it retains the exact failure evidence.
  const strandedChildren = new WeakMap<Error, RunningChild>();
  let transition = Promise.resolve();
  let closing: Promise<void> | undefined;
  const retire = (current: RunningChild, reason: ExecutableIntegrationRetirementReasonV1): void => {
    if (current.closed) return;
    const registration = current.registration;
    const serving = current.serving;
    removeRegistration(registrations, current.sourceKey, current.manifest, registration);
    void (async (): Promise<void> => {
      try {
        await closeRunningChild(current);
      } catch (error) {
        // Keep the child and its root in the running map. A failed kill is not
        // a retirement: the next host transition can retry it, while the
        // Connections owner is told to fence the bound source immediately.
        if (registration?.packageId !== undefined && registration.packageRevision !== undefined && registration.trustGrantDigest !== undefined) {
          try { await onChildRetired?.({ packageId: registration.packageId, packageRevision: registration.packageRevision, trustGrantDigest: registration.trustGrantDigest }, "termination_failed"); } catch (callbackError) { process.emitWarning(`executable integration recovery hand-off failed (${current.sourceKey}; ${errorMessage(callbackError instanceof Error ? callbackError : undefined)})`); }
        }
        process.emitWarning(`executable integration termination needs recovery (${current.sourceKey}; ${errorMessage(error instanceof Error ? error : undefined)})`);
        return;
      }
      running.delete(current.sourceKey);
      if (!serving || registration === undefined || registration.packageId === undefined || registration.packageRevision === undefined || registration.trustGrantDigest === undefined) return;
      await onChildRetired?.({ packageId: registration.packageId, packageRevision: registration.packageRevision, trustGrantDigest: registration.trustGrantDigest }, reason);
    })().catch(() => {
      // Connections normally records verification_required here.  If that
      // durable hand-off itself fails, leave explicit, non-secret recovery
      // evidence rather than turning the retirement into a silent success.
      process.emitWarning(`executable integration retirement needs recovery (${current.sourceKey}; ${reason})`);
    });
  };
  const syncCandidates = async (candidates: readonly PackageExecutionHostCandidateV1[]): Promise<void> => {
    const desired = new Map<string, PackageExecutionHostCandidateV1>();
    const integrationIds = new Set<string>();
    for (const candidate of candidates) {
      const grant = executableGrant(candidate);
      const key = sourceKey(candidate, grant.integrationId);
      if (desired.has(key)) throw new Error(`duplicate executable integration identity ${key}`);
      if (integrationIds.has(grant.integrationId)) throw new Error(`duplicate executable integration source ${grant.integrationId}`);
      integrationIds.add(grant.integrationId);
      desired.set(key, candidate);
    }
    // Replacement is two-phase.  Start and validate every new child before
    // retiring an existing revision; if any child fails, the previous
    // generation remains a usable service.  Any children started earlier in
    // this attempt are closed before the error reaches the lifecycle owner.
    const startedKeys: string[] = [];
    try {
      for (const [key, candidate] of desired) {
        const existing = running.get(key);
        if (existing !== undefined) {
          if (existing.terminationError === undefined) continue;
          await closeRunningChild(existing);
          running.delete(key);
        }
        const child = await startRunningChild(candidate, registrations, credentialBridge, retire, (failure, stranded) => strandedChildren.set(failure, stranded));
        // A child can terminate on the same turn that discovery completes.
        // Do not publish a closed child after its retirement callback has
        // already removed the registration; that would resurrect an orphan
        // on the next sync.
        if (child.closed) throw new Error("executable integration retired during activation");
        running.set(key, child);
        startedKeys.push(key);
      }
    } catch (error) {
      const stranded = error instanceof Error ? strandedChildren.get(error) : undefined;
      if (stranded !== undefined) running.set(stranded.sourceKey, stranded);
      await Promise.all(startedKeys.map(async (key) => {
        const child = running.get(key);
        if (child === undefined) return;
        await closeRunningChild(child);
        running.delete(key);
        removeRegistration(registrations, key, child.manifest, child.registration);
      }));
      throw error;
    }
    for (const [key, current] of running) {
      if (desired.has(key)) continue;
      await closeRunningChild(current);
      running.delete(key);
      removeRegistration(registrations, key, current.manifest, current.registration);
      if (current.serving && current.registration?.packageId !== undefined && current.registration.packageRevision !== undefined && current.registration.trustGrantDigest !== undefined) {
        await onChildRetired?.({ packageId: current.registration.packageId, packageRevision: current.registration.packageRevision, trustGrantDigest: current.registration.trustGrantDigest }, "child_exit");
      }
    }
    for (const current of running.values()) {
      if (!registrations.has(current.manifest.integration_id) && current.registration !== undefined) registrations.set(current.manifest.integration_id, current.registration);
    }
  };
  const syncDesired = (): Promise<void> => {
    if (closing !== undefined) return Promise.reject(new Error("executable integration host is closed"));
    transition = transition.catch(() => undefined).then(async () => {
      const candidates = source.listDesiredExecutableIntegrations?.() ?? source.listEnabledExecutableIntegrations();
      await syncCandidates(candidates);
    });
    return transition;
  };
  const rehydrate = (): Promise<void> => {
    if (closing !== undefined) return Promise.reject(new Error("executable integration host is closed"));
    transition = transition.catch(() => undefined).then(() => syncCandidates(source.listEnabledExecutableIntegrations()));
    return transition;
  };
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    const attempt = (async (): Promise<void> => {
      // Close joins the queued activation before taking its child snapshot. A
      // child cannot therefore finish activation after shutdown has declared
      // success and become an orphan outside the returned close promise.
      await transition.catch(() => undefined);
      const entries = [...running.values()];
      const outcomes = await Promise.allSettled(entries.map(closeRunningChild));
      const failures = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
      entries.forEach((entry, index) => { if (outcomes[index]?.status === "fulfilled") running.delete(entry.sourceKey); });
      if (failures.length > 0) {
        process.emitWarning(`executable integration host close needs recovery (${failures.length} child${failures.length === 1 ? "" : "ren"})`);
        throw new AggregateError(failures.map((failure) => failure.reason), "one or more executable integration children could not be terminated");
      }
      registrations.clear();
    })();
    closing = attempt;
    void attempt.catch(() => { if (closing === attempt) closing = undefined; });
    return attempt;
  };
  return { registrations, rehydrate, sync: syncDesired, close };
};
