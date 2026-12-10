/* Schema v126: Always allow binds to a vault item, not a title, and a finished use of a login keeps its metadata only. */
import type { MigrationStep } from "./migrations.js";

/* One row per login set to Always allow, by vault and item, with the title and site it had when the person chose it. */
export const loginGrantsColumns = ["vault_id", "item_id", "title", "site", "set_at"] as const;
const loginGrants = `CREATE TABLE login_grants (
  vault_id TEXT NOT NULL CHECK (length(vault_id) = 64 AND vault_id NOT GLOB '*[^0-9a-f]*'),
  item_id  TEXT NOT NULL CHECK (length(item_id) = 32 AND item_id NOT GLOB '*[^0-9a-f]*'),
  title    TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 512),
  site     TEXT NOT NULL CHECK (length(site) BETWEEN 1 AND 512),
  set_at   TEXT NOT NULL CHECK (length(set_at) <= 64),
  PRIMARY KEY (vault_id, item_id)
) STRICT`;

/*
 * When a use of a login ends, its stored request keeps only the login's
 * title, the site and the method it was judged on. The body and headers it
 * carried were needed only to send it after the person's answer.
 */
export const loginRequestsForgetTrigger = `CREATE TRIGGER login_requests_forget AFTER UPDATE OF lifecycle_state ON invocations
WHEN NEW.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') AND (CASE WHEN json_valid(NEW.policy_context) THEN json_type(NEW.policy_context, '$.loginBinding') END) = 'object'
BEGIN
  UPDATE invocation_requests SET request_inline = json_object('login', json_extract(NEW.policy_context, '$.loginBinding.title'), 'origin', json_extract(NEW.policy_context, '$.loginBinding.origin'), 'method', json_extract(NEW.policy_context, '$.loginBinding.method')) WHERE invocation_id = NEW.invocation_id;
END`;

/* Grants by title named no item, so a renamed or replaced login kept them. They go, and each login asks again. */
export const migrationV126: MigrationStep = { version: 126, statements: ["DROP TABLE login_choices", loginGrants, loginRequestsForgetTrigger] };
