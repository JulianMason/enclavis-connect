/* Schema v130: a program that saved a login keeps no copy of its code, which held the password. */
import type { MigrationStep } from "./migrations.js";

/*
 * A harness that saves a login through a program writes the password into
 * the program's code. When that save ends, the code Connect stored for the
 * program is replaced by a note. Nothing reads it after its calls are made.
 */
export const savedLoginProgramForgetTrigger = `CREATE TRIGGER saved_login_program_forget AFTER UPDATE OF lifecycle_state ON invocations
WHEN NEW.parent_invocation_id IS NOT NULL AND NEW.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') AND (CASE WHEN json_valid(NEW.policy_context) THEN json_extract(NEW.policy_context, '$.loginBinding.method') END) = 'SAVE'
BEGIN
  UPDATE invocation_requests SET request_inline = '// This program saved a login. Connect keeps no copy of its code, because the code held the password.' WHERE invocation_id = NEW.parent_invocation_id;
END`;

export const migrationV130: MigrationStep = { version: 130, statements: [savedLoginProgramForgetTrigger] };
