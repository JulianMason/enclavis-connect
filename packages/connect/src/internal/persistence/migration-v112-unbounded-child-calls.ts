/* Schema v112: a program may make as many tool calls as its time, memory, Stop and spend allow, so
   a child call's number has no upper bound. SQLite cannot drop a CHECK in place, so this rebuilds
   invocations as SQLite documents: new table, copy every row with its rowid, drop, rename, then the
   same indexes and triggers. The step runs with foreign keys off, so dropping the old table does not
   cascade into the attempt rows, and the migrator checks the relations it touched before commit. */
import type { MigrationStep } from "./migrations.js";
import { billedAttemptsInsertTrigger, billedAttemptsUpdateTrigger } from "./migration-v104-attempt-billing.js";

const maximumSafeInteger = "9007199254740991";
const columns = "invocation_id, attachment_id, client_request_id, resource_address, catalogue_revision, input_digest, route_id, route_generation, selected_connection_id, selected_connection_generation, selected_upstream_model_id, model_attempts_json, policy_context, parent_invocation_id, child_ordinal, lifecycle_state, continuation_id, continuation_kind, continuation_digest, continuation_prompt, approval_decision, result_inline, result_artifact_id, result_sha256, result_media_type, result_size, failure_reason, failure_message, reconciliation_id, effect_reason, created_at, updated_at, provider_effect_context, model_attempt_format, connection_check, upstream_ms";

export const invocationsV112Table = `CREATE TABLE invocations_v112 (
  invocation_id        TEXT    NOT NULL PRIMARY KEY CHECK (length(invocation_id) = 64),
  attachment_id        TEXT    NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128),
  client_request_id    TEXT    NOT NULL CHECK (length(client_request_id) BETWEEN 1 AND 128),
  resource_address     TEXT    NOT NULL CHECK (length(resource_address) BETWEEN 1 AND 4096),
  catalogue_revision   INTEGER NOT NULL CHECK (catalogue_revision BETWEEN 0 AND ${maximumSafeInteger}),
  input_digest         TEXT    NOT NULL CHECK (length(input_digest) = 64),
  route_id             TEXT             CHECK (route_id IS NULL OR length(route_id) BETWEEN 1 AND 128),
  route_generation     INTEGER          CHECK (route_generation IS NULL OR route_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_connection_id TEXT           CHECK (selected_connection_id IS NULL OR length(selected_connection_id) BETWEEN 1 AND 128),
  selected_connection_generation INTEGER CHECK (selected_connection_generation IS NULL OR selected_connection_generation BETWEEN 1 AND ${maximumSafeInteger}),
  selected_upstream_model_id TEXT       CHECK (selected_upstream_model_id IS NULL OR length(selected_upstream_model_id) BETWEEN 1 AND 256),
  model_attempts_json  TEXT             NOT NULL DEFAULT '[]' CHECK (length(model_attempts_json) BETWEEN 2 AND 65536),
  policy_context       TEXT    NOT NULL CHECK (length(policy_context) BETWEEN 1 AND 4096),
  parent_invocation_id TEXT            REFERENCES invocations_v112 (invocation_id),
  child_ordinal        INTEGER         CHECK (child_ordinal >= 0),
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
  failure_reason       TEXT             CHECK (failure_reason IS NULL OR failure_reason IN ('invalid_request', 'stale_address', 'dispatch_failed', 'permission_denied', 'policy_changed', 'cancelled', 'unsupported_in_c0')),
  failure_message      TEXT             CHECK (failure_message IS NULL OR length(failure_message) BETWEEN 1 AND 2048),
  reconciliation_id    TEXT             CHECK (reconciliation_id IS NULL OR length(reconciliation_id) = 64),
  effect_reason        TEXT             CHECK (effect_reason IS NULL OR effect_reason IN ('provider_timeout', 'connection_lost', 'process_crash')),
  created_at           TEXT    NOT NULL,
  updated_at           TEXT    NOT NULL,
  provider_effect_context TEXT NOT NULL DEFAULT '{"kind":"none"}' CHECK (length(provider_effect_context) BETWEEN 2 AND 2048),
  model_attempt_format TEXT NOT NULL DEFAULT 'legacy' CHECK (model_attempt_format IN ('legacy', 'lease_v1')),
  connection_check     INTEGER NOT NULL DEFAULT 0 CHECK (connection_check IN (0, 1)),
  upstream_ms          INTEGER          CHECK (upstream_ms IS NULL OR upstream_ms >= 0),
  UNIQUE (attachment_id, client_request_id),
  CHECK ((parent_invocation_id IS NULL) = (child_ordinal IS NULL)),
  CHECK ((route_id IS NULL) = (route_generation IS NULL)),
  CHECK ((selected_connection_id IS NULL) = (selected_connection_generation IS NULL AND selected_upstream_model_id IS NULL)),
  CHECK ((lifecycle_state = 'approval_pending') = (continuation_id IS NOT NULL AND continuation_kind = 'approval' AND continuation_digest IS NOT NULL AND continuation_prompt IS NOT NULL AND approval_decision IS NULL)),
  CHECK ((approval_decision IS NULL) OR continuation_kind = 'approval'),
  CHECK ((lifecycle_state = 'succeeded') = ((result_sha256 IS NOT NULL AND result_media_type IS NOT NULL AND result_size IS NOT NULL) AND ((result_inline IS NOT NULL AND result_artifact_id IS NULL) OR (result_inline IS NULL AND result_artifact_id IS NOT NULL)))),
  CHECK ((lifecycle_state = 'failed') = (failure_reason IS NOT NULL AND failure_message IS NOT NULL)),
  CHECK ((lifecycle_state = 'effect_unknown') = (reconciliation_id IS NOT NULL AND effect_reason IS NOT NULL))
) STRICT`;

export const migrationV112: MigrationStep = {
  version: 112,
  foreignKeysOff: ["invocations", "invocation_requests", "invocation_attempts", "invocation_attempts_unreadable"],
  statements: [
    invocationsV112Table,
    `INSERT INTO invocations_v112 (rowid, ${columns}) SELECT rowid, ${columns} FROM invocations ORDER BY rowid`,
    "DROP TABLE invocations",
    "ALTER TABLE invocations_v112 RENAME TO invocations",
    "CREATE INDEX invocations_state ON invocations (lifecycle_state)",
    "CREATE UNIQUE INDEX invocations_parent_ordinal ON invocations (parent_invocation_id, child_ordinal) WHERE parent_invocation_id IS NOT NULL",
    "CREATE UNIQUE INDEX invocations_continuation ON invocations (continuation_id) WHERE continuation_id IS NOT NULL",
    "CREATE INDEX invocations_usage ON invocations (model_attempt_format, created_at)",
    billedAttemptsInsertTrigger,
    billedAttemptsUpdateTrigger,
  ],
};
