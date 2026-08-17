import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runOwnedCommand } from "../../scripts/bounded-io.mjs";
import { evidenceToolPaths } from "../../scripts/idle-resource-measure.mjs";
import { readonlySqliteArguments, validatePreservedDatabase } from "../../scripts/c0-live.mjs";

const temporaryRoots: string[] = [];
const makeDatabase = () => {
  const root = mkdtempSync(join(tmpdir(), "enclavis-c0-observer-test-"));
  temporaryRoots.push(root);
  const database = join(root, "connect.sqlite");
  execFileSync(evidenceToolPaths.sqlite3, [database, "PRAGMA application_id = 0x45434f4e; PRAGMA user_version = 1; CREATE TABLE state (value TEXT);"]);
  return { root, database };
};

afterEach(() => { for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("C0 cleanup database observer", () => {
  it("does not recreate a database when it disappears between existsSync and open", async () => {
    const { database } = makeDatabase();
    let existsChecks = 0;
    const valid = await validatePreservedDatabase({
      database,
      sqlite3Path: evidenceToolPaths.sqlite3,
      exists: () => { existsChecks += 1; return true; },
      execute: async (file: string, args: string[], options: Record<string, unknown>) => {
        unlinkSync(database);
        return runOwnedCommand(file, args, options);
      },
    });
    expect(existsChecks).toBe(1);
    expect(valid).toBe(false);
    expect(existsSync(database)).toBe(false);
  });

  it("places -readonly before the immutable database URI", () => {
    const { database } = makeDatabase();
    const args = readonlySqliteArguments(database, "PRAGMA integrity_check;");
    expect(args[0]).toBe("-readonly");
    expect(args[1]).toContain(database);
    expect(args.indexOf("-readonly")).toBeLessThan(args[1].indexOf(database));
  });

  it("preserves a valid database byte-for-byte and leaves its metadata unchanged", async () => {
    const { database } = makeDatabase();
    const beforeBytes = readFileSync(database);
    const beforeHash = createHash("sha256").update(beforeBytes).digest("hex");
    const beforeStat = lstatSync(database);
    await expect(validatePreservedDatabase({ database, sqlite3Path: evidenceToolPaths.sqlite3 })).resolves.toBe(true);
    const afterBytes = readFileSync(database);
    const afterStat = lstatSync(database);
    expect(createHash("sha256").update(afterBytes).digest("hex")).toBe(beforeHash);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it("does not create the owned WAL shared-memory sidecar", async () => {
    const { database } = makeDatabase();
    execFileSync(evidenceToolPaths.sqlite3, [database, "PRAGMA journal_mode=WAL; INSERT INTO state VALUES ('hot');"]);
    const sharedMemory = `${database}-shm`;
    if (existsSync(sharedMemory)) unlinkSync(sharedMemory);
    await expect(validatePreservedDatabase({ database, sqlite3Path: evidenceToolPaths.sqlite3 })).resolves.toBe(true);
    expect(existsSync(sharedMemory)).toBe(false);
  });
});
