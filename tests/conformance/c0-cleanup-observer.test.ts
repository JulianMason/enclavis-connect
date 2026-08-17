import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  it("uses the live database path directly for read-only observation", () => {
    const { database } = makeDatabase();
    const args = readonlySqliteArguments(database, "PRAGMA integrity_check;");
    expect(args).toEqual(["-readonly", database, "PRAGMA integrity_check;"]);
  });

  it("reads the real application id and user version from an uncheckpointed live WAL", () => {
    const { database } = makeDatabase();
    const writer = new DatabaseSync(database);
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA application_id=0x45434f4e; PRAGMA user_version=7; CREATE TABLE wal_state (value TEXT); BEGIN; INSERT INTO wal_state VALUES ('hot'); COMMIT;");
      const output = execFileSync(evidenceToolPaths.sqlite3, readonlySqliteArguments(database, "PRAGMA application_id; PRAGMA user_version;"), { encoding: "utf8" }).trim().split(/\s+/).map(Number);
      expect(output).toEqual([0x45434f4e, 7]);
    } finally { writer.close(); }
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

  it("fails closed when the preserved database is corrupt", async () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c0-corrupt-test-"));
    const database = join(root, "connect.sqlite");
    writeFileSync(database, "not a sqlite database\n");
    try { await expect(validatePreservedDatabase({ database, sqlite3Path: evidenceToolPaths.sqlite3 })).resolves.toBe(false); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});
