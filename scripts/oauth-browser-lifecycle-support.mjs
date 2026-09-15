import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBounded, runOwnedCommand, spawnOwnedChild, terminateOwnedChild } from "./bounded-io.mjs";
import { z } from "zod";

const textSchema = z.string();
const bufferSchema = z.instanceof(Buffer);
const objectSchema = z.record(z.string(), z.unknown());
export const textValue = (value) => textSchema.safeParse(value).data;
const commandText = (value) => textValue(value) ?? bufferSchema.safeParse(value).data?.toString("utf8") ?? "";
const visitStrings = (value, visit, depth = 0) => {
  if (depth > 5) return;
  const text = textValue(value);
  if (text !== undefined) { visit(text); return; }
  if (Array.isArray(value)) { for (const entry of value.slice(0, 64)) visitStrings(entry, visit, depth + 1); return; }
  const object = objectSchema.safeParse(value).data;
  if (object === undefined) return;
  for (const entry of Object.values(object).slice(0, 64)) visitStrings(entry, visit, depth + 1);
};
export const classifyPiCommandSettlement = ({ output, error, tool }) => {
  const stdout = commandText(output ?? error?.stdout).slice(-72 * 1024);
  const stderr = commandText(error?.stderr).slice(-72 * 1024);
  let parsedEvents = 0;
  let errorEvent = false;
  let modelOutput = false;
  let toolCalled = false;
  let toolCompleted = false;
  let toolFailed = false;
  for (const line of stdout.split("\n").slice(-512)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (objectSchema.safeParse(event).success !== true) continue;
    parsedEvents += 1;
    const values = [];
    visitStrings(event, (value) => { if (values.length < 256) values.push(value); });
    if (values.includes(tool)) toolCalled = true;
    if (values.some((value) => /(?:^|[._-])error(?:$|[._-])|(?:^|[._-])fail(?:ed|ure)?(?:$|[._-])/i.test(value))) errorEvent = true;
    if (values.some((value) => /assistant|message|text|content/i.test(value))) modelOutput = true;
    if (toolCalled && values.some((value) => /tool.*(?:result|complete|end)|(?:result|complete|end).*tool/i.test(value))) toolCompleted = true;
    if (toolCalled && values.some((value) => /tool.*(?:error|fail)|(?:error|fail).*tool/i.test(value))) toolFailed = true;
  }
  const combined = `${stdout}\n${stderr}`;
  const localError = textValue(error?.message) ?? "";
  const status = Number.isSafeInteger(error?.status) ? error.status : error === undefined ? 0 : 1;
  const signal = textValue(error?.signal);
  const providerRefusal = /\b(?:401|402|403|429)\b|unauthori[sz]ed|forbidden|quota|credit|rate.?limit/i.test(combined);
  const providerFailure = /provider|upstream|oauth|access.?token|refresh.?token/i.test(combined);
  const piErrorClass = status === 0 ? "none"
    : /^Pi [A-Za-z0-9_ -]+ session exceeded its \d+-byte output limit$/.test(localError) ? "runner_output_limit"
      : /OpenAI Responses stream ended before a terminal response event/i.test(stderr) ? "missing_terminal_event"
      : /Unexpected token|JSON.*(?:parse|syntax)|invalid.*(?:SSE|JSON)/i.test(stderr) ? "invalid_sse_json"
        : /Cannot read propert(?:y|ies).*\bid\b|response\.created.*(?:shape|invalid|missing)/i.test(stderr) ? "response_created_shape"
          : /Cannot read propert(?:y|ies).*\b(?:item|type)\b|startsWith is not a function|output_item.*(?:shape|invalid|missing)/i.test(stderr) ? "output_item_shape"
            : /Unhandled stop reason|Cannot read propert(?:y|ies)|is not a function|TypeError/i.test(stderr) ? "event_shape_error"
              : /Error Code\s+[^:]+:|response\.failed|response\.error/i.test(stderr) ? "provider_reported_error"
                : /Request was aborted|\babort(?:ed|ing)?\b|\bSIG(?:INT|TERM|KILL)\b/i.test(stderr) ? "request_aborted"
                  : /premature.*close|connection.*closed|socket.*(?:closed|hang up)|EPIPE/i.test(stderr) ? "connection_closed"
                    : /fetch failed|ECONN|ETIMEDOUT|network|transport/i.test(stderr) ? "transport_error"
                      : "other";
  return {
    child_exit_code: Math.max(0, status),
    child_signal: signal === undefined ? "none" : ["SIGINT", "SIGTERM", "SIGKILL"].includes(signal) ? signal : "other",
    pi_event_class: parsedEvents === 0 ? "none" : errorEvent ? "error" : toolCalled ? "tool" : modelOutput ? "model" : "other",
    model_terminal_class: status === 0 ? "success" : providerRefusal ? "provider_refusal" : providerFailure ? "provider_failure" : "local_failure",
    pi_error_class: piErrorClass,
    tool_called: toolCalled,
    tool_outcome: toolFailed ? "failed" : toolCompleted ? "completed" : toolCalled ? "started" : "not_observed",
  };
};
export const classifyDaemonError = (value) => {
  const text = commandText(value);
  if (text.length === 0) return "none";
  if (/codex_subscription|chatgpt|model.*oauth|oauth.*model/i.test(text)) return "model_oauth";
  if (/microsoft graph|graph\.microsoft|tool.*oauth|oauth.*tool/i.test(text)) return "tool_oauth";
  if (/upstream.*model|model.*upstream|provider.*model/i.test(text)) return "model_upstream";
  if (/invocation|catalogue|tool.*dispatch|dispatch.*tool/i.test(text)) return "tool_invocation";
  return "unknown";
};
const modelStreamSettlementClasses = new Set(["response_completed", "response_incomplete", "response_failed", "response_error", "error", "malformed_frame", "upstream_eof_incomplete", "transport_error", "downstream_closed", "guard_refusal", "authority_expired", "unexpected"]);
export const classifyDaemonModelStreamSettlement = (value) => {
  const text = commandText(value);
  let observed;
  for (const line of text.split("\n").slice(-256)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.event !== "model_stream_settlement" || !modelStreamSettlementClasses.has(event.settlementClass)) continue;
    observed = {
      daemon_model_stream_class: event.settlementClass,
      daemon_model_stream_output_started: event.outputStarted === true,
      daemon_model_stream_response_head_observed: event.responseHeadObserved === true,
      daemon_model_stream_response_completed_observed: event.responseCompletedObserved === true,
      daemon_model_stream_done_marker_observed: event.doneMarkerObserved === true,
      daemon_model_stream_downstream_closed: event.downstreamClosed === true,
      daemon_model_stream_valid_forwarded_event_count: Number.isSafeInteger(event.validForwardedEventCount) && event.validForwardedEventCount >= 0 && event.validForwardedEventCount <= 100_000 ? event.validForwardedEventCount : 0,
      daemon_model_stream_response_done_observed: event.responseDoneObserved === true,
      daemon_model_stream_last_event_class: typeof event.lastEventClass === "string" && /^(?:none|response_created|output_item_added|reasoning_delta|output_text_delta|refusal_delta|function_arguments_delta|function_arguments_done|output_item_done|response_completed|response_done|response_incomplete|response_failed|response_error|error|other)$/.test(event.lastEventClass) ? event.lastEventClass : "none",
      daemon_model_stream_last_event_contract_valid: event.lastEventContractValid === true,
    };
  }
  return observed ?? { daemon_model_stream_class: "none" };
};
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
export const oauthFailureBoundary = ({ error, observer, liveStage, releaseBinding, latestPrepareEvidence, latestStatusEvidence, modelActionEvidence, canaryEvents, latestTerminalDiagnostic }) => {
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
  if (latestPrepareEvidence !== undefined && !liveStage.startsWith("oauth_refresh_")) failure.prepare = latestPrepareEvidence;
  if (latestStatusEvidence !== undefined) failure.status = latestStatusEvidence;
  if (Array.isArray(modelActionEvidence) && modelActionEvidence.length > 0) failure.model_actions = modelActionEvidence;
  if (Array.isArray(canaryEvents) && canaryEvents.length > 0) failure.canary_events = canaryEvents;
  const invariant = textValue(error?.invariant);
  if (invariant !== undefined && /^[A-Za-z0-9 ._-]{1,160}$/.test(invariant)) failure.invariant = invariant;
  if (latestTerminalDiagnostic !== undefined) failure.terminal_diagnostic = latestTerminalDiagnostic;
  if (typeof error?.code === "string" && /^BROWSER_OBSERVER_(?:UNAVAILABLE|STARTUP_(?:TIMEOUT|EXIT|ERROR))$/.test(error.code)) {
    failure.reason = error.code;
    if (["Chrome", "Brave"].includes(error.browser)) failure.browser = error.browser;
    if (Number.isSafeInteger(error.browserExitCode) && error.browserExitCode >= 0) failure.browser_exit_code = error.browserExitCode;
    if (["none", "SIGINT", "SIGTERM", "SIGKILL", "other"].includes(error.childSignal)) failure.child_signal = error.childSignal;
    if (Number.isSafeInteger(error.cleanupEscalationCount) && error.cleanupEscalationCount >= 0) failure.cleanup_escalation_count = error.cleanupEscalationCount;
  }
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
export const oauthLifecycleExitCode = (result) => result?.status === "pass" ? 0 : 1;
export const reopenDesktopBrowserSession = async ({ control, observer, navigate, scope }) => {
  const response = await control("/v1/control/browser-ticket", "POST");
  let issued;
  try { issued = JSON.parse(response.body); } catch { throw new Error("Connect returned an invalid Desktop browser ticket"); }
  const origin = textValue(issued?.origin);
  const ticket = textValue(issued?.ticket);
  if (response.status !== 200 || origin === undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || ticket === undefined || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    throw new Error("Connect returned an invalid Desktop browser ticket");
  }
  await navigate(observer, `${origin}/#ticket=${ticket}`, ["One local connection point."], scope);
};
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
      // Pi's JSON mode repeats the growing partial assistant message on every
      // streamed delta. Keep the transcript bounded without terminating a
      // normal tool call before its final event can reach the agent.
      maxBuffer: 8 * 1024 * 1024,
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
    const holdHome = process.env.C3H_LIVE_HOLD_STATE === "1";
    const xdgConfigHome = join(agentHome, ".config");
    const xdgDataHome = holdHome ? join(agentHome, "xdg-data") : join(agentHome, ".local", "share");
    const xdgStateHome = holdHome ? join(agentHome, "xdg-state") : undefined;
    const configDir = join(xdgConfigHome, "opencode");
    const configPath = holdHome ? join(configDir, "opencode.jsonc") : join(staging, "opencode.jsonc");
    if (holdHome) mkdirSync(configDir, { recursive: true, mode: 0o700 });
    return humanCommand("opencode", "opencode", () => ["run", "--format", "json", "--model", `enclavis-connect/${localModelName}`, "A user asks: what is 17 plus 25? Reply with only the number."], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: agentHome, TMPDIR: tmpdir(), XDG_CONFIG_HOME: xdgConfigHome, XDG_DATA_HOME: xdgDataHome, ...(xdgStateHome === undefined ? {} : { XDG_STATE_HOME: xdgStateHome }), OPENCODE_TEST_HOME: agentHome, OPENCODE_DISABLE_PROJECT_CONFIG: "true", ENCLAVIS_CONNECT_TOKEN: grant.token, OPENCODE_CONFIG: configPath, OPENCODE_CONFIG_DIR: holdHome ? configDir : staging }), "OpenCode human-style model session", deadline);
  };
  const hermesHumanCommand = (deadline) => humanCommand("hermes", "hermes", () => ["-z", "A user asks: what is 17 plus 25? Reply with only the number.", "--provider", "enclavis-connect", "--model", localModelName, "--toolsets", "hermes-cli"], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), HERMES_HOME: join(staging, "hermes"), ENCLAVIS_CONNECT_TOKEN: grant.token }), "Hermes human-style model session", deadline);
  const openClawHumanCommand = (deadline) => humanCommand("openclaw", "openclaw", () => ["agent", "--local", "--json", "--session-key", "agent:main:enclavis-connect-human-proof", "--message", "A user asks: what is 17 plus 25? Reply with only the number.", "--model", `enclavis-connect/${localModelName}`], (grant) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), OPENCLAW_STATE_DIR: join(staging, "openclaw"), OPENCLAW_CONFIG_PATH: join(staging, "openclaw", "openclaw.json"), ENCLAVIS_CONNECT_TOKEN: grant.token }), "OpenClaw human-style model session", deadline);

  return { piArtifactCommand, piCatalogueCommand, killPiDuringModelWork, openCodeHumanCommand, hermesHumanCommand, openClawHumanCommand };
};
