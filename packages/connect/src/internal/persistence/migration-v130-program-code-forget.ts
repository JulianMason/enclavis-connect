/* Schema v130: a program that has ended keeps no copy of its code, which can hold a password. */
import type { MigrationStep } from "./migrations.js";

/*
 * A harness can write a password into a program, for example to save a login.
 * Connect needs a program's code only while it runs or waits for the person:
 * the approval card shows it and an approved program runs it again. When the
 * program ends, its stored code is replaced by a note.
 */
export const programCodeForgetTrigger = `CREATE TRIGGER program_code_forget AFTER UPDATE OF lifecycle_state ON invocations
WHEN NEW.lifecycle_state IN ('succeeded', 'failed', 'effect_unknown') AND (CASE WHEN json_valid(NEW.resource_address) THEN json_extract(NEW.resource_address, '$.schema') END) = 'ConductorAddressV1'
BEGIN
  UPDATE invocation_requests SET request_inline = '// This program has ended. Connect keeps no copy of its code, because code can hold a password.' WHERE invocation_id = NEW.invocation_id;
END`;

export const migrationV130: MigrationStep = { version: 130, statements: [programCodeForgetTrigger] };
