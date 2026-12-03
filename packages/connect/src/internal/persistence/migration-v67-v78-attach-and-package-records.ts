/* Schema v67 to v78: what an attach kept and why it stopped, Skill folder records, connection checks and Package recovery facts. */
import type { MigrationStep } from "./migrations.js";
import { packageProjectionReceiptsByFolderTable, packageProjectionIntentsByFolderTable } from "./migration-schema-definitions.js";

export const migrationsV67ToV78: readonly MigrationStep[] = [
  // The copies an attach kept of the owner's files, so a refused rollback still says where they are after a restart.
  { version: 67, statements: ["ALTER TABLE attachments ADD COLUMN kept_copies TEXT CHECK (kept_copies IS NULL OR (json_valid(kept_copies) AND json_type(kept_copies) = 'array'))"] },
  // What stopped a rolled back attach test before the model was called, so a replayed answer says the same as the live one.
  { version: 68, statements: ["ALTER TABLE attachments ADD COLUMN canary_stop TEXT CHECK (canary_stop IS NULL OR (length(canary_stop) <= 128 AND json_valid(canary_stop) AND json_type(canary_stop) = 'object'))", "ALTER TABLE attachments ADD COLUMN canary_detail TEXT CHECK (canary_detail IS NULL OR (length(canary_detail) <= 262144 AND json_valid(canary_detail) AND json_type(canary_detail) = 'object'))"] },
  // Why an attempt ended before any test ran, so a replayed answer says the same as the live one.
  { version: 69, statements: ["ALTER TABLE attachments ADD COLUMN apply_failure TEXT CHECK (apply_failure IS NULL OR (length(apply_failure) <= 32768 AND json_valid(apply_failure) AND json_type(apply_failure) = 'object'))"] },
  // When Connect answered that the file changed while it checked and left it, so a replay after the file is back can say so.
  { version: 70, statements: ["ALTER TABLE attachments ADD COLUMN left_changed_at TEXT CHECK (left_changed_at IS NULL OR length(left_changed_at) <= 64)"] },
  // One record per Skill folder, so a copy can leave a folder an agent no longer writes to while its new copy lands in the one it does.
  { version: 71, statements: [
    packageProjectionReceiptsByFolderTable,
    packageProjectionIntentsByFolderTable,
    "INSERT INTO package_projection_receipts_v71 SELECT r.*, COALESCE((SELECT CASE WHEN length(json_extract(i.canonical_target_json, '$.canonicalTargetId')) = 64 THEN json_extract(i.canonical_target_json, '$.canonicalTargetId') END FROM package_projection_intents i WHERE i.installation_id = r.installation_id AND i.target_id = r.target_id AND i.contribution_id = r.contribution_id), '0000000000000000000000000000000000000000000000000000000000000000') FROM package_projection_receipts r",
    "INSERT INTO package_projection_intents_v71 SELECT i.*, COALESCE(CASE WHEN length(json_extract(i.canonical_target_json, '$.canonicalTargetId')) = 64 THEN json_extract(i.canonical_target_json, '$.canonicalTargetId') END, '0000000000000000000000000000000000000000000000000000000000000000') FROM package_projection_intents i",
    "DROP TABLE package_projection_receipts", "ALTER TABLE package_projection_receipts_v71 RENAME TO package_projection_receipts", "CREATE INDEX package_receipts_installation ON package_projection_receipts (installation_id)",
    "DROP TABLE package_projection_intents", "ALTER TABLE package_projection_intents_v71 RENAME TO package_projection_intents", "CREATE INDEX package_projection_intents_installation ON package_projection_intents (installation_id)",
  ] },
  // When Connect last asked each connection's upstream, so the owner can see how fresh a connection's state is.
  { version: 72, statements: ["CREATE TABLE connection_checks (connection_id TEXT NOT NULL PRIMARY KEY CHECK (length(connection_id) BETWEEN 1 AND 128), checked_at TEXT NOT NULL CHECK (length(checked_at) <= 64)) STRICT"] },
  // The harnesses an enabled Package had copies for when the owner turned it off, so turning it on again writes to those and no others.
  { version: 73, statements: ["CREATE TABLE package_target_choices (installation_id TEXT NOT NULL PRIMARY KEY REFERENCES package_installations (installation_id) ON DELETE CASCADE, agent_ids_json TEXT NOT NULL CHECK (length(agent_ids_json) BETWEEN 2 AND 65536), updated_at TEXT NOT NULL CHECK (length(updated_at) <= 64)) STRICT"] },
  // The Skills an approved attach still owes its harness, so a stop between the attach and the Skills does not lose them.
  { version: 74, statements: ["CREATE TABLE attach_skill_follow_ups (plan_id TEXT NOT NULL PRIMARY KEY CHECK (length(plan_id) BETWEEN 1 AND 128), agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 128), direction TEXT NOT NULL CHECK (direction IN ('add', 'remove')), skills_json TEXT NOT NULL CHECK (length(skills_json) <= 262144 AND json_valid(skills_json) AND json_type(skills_json) = 'array'), confirmation_context TEXT NOT NULL CHECK (length(confirmation_context) <= 512), created_at TEXT NOT NULL CHECK (length(created_at) <= 64)) STRICT"] },
  // A repair made at an attachment's own generation, recorded before the row or the file moves, with its answer once it ends.
  { version: 75, statements: ["CREATE TABLE attachment_repairs (plan_id TEXT NOT NULL PRIMARY KEY CHECK (length(plan_id) BETWEEN 1 AND 128), plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64), attachment_id TEXT NOT NULL CHECK (length(attachment_id) BETWEEN 1 AND 128), generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991), state TEXT NOT NULL CHECK (state IN ('staged', 'settled', 'repair_required')), before_json TEXT NOT NULL CHECK (length(before_json) <= 4194304 AND json_valid(before_json)), after_json TEXT NOT NULL CHECK (length(after_json) <= 4194304 AND json_valid(after_json)), source_bytes TEXT CHECK (source_bytes IS NULL OR length(source_bytes) <= 1048576), attempted INTEGER NOT NULL CHECK (attempted IN (0, 1)), result_json TEXT CHECK (result_json IS NULL OR (length(result_json) <= 65536 AND json_valid(result_json))), created_at TEXT NOT NULL CHECK (length(created_at) <= 64), settled_at TEXT CHECK (settled_at IS NULL OR length(settled_at) <= 64), CHECK ((state = 'staged') = (result_json IS NULL))) STRICT"] },
  // The state a Package was in before its staged change, so a rollback puts back that state and not a guess.
  { version: 76, statements: ["ALTER TABLE package_installations ADD COLUMN predecessor_lifecycle_state TEXT CHECK (predecessor_lifecycle_state IS NULL OR predecessor_lifecycle_state IN ('enabled', 'disabled', 'failed'))", "ALTER TABLE package_installations ADD COLUMN predecessor_desired_state TEXT CHECK (predecessor_desired_state IS NULL OR predecessor_desired_state IN ('enabled', 'disabled'))"] },
  // The kind of change a Package row staged, so recovery tells an uninstall from a disable or a change of harnesses.
  { version: 77, statements: ["ALTER TABLE package_installations ADD COLUMN staged_operation TEXT CHECK (staged_operation IS NULL OR staged_operation IN ('update', 'retarget', 'set_targets', 'enable', 'disable', 'uninstall'))"] },
  // How a connection's last check ended, so a provider that stopped answering does not read as ready.
  { version: 78, statements: ["ALTER TABLE connection_checks ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('answered', 'no_answer', 'credential_rejected'))"] },
];
