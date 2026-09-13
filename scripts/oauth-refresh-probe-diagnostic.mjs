import { DatabaseSync } from "node:sqlite";
import { classifyDaemonError, classifyDaemonModelStreamSettlement, classifyPiCommandSettlement, textValue } from "./oauth-browser-lifecycle-support.mjs";

const numberValue = (value) => Number.isFinite(value) ? value : undefined;
const readExternalWitness = ({ databasePath, provider, source }) => {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const candidates = database.prepare("SELECT tool_catalogue.connection_id, tool_catalogue.connection_generation, operation_key, delivery_recipe, tool_connections.revision AS catalogue_revision FROM tool_catalogue JOIN tool_connections ON tool_connections.connection_id = tool_catalogue.connection_id AND tool_connections.generation = tool_catalogue.connection_generation WHERE tool_connections.label = ? AND tool_connections.source = ? AND tool_connections.lifecycle_state = 'connected' AND tool_connections.enabled = 1").all(provider, source);
    const graphGetMe = candidates.map((candidate) => { try { return { connectionId: textValue(candidate.connection_id), connectionGeneration: numberValue(candidate.connection_generation), operationKey: textValue(candidate.operation_key), catalogueRevision: numberValue(candidate.catalogue_revision), recipe: JSON.parse(candidate.delivery_recipe) }; } catch { return undefined; } }).find((candidate) => candidate?.recipe?.method === "GET" && candidate.recipe.path === "/me" && candidate.recipe.server === "https://graph.microsoft.com/v1.0");
    const refresh = graphGetMe?.connectionId === undefined ? undefined : database.prepare("SELECT COUNT(*) AS count FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'refresh' AND lifecycle_state = 'succeeded'").get(graphGetMe.connectionId);
    const invocation = graphGetMe?.operationKey === undefined || graphGetMe.connectionId === undefined || graphGetMe.connectionGeneration === undefined ? undefined : database.prepare("SELECT COUNT(*) AS count FROM invocations WHERE json_extract(resource_address, '$.connectionId') = ? AND CAST(json_extract(resource_address, '$.connectionGeneration') AS INTEGER) = ? AND json_extract(resource_address, '$.operationKey') = ? AND lifecycle_state = 'succeeded'").get(graphGetMe.connectionId, graphGetMe.connectionGeneration, graphGetMe.operationKey);
    const authorization = graphGetMe?.connectionId === undefined ? undefined : database.prepare("SELECT updated_at FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND lifecycle_state = 'succeeded' ORDER BY updated_at DESC LIMIT 1").get(graphGetMe.connectionId);
    return { graphGetMe, refreshOperations: Number.isSafeInteger(refresh?.count) ? refresh.count : 0, succeededInvocationCount: Number.isSafeInteger(invocation?.count) ? invocation.count : 0, authorizedAt: textValue(authorization?.updated_at) };
  } finally { database.close(); }
};

export const readRefreshProbeDiagnostic = ({ databasePath, modelConnection, graph }) => {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const latestOAuth = (connectionId) => connectionId === undefined ? undefined : database.prepare("SELECT lifecycle_state, failure_code FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'refresh' ORDER BY created_at DESC LIMIT 1").get(connectionId);
  const countOAuth = (connectionId) => connectionId === undefined ? 0 : Number(database.prepare("SELECT COUNT(*) AS count FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'refresh'").get(connectionId)?.count ?? 0);
  try {
    const model = modelConnection === undefined ? undefined : database.prepare("SELECT connection_id, generation, lifecycle_state FROM model_connections WHERE connection_id = ? AND generation = ?").get(modelConnection.connectionId, modelConnection.connectionGeneration);
    const modelConnectionId = textValue(model?.connection_id);
    const modelInvocation = modelConnectionId === undefined ? undefined : database.prepare("SELECT lifecycle_state, model_attempts_json, effect_reason, failure_reason FROM invocations WHERE selected_connection_id = ? AND selected_connection_generation = ? ORDER BY created_at DESC LIMIT 1").get(modelConnectionId, modelConnection.connectionGeneration);
    const modelInvocationCount = modelConnectionId === undefined ? 0 : Number(database.prepare("SELECT COUNT(*) AS count FROM invocations WHERE selected_connection_id = ? AND selected_connection_generation = ?").get(modelConnectionId, modelConnection.connectionGeneration)?.count ?? 0);
    const graphInvocation = graph?.connectionId === undefined || graph.connectionGeneration === undefined || graph.operationKey === undefined ? undefined : database.prepare("SELECT lifecycle_state, failure_reason FROM invocations WHERE json_extract(resource_address, '$.connectionId') = ? AND CAST(json_extract(resource_address, '$.connectionGeneration') AS INTEGER) = ? AND json_extract(resource_address, '$.operationKey') = ? ORDER BY created_at DESC LIMIT 1").get(graph.connectionId, graph.connectionGeneration, graph.operationKey);
    const graphInvocationCount = graph?.connectionId === undefined || graph.connectionGeneration === undefined || graph.operationKey === undefined ? 0 : Number(database.prepare("SELECT COUNT(*) AS count FROM invocations WHERE json_extract(resource_address, '$.connectionId') = ? AND CAST(json_extract(resource_address, '$.connectionGeneration') AS INTEGER) = ? AND json_extract(resource_address, '$.operationKey') = ?").get(graph.connectionId, graph.connectionGeneration, graph.operationKey)?.count ?? 0);
    const graphConnection = graph?.connectionId === undefined || graph.connectionGeneration === undefined ? undefined : database.prepare("SELECT lifecycle_state FROM tool_connections WHERE connection_id = ? AND generation = ?").get(graph.connectionId, graph.connectionGeneration);
    const modelRefresh = latestOAuth(modelConnectionId);
    const graphRefresh = latestOAuth(graph?.connectionId);
    let attempt;
    try {
      const attempts = JSON.parse(textValue(modelInvocation?.model_attempts_json) ?? "[]");
      attempt = Array.isArray(attempts) ? attempts.filter((entry) => entry?.connectionId === modelConnectionId && entry?.connectionGeneration === modelConnection.connectionGeneration).at(-1) : undefined;
    } catch {}
    const modelLifecycle = textValue(modelInvocation?.lifecycle_state) ?? "none";
    const deliveryState = ({ accepted: "accepted", dispatching: "dispatching", succeeded: "completed", failed: "failed", effect_unknown: "effect_unknown" })[modelLifecycle] ?? "unknown";
    const providerStatus = Number.isSafeInteger(attempt?.providerStatus) && attempt.providerStatus >= 100 && attempt.providerStatus <= 599 ? attempt.providerStatus : undefined;
    return {
      model_connection_state: textValue(model?.lifecycle_state) ?? "missing",
      model_invocation_count: modelInvocationCount,
      model_invocation_lifecycle_state: textValue(modelInvocation?.lifecycle_state) ?? "none",
      model_delivery_state: deliveryState,
      model_attempt_state: textValue(attempt?.status) ?? "none",
      model_terminal_class: textValue(attempt?.terminalClass) ?? (attempt?.status === "admitted" ? "pending" : "not_observed"),
      model_attempt_output_started: attempt?.outputStarted === true,
      provider_status: providerStatus,
      provider_request_id_observed: textValue(attempt?.providerRequestId) !== undefined,
      model_effect_code: textValue(modelInvocation?.effect_reason) ?? "none",
      model_failure_code: textValue(modelInvocation?.failure_reason) ?? "none",
      model_refresh_operation_count: countOAuth(modelConnectionId),
      model_refresh_lifecycle_state: textValue(modelRefresh?.lifecycle_state) ?? "none",
      model_refresh_failure_code: textValue(modelRefresh?.failure_code) ?? "none",
      graph_connection_state: textValue(graphConnection?.lifecycle_state) ?? "missing",
      graph_invocation_count: graphInvocationCount,
      graph_invocation_lifecycle_state: textValue(graphInvocation?.lifecycle_state) ?? "none",
      graph_invocation_failure_code: textValue(graphInvocation?.failure_reason) ?? "none",
      graph_refresh_operation_count: countOAuth(graph?.connectionId),
      graph_refresh_lifecycle_state: textValue(graphRefresh?.lifecycle_state) ?? "none",
      graph_refresh_failure_code: textValue(graphRefresh?.failure_code) ?? "none",
    };
  } finally { database.close(); }
};

export const observeMicrosoftGraphRefresh = async ({ databasePath, provider, source, modelConnection, connectionId, refreshBaseline, initialDelayMs, pollMs, diagnosticOnce, exercisePi, evidence, clearDaemonErrors, daemonErrors, piCatalogueCommand, eventually, waitWithinScope, setStage }) => {
  let witness = readExternalWitness({ databasePath, provider, source });
  let refreshOperations = witness.refreshOperations;
  if (witness.graphGetMe === undefined || witness.graphGetMe.connectionId !== connectionId || witness.succeededInvocationCount < 1) throw new Error("external Microsoft Graph did not produce a completed harmless GET /me invocation witness");
  evidence?.record({ leg: "oauth_graph_witness", source: "upstream", command: "Attached agent invoked Microsoft Graph GET /me through the durable catalogue", stdout: { provider, method: witness.graphGetMe.recipe.method, path: witness.graphGetMe.recipe.path, endpoint: witness.graphGetMe.recipe.server, connection_generation: witness.graphGetMe.connectionGeneration, invocation: "succeeded" } });
  if (!exercisePi || refreshOperations > refreshBaseline && !diagnosticOnce) return refreshOperations;
  if (modelConnection?.connectionId === undefined || !Number.isSafeInteger(modelConnection.connectionGeneration)) throw new Error("exact selected model route was unavailable for refresh diagnostics");
  const authorizedAt = Date.parse(witness.authorizedAt ?? "");
  if (!Number.isFinite(authorizedAt)) throw new Error("external OAuth authorization completion time was unavailable");
  setStage("oauth_refresh_wait");
  await waitWithinScope(Math.max(0, authorizedAt + initialDelayMs - Date.now()), "external OAuth refresh observation wait");
  let attempt = 0;
  let diagnosticCompleted = false;
  while (diagnosticOnce ? attempt === 0 : refreshOperations <= refreshBaseline) {
    attempt += 1;
    setStage("oauth_refresh_invoke");
    witness = readExternalWitness({ databasePath, provider, source });
    const graph = witness.graphGetMe;
    if (graph?.connectionId === undefined || graph.connectionGeneration === undefined || graph.operationKey === undefined || graph.catalogueRevision === undefined) throw new Error("external Microsoft Graph GET /me disappeared before refresh observation");
    const beforeInvocationCount = witness.succeededInvocationCount;
    const target = { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: graph.connectionId, connectionGeneration: graph.connectionGeneration, resourceKind: "tool", operationKey: graph.operationKey }, catalogueRevision: graph.catalogueRevision, input: {} };
    const diagnosticInput = { databasePath, modelConnection, graph };
    const beforeDiagnostic = readRefreshProbeDiagnostic(diagnosticInput);
    clearDaemonErrors();
    let transcript;
    let commandError;
    try { transcript = await piCatalogueCommand("enclavis_connect_invoke", `Use enclavis_connect_invoke now with exactly ${JSON.stringify(target)}. Do not use another tool. After it returns, reply only with ok.`); }
    catch (error) { commandError = error; }
    const afterDiagnostic = readRefreshProbeDiagnostic(diagnosticInput);
    const commandDiagnostic = classifyPiCommandSettlement({ output: transcript, error: commandError, tool: "enclavis_connect_invoke" });
    const errors = daemonErrors();
    evidence?.record({ leg: "oauth_refresh_probe_diagnostic", source: "agent", command: "Record redacted Pi and owner-ledger refresh probe settlement", stdout: { attempt, probe_phase: "pi_command", ...commandDiagnostic, ...afterDiagnostic, model_invocation_delta: Math.max(0, afterDiagnostic.model_invocation_count - beforeDiagnostic.model_invocation_count), graph_invocation_delta: Math.max(0, afterDiagnostic.graph_invocation_count - beforeDiagnostic.graph_invocation_count), model_refresh_operation_delta: Math.max(0, afterDiagnostic.model_refresh_operation_count - beforeDiagnostic.model_refresh_operation_count), graph_refresh_operation_delta: Math.max(0, afterDiagnostic.graph_refresh_operation_count - beforeDiagnostic.graph_refresh_operation_count), daemon_error_class: classifyDaemonError(errors), ...classifyDaemonModelStreamSettlement(errors) }, exitCode: commandDiagnostic.child_exit_code });
    if (commandError !== undefined) throw commandError;
    witness = await eventually(() => {
      const observed = readExternalWitness({ databasePath, provider, source });
      const sameTarget = observed.graphGetMe?.connectionId === graph.connectionId && observed.graphGetMe?.connectionGeneration === graph.connectionGeneration && observed.graphGetMe?.operationKey === graph.operationKey;
      return sameTarget && observed.succeededInvocationCount > beforeInvocationCount ? observed : undefined;
    }, "Pi did not produce a new succeeded Microsoft Graph GET /me invocation row", 30_000);
    refreshOperations = witness.refreshOperations;
    evidence?.record({ leg: "oauth_refresh_probe", source: "agent", command: "Pi invoked Microsoft Graph GET /me after the packaged daemon restart", stdout: { attempt, invocation: "succeeded", invocation_count: witness.succeededInvocationCount, refresh: refreshOperations > refreshBaseline ? "observed" : "not_due" } });
    if (diagnosticOnce) { diagnosticCompleted = true; break; }
    if (refreshOperations <= refreshBaseline) {
      setStage("oauth_refresh_wait");
      await waitWithinScope(pollMs, "external OAuth refresh observation poll");
    }
  }
  if (diagnosticCompleted) evidence?.record({ leg: "oauth_refresh_probe_diagnostic", source: "system", command: "Stop after one clean diagnostic probe", stdout: { status: "blocked", reason: "REFRESH_DIAGNOSTIC_COMPLETE" } });
  else evidence?.record({ leg: "oauth_lifecycle", source: "upstream", command: "Connect refreshed the durable external OAuth grant after packaged daemon restart", stdout: { provider, refresh_operations: refreshOperations, refresh: "observed" } });
  return refreshOperations;
};
