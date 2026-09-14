/**
 * Invocation tables are kept apart from the connection/OAuth migration data:
 * they form one durable effect ledger, including Conductor children, rather
 * than a second program-run store.
 */
export const initialInvocationsTable = (maximumSafeInteger: string): string => `
CREATE TABLE invocations (
  invocation_id      TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id      TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id  TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address   TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest       TEXT    NOT NULL CHECK (length(input_digest) = 64),
  lifecycle_state    TEXT    NOT NULL CHECK (lifecycle_state IN ('accepted', 'dispatching', 'succeeded', 'failed', 'effect_unknown')),
  result_inline      TEXT             CHECK (result_inline IS NULL OR length(result_inline) <= 262144),
  result_sha256      TEXT             CHECK (result_sha256 IS NULL OR length(result_sha256) = 64),
  result_media_type  TEXT             CHECK (result_media_type IS NULL OR length(result_media_type) BETWEEN 1 AND 128),
  result_size        INTEGER          CHECK (result_size IS NULL OR result_size BETWEEN 0 AND 262144),
  failure_reason     TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'unsupported_in_c0')),
  failure_message    TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id  TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason      TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  UNIQUE (attachment_id, client_request_id),
  CHECK ((lifecycle_state = 'succeeded') = (result_inline IS NOT NULL AND result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL)),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT
`.trim();

export const invocationsWithConductorChildrenTable = (maximumSafeInteger: string): string => `
CREATE TABLE invocations_v18 (
  invocation_id        TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id        TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id    TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address     TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision   INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  parent_invocation_id TEXT            REFERENCES invocations_v18 (invocation_id),
  child_ordinal        INTEGER         CHECK (child_ordinal BETWEEN 0 AND 100000),
  lifecycle_state      TEXT    NOT NULL CHECK (lifecycle_state IN ('accepted', 'dispatching', 'succeeded', 'failed', 'effect_unknown')),
  result_inline        TEXT             CHECK (result_inline IS NULL OR length(result_inline) <= 262144),
  result_artifact_id   TEXT             REFERENCES artifacts (artifact_id),
  result_sha256        TEXT             CHECK (result_sha256 IS NULL OR length(result_sha256) = 64),
  result_media_type    TEXT             CHECK (result_media_type IS NULL OR length(result_media_type) BETWEEN 1 AND 128),
  result_size          INTEGER          CHECK (result_size IS NULL OR result_size BETWEEN 0 AND 1073741824),
  failure_reason       TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'unsupported_in_c0')),
  failure_message      TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id    TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason        TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL,
  UNIQUE (attachment_id, client_request_id),
  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),
  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT
`.trim();

/**
 * Version 19 freezes the small request needed to resume a pre-dispatch
 * approval.  It stays on the one invocation row: a second approval/workflow
 * ledger would make the owner decide one record while another record ran.
 */
export const invocationsWithApprovalTable = (maximumSafeInteger: string): string => `
CREATE TABLE invocations_v19 (
  invocation_id        TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id        TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id    TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address     TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision   INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  request_inline       TEXT             CHECK (request_inline IS NULL OR length(request_inline) <= 65536),
  parent_invocation_id TEXT            REFERENCES invocations_v19 (invocation_id),
  child_ordinal        INTEGER         CHECK (child_ordinal BETWEEN 0 AND 100000),
  lifecycle_state      TEXT    NOT NULL CHECK (lifecycle_state IN ('accepted', 'approval_pending', 'dispatching', 'succeeded', 'failed', 'effect_unknown')),
  continuation_id      TEXT             CHECK (continuation_id IS NULL OR length(continuation_id) = 64),
  continuation_kind    TEXT             CHECK (continuation_kind IS NULL OR continuation_kind IN ('approval', 'authorization')),
  continuation_digest  TEXT             CHECK (continuation_digest IS NULL OR length(continuation_digest) = 64),
  continuation_prompt  TEXT             CHECK (continuation_prompt IS NULL OR length(continuation_prompt) BETWEEN 1 AND 2048),
  approval_decision    TEXT             CHECK (approval_decision IS NULL OR approval_decision IN ('approve', 'deny')),
  result_inline        TEXT             CHECK (result_inline IS NULL OR length(result_inline) <= 262144),
  result_artifact_id   TEXT             REFERENCES artifacts (artifact_id),
  result_sha256        TEXT             CHECK (result_sha256 IS NULL OR length(result_sha256) = 64),
  result_media_type    TEXT             CHECK (result_media_type IS NULL OR length(result_media_type) BETWEEN 1 AND 128),
  result_size          INTEGER          CHECK (result_size IS NULL OR result_size BETWEEN 0 AND 1073741824),
  failure_reason       TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'unsupported_in_c0')),
  failure_message      TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id    TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason        TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL,
  UNIQUE (attachment_id, client_request_id),
  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),
  CHECK ((lifecycle_state = 'approval_pending') = (continuation_id IS NOT NULL AND continuation_kind = 'approval' AND continuation_digest IS NOT NULL AND continuation_prompt IS NOT NULL AND approval_decision IS NULL)),
  CHECK ((approval_decision IS NULL) OR continuation_kind = 'approval'),
  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT
`.trim();

/**
 * Version 31 freezes the policy decision that admitted an invocation.  A
 * resumed approval still checks current policy before dispatch, but this row
 * remains the auditable answer to which generation originally accepted it.
 */
export const invocationsWithToolkitPolicyTable = (maximumSafeInteger: string): string => `
CREATE TABLE invocations_v31 (
  invocation_id        TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id        TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id    TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address     TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision   INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  request_inline       TEXT             CHECK (request_inline IS NULL OR length(request_inline) <= 65536),
  policy_context       TEXT    NOT NULL CHECK (length(policy_context) BETWEEN 1 AND 4096),
  parent_invocation_id TEXT            REFERENCES invocations_v31 (invocation_id),
  child_ordinal        INTEGER         CHECK (child_ordinal BETWEEN 0 AND 100000),
  lifecycle_state      TEXT    NOT NULL CHECK (lifecycle_state IN ('accepted', 'approval_pending', 'dispatching', 'succeeded', 'failed', 'effect_unknown')),
  continuation_id      TEXT             CHECK (continuation_id IS NULL OR length(continuation_id) = 64),
  continuation_kind    TEXT             CHECK (continuation_kind IS NULL OR continuation_kind IN ('approval', 'authorization')),
  continuation_digest  TEXT             CHECK (continuation_digest IS NULL OR length(continuation_digest) = 64),
  continuation_prompt  TEXT             CHECK (continuation_prompt IS NULL OR length(continuation_prompt) BETWEEN 1 AND 2048),
  approval_decision    TEXT             CHECK (approval_decision IS NULL OR approval_decision IN ('approve', 'deny')),
  result_inline        TEXT             CHECK (result_inline IS NULL OR length(result_inline) <= 262144),
  result_artifact_id   TEXT             REFERENCES artifacts (artifact_id),
  result_sha256        TEXT             CHECK (result_sha256 IS NULL OR length(result_sha256) = 64),
  result_media_type    TEXT             CHECK (result_media_type IS NULL OR length(result_media_type) BETWEEN 1 AND 128),
  result_size          INTEGER          CHECK (result_size IS NULL OR result_size BETWEEN 0 AND 1073741824),
  failure_reason       TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'policy_changed', 'unsupported_in_c0')),
  failure_message      TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id    TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason        TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL,
  UNIQUE (attachment_id, client_request_id),
  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),
  CHECK ((lifecycle_state = 'approval_pending') = (continuation_id IS NOT NULL AND continuation_kind = 'approval' AND continuation_digest IS NOT NULL AND continuation_prompt IS NOT NULL AND approval_decision IS NULL)),
  CHECK ((approval_decision IS NULL) OR continuation_kind = 'approval'),
  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT
`.trim();

/**
 * Version 35's route admission could mark a dispatched attempt as succeeded
 * before its result bytes had been materialised.  Keep that exact historical
 * shape here; version 36 is the deliberate repair that rewrites those rows.
 */
export const invocationsWithModelRouteV35Table = (maximumSafeInteger: string): string => invocationsWithToolkitPolicyTable(maximumSafeInteger)
  .replaceAll("invocations_v31", "invocations_v35")
  .replace("  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),", `  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  route_id             TEXT             CHECK (route_id IS NULL OR length(route_id) BETWEEN 1 AND 128),
  route_generation     INTEGER          CHECK (route_generation IS NULL OR route_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_connection_id TEXT           CHECK (selected_connection_id IS NULL OR length(selected_connection_id) BETWEEN 1 AND 128),
  selected_connection_generation INTEGER CHECK (selected_connection_generation IS NULL OR selected_connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_upstream_model_id TEXT       CHECK (selected_upstream_model_id IS NULL OR length(selected_upstream_model_id) BETWEEN 1 AND 256),
  model_attempts_json  TEXT             NOT NULL DEFAULT '[]' CHECK (length(model_attempts_json) BETWEEN 2 AND 65536),`)
  .replace("  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),", "  CHECK ((lifecycle_state = 'succeeded') = (((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL))) OR (lifecycle_state = 'succeeded' AND selected_upstream_model_id IS NOT NULL AND model_attempts_json <> '[]'))),")
  .replace("  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),", "  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),\n  CHECK ((route_id IS NULL) = (route_generation IS NULL)),\n  CHECK ((selected_connection_id IS NULL) = (selected_connection_generation IS NULL AND selected_upstream_model_id IS NULL)),");
/** Current route-aware invocation schema. Version 36 closes the v35 gap. */
export const invocationsWithModelRouteTable = (maximumSafeInteger: string): string => invocationsWithToolkitPolicyTable(maximumSafeInteger)
  .replaceAll("invocations_v31", "invocations_v36")
  .replace("  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),", `  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  route_id             TEXT             CHECK (route_id IS NULL OR length(route_id) BETWEEN 1 AND 128),
  route_generation     INTEGER          CHECK (route_generation IS NULL OR route_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_connection_id TEXT           CHECK (selected_connection_id IS NULL OR length(selected_connection_id) BETWEEN 1 AND 128),
  selected_connection_generation INTEGER CHECK (selected_connection_generation IS NULL OR selected_connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_upstream_model_id TEXT       CHECK (selected_upstream_model_id IS NULL OR length(selected_upstream_model_id) BETWEEN 1 AND 256),
  model_attempts_json  TEXT             NOT NULL DEFAULT '[]' CHECK (length(model_attempts_json) BETWEEN 2 AND 65536),`)
  .replace("  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),", "  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),\n  CHECK ((route_id IS NULL) = (route_generation IS NULL)),\n  CHECK ((selected_connection_id IS NULL) = (selected_connection_generation IS NULL AND selected_upstream_model_id IS NULL)),");

/** The model endpoint admits at most one MiB of request bytes for durable replay. */
export const invocationsWithModelRouteRequestCapacityTable = (maximumSafeInteger: string): string => invocationsWithModelRouteTable(maximumSafeInteger)
  .replaceAll("invocations_v36", "invocations_v53")
  .replace("request_inline       TEXT             CHECK (request_inline IS NULL OR length(request_inline) <= 65536)", "request_inline       TEXT             CHECK (request_inline IS NULL OR length(CAST(request_inline AS BLOB)) <= 1048576)")
  .replace("  UNIQUE (attachment_id, client_request_id),", "  provider_effect_context TEXT NOT NULL DEFAULT '{\"kind\":\"none\"}' CHECK (length(provider_effect_context) BETWEEN 2 AND 2048),\n  UNIQUE (attachment_id, client_request_id),");

/** Version 58 adds cancellation without changing any historical schema fingerprint. */
export const invocationsWithCancellationTable = (maximumSafeInteger: string): string => invocationsWithModelRouteRequestCapacityTable(maximumSafeInteger)
  .replaceAll("invocations_v53", "invocations_v58")
  .replace("failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'policy_changed', 'unsupported_in_c0')", "failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'policy_changed', 'cancelled', 'unsupported_in_c0')")
  .replace("  provider_effect_context TEXT NOT NULL DEFAULT '{\"kind\":\"none\"}' CHECK (length(provider_effect_context) BETWEEN 2 AND 2048),\n  UNIQUE (attachment_id, client_request_id),", "  provider_effect_context TEXT NOT NULL DEFAULT '{\"kind\":\"none\"}' CHECK (length(provider_effect_context) BETWEEN 2 AND 2048),\n  model_attempt_format TEXT NOT NULL DEFAULT 'legacy' CHECK (model_attempt_format IN ('legacy', 'lease_v1')),\n  UNIQUE (attachment_id, client_request_id),");
