import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBounded, runOwnedCommand, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";
import { z } from "zod";

const textSchema = z.string();
export const textValue = (value) => textSchema.safeParse(value).data;
export const settleOAuthFailure = ({ result, liveStage, primaryFailure, teardownFailures, evidence, evidenceFinalized, finalizeEvidence }) => {
  const failures = primaryFailure === undefined ? [...teardownFailures] : [primaryFailure, ...teardownFailures];
  const failureStage = primaryFailure === undefined ? liveStage : result?.failure?.live_stage ?? result?.live_stage ?? liveStage;
  if (!evidenceFinalized) {
    try {
      const failureSummary = result?.failure === undefined
        ? { live_stage: failureStage, reason: "SMOKE_BOUNDARY_FAILURE" }
        : { ...result.failure, live_stage: failureStage, reason: result.failure.reason ?? "SMOKE_BOUNDARY_FAILURE" };
      evidence?.record({ leg: "runner_failure", source: "system", command: "record bounded runner failure", stdout: { ...failureSummary, teardown_failures: teardownFailures.map((error) => error.message) } });
      finalizeEvidence({ runnerStatus: "fail", summary: { ...failureSummary, teardown_failures: teardownFailures.map((error) => error.message) } });
    } catch (error) { failures.push(error); }
  }
  const cleanupFailures = teardownFailures.map((error) => error instanceof Error ? error.message : "OAuth teardown failed");
  const failed = result?.status === "failed"
    ? { ...result, live_stage: failureStage, cleanup_failures: cleanupFailures }
    : { schema: "OAuthBrowserLifecycleSmokeV1", status: "failed", live_stage: failureStage, reason: "SMOKE_BOUNDARY_FAILURE", failure: { live_stage: failureStage, reason: "SMOKE_BOUNDARY_FAILURE" }, cleanup_failures: cleanupFailures };
  return { result: failed, failures };
};
export const oauthFailureBoundary = ({ error, observer, liveStage, releaseBinding, latestPrepareEvidence }) => {
  const diagnostics = observer === undefined ? undefined : {
    browser_exit_code: Number.isSafeInteger(observer.child.exitCode) ? observer.child.exitCode : null,
    browser_signal: textValue(observer.child.signalCode) ?? null,
    detached_target_count: Array.isArray(observer.targetDetachments) ? observer.targetDetachments.length : 0,
    status_request_count: Number.isSafeInteger(observer.requestTrace?.status) ? observer.requestTrace.status : 0,
  };
  const failure = {
    live_stage: liveStage,
    reason: "SMOKE_BOUNDARY_FAILURE",
    daemon_binding_verified: releaseBinding.error === undefined,
    diagnostics,
  };
  if (latestPrepareEvidence !== undefined) failure.prepare = latestPrepareEvidence;
  return {
    primaryFailure: error,
    result: {
      schema: "OAuthBrowserLifecycleSmokeV1",
      status: "failed",
      live_stage: liveStage,
      reason: "SMOKE_BOUNDARY_FAILURE",
      failure,
    },
  };
};
export const oauthLifecycleExitCode = (result) => result?.status === "failed" ? 1 : 0;
export const acquireOAuthListeningServer = async ({ scope, server, host = "127.0.0.1", port = 0, label = "OAuth listening server", beforeReady = () => undefined, close }) => {
  if (scope === undefined || server === undefined) throw new TypeError(`${label} requires a lifecycle scope and server`);
  const closeServer = close ?? (() => new Promise((resolve, reject) => server.listening !== true ? resolve() : server.close((error) => error === undefined || error.code === "ERR_SERVER_NOT_RUNNING" ? resolve() : reject(error))));
  return scope.acquire(() => new Promise((resolve, reject) => {
    let settled = false; let closing = false; let abortListener;
    const finish = (settler, value) => { if (settled) return; settled = true; server.removeListener("error", onError); if (abortListener !== undefined) scope.signal.removeEventListener("abort", abortListener); settler(value); };
    const onError = (error) => finish(reject, error);
    abortListener = () => {
      if (settled || closing) return;
      closing = true;
      const cancellation = new Error(`${label} cancelled`);
      void Promise.resolve().then(closeServer).then(
        () => finish(reject, cancellation),
        (closeError) => finish(reject, new AggregateError([cancellation, closeError], `${label} cancelled while closing`)),
      );
    };
    server.once("error", onError); scope.signal.addEventListener("abort", abortListener, { once: true });
    if (scope.signal.aborted) return abortListener();
    try { server.listen({ host, port }, async () => { try { await beforeReady(server); scope.throwIfCancelled(); finish(resolve, server); } catch (error) { try { await closeServer(); } catch (closeError) { error = new AggregateError([error, closeError], `${label} failed while closing`); } finish(reject, error); } }); }
    catch (error) { finish(reject, error); }
  }), label, () => closeServer());
};

/** Child-command owner for the OAuth browser lifecycle journey. */
export const createOAuthBrowserLifecycleSupport = ({ control, staging, releaseRoot, localModelName, scope }) => {
  const deadlineTimeout = (deadline, label) => {
    const timeoutMs = Math.min(deadline - Date.now(), scope.remainingMs());
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`${label} deadline expired`);
    return timeoutMs;
  };
  const piCommand = async (tool, prompt, kind, deadline = Date.now() + 180_000) => {
    const grant = JSON.parse((await control("/v1/control/grants?agent=pi", "POST")).body);
    return runOwnedCommand("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${localModelName}`, "--no-session", "--no-builtin-tools", "--tools", tool, "--mode", "json", "--print", prompt], {
      cwd: staging,
      env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
      stdio: ["ignore", "pipe", "pipe"],
      label: `Pi ${tool} ${kind} session`,
      timeoutMs: deadlineTimeout(deadline, `Pi ${tool} ${kind} session`),
      gracefulMs: 1_000,
      hardMs: 2_000,
      maxBuffer: 72 * 1024,
      scope,
    });
  };
  const piArtifactCommand = (tool, prompt, deadline) => piCommand(tool, prompt, "artifact", deadline);
  const piCatalogueCommand = (tool, prompt, deadline) => piCommand(tool, prompt, "catalogue", deadline);

  const killPiDuringModelWork = async (deadline = Date.now() + 30_000) => {
    const grant = JSON.parse((await control("/v1/control/grants?agent=pi", "POST")).body);
    let child;
    const operation = new Promise((resolve, reject) => {
      child = spawnOwnedChild("pi", ["--extension", join(releaseRoot, "packages/connect/dist/runtime/pi-connect-extension.mjs"), "--model", `enclavis-connect/${localModelName}`, "--no-session", "--no-tools", "--print", "Explain the history of compilers in exhaustive detail."], {
        cwd: staging,
        env: { ...process.env, ENCLAVIS_CONNECT_MODEL_ORIGIN: grant.model_origin, ENCLAVIS_CONNECT_TOKEN: grant.token, PI_CODING_AGENT_DIR: join(staging, "pi") },
        stdio: "ignore",
        label: "Pi isolation session",
      });
      let terminating = false;
      const registration = scope.register("Pi isolation session", () => terminateOwnedChild(child, { label: "Pi isolation session", gracefulMs: 500, hardMs: 2_000 }));
      const terminate = async () => {
        if (terminating) return;
        terminating = true;
        try {
          await terminateOwnedChild(child, { label: "Pi isolation session", gracefulMs: 500, hardMs: 2_000 });
          await registration.release();
          resolve({ signal: child.signalCode, code: child.exitCode });
        } catch (error) { reject(error); }
      };
      child.once("error", () => { if (!terminating) reject(new Error("Pi would not start its isolation session")); });
      child.once("exit", (code, signal) => { if (!terminating) reject(new Error(`Pi isolation session ended before it was terminated: code=${String(code)} signal=${String(signal)}`)); });
      setTimeout(async () => { try { await terminate(); } catch (error) { reject(error); } }, 750).unref();
    });
    return runBounded("Pi isolation session", deadlineTimeout(deadline, "Pi isolation session"), () => operation, { signal: scope.signal, onTimeout: async () => { if (child !== undefined) await terminateOwnedChild(child, { label: "Pi isolation session", gracefulMs: 500, hardMs: 2_000 }); }, cleanupMs: 3_000 });
  };

  const humanCommand = async (agent, command, args, environment, description, deadline = Date.now() + 180_000) => {
    const grant = JSON.parse((await control(`/v1/control/grants?agent=${agent}`, "POST")).body);
    const output = await runOwnedCommand(command, args(grant), { cwd: staging, env: environment(grant), stdio: ["ignore", "pipe", "pipe"], label: description, timeoutMs: deadlineTimeout(deadline, description), gracefulMs: 1_000, hardMs: 2_000, maxBuffer: 72 * 1024, scope });
    return { output };
  };

  const openCodeHumanCommand = async (deadline) => {
    const agentHome = join(staging, "opencode-human-home");
    mkdirSync(agentHome, { recursive: true, mode: 0o700 });
    return humanCommand("opencode", "opencode", () => ["run", "--format", "json", "--model", `enclavis-connect/${localModelName}`, "A user asks: what is 17 plus 25? Reply with only the number."], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: agentHome, TMPDIR: tmpdir(), XDG_CONFIG_HOME: join(agentHome, ".config"), XDG_DATA_HOME: join(agentHome, ".local", "share"), OPENCODE_TEST_HOME: agentHome, OPENCODE_DISABLE_PROJECT_CONFIG: "true", ENCLAVIS_CONNECT_TOKEN: grant.token, OPENCODE_CONFIG: join(staging, "opencode.jsonc") }), "OpenCode human-style model session", deadline);
  };
  const hermesHumanCommand = (deadline) => humanCommand("hermes", "hermes", () => ["-z", "A user asks: what is 17 plus 25? Reply with only the number.", "--provider", "enclavis-connect", "--model", localModelName, "--toolsets", "hermes-cli"], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), HERMES_HOME: join(staging, "hermes"), ENCLAVIS_CONNECT_TOKEN: grant.token }), "Hermes human-style model session", deadline);
  const openClawHumanCommand = (deadline) => humanCommand("openclaw", "openclaw", () => ["agent", "--local", "--json", "--session-key", "agent:main:enclavis-connect-human-proof", "--message", "A user asks: what is 17 plus 25? Reply with only the number.", "--model", `enclavis-connect/${localModelName}`], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), OPENCLAW_STATE_DIR: join(staging, "openclaw"), OPENCLAW_CONFIG_PATH: join(staging, "openclaw", "openclaw.json"), ENCLAVIS_CONNECT_TOKEN: grant.token }), "OpenClaw human-style model session", deadline);

  return { piArtifactCommand, piCatalogueCommand, killPiDuringModelWork, openCodeHumanCommand, hermesHumanCommand, openClawHumanCommand };
};
