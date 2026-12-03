import { statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { OwnerDatabase } from "./owner-database.js";

const smallestWorthwhileBytes = 64 * 1024 * 1024;
const startDelayMs = 15_000;
// ponytail: a daemon write waits out the whole rewrite, about 5 s per GiB of live data; past this it fails as before.
const daemonWriteWaitMs = 120_000;

/* Runs on its own connection in a worker, so the daemon keeps reading while SQLite rewrites the file.
   VACUUM is one transaction: a stop before it commits leaves the file as it was. The checkpoint then
   moves the rewritten pages into the file, cuts the file to its new size and empties the log; it is
   tried again while a daemon read holds the log. */
const compaction = `
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const database = new DatabaseSync(workerData.path, { timeout: 5000 });
try {
  database.exec("PRAGMA trusted_schema = OFF; VACUUM;");
  let checkpoint;
  for (let attempt = 0; attempt < 10; attempt++) {
    checkpoint = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint.busy === 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  parentPort.postMessage(checkpoint);
} finally { database.close(); }
`;

const availableBytes = (directory: string): number => {
  const volume = statfsSync(directory);
  return volume.bavail * volume.bsize;
};

const report = (event: string, details: Record<string, unknown>): void => { console.error(JSON.stringify({ event, ...details })); };

const compact = (owner: OwnerDatabase): void => {
  if (!owner.database.isOpen) return;
  const pragma = (name: string): number => Number(Object.values(owner.database.prepare(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
  const pageSize = pragma("page_size");
  const pages = pragma("page_count");
  const freePages = pragma("freelist_count");
  if (freePages * pageSize < smallestWorthwhileBytes || freePages * 4 < pages) return;
  // VACUUM writes the live pages twice before the file shrinks: to a temporary copy, then to the log.
  const neededBytes = 2 * (pages - freePages) * pageSize + smallestWorthwhileBytes;
  const roomBytes = Math.min(availableBytes(dirname(owner.path)), availableBytes(tmpdir()));
  if (roomBytes < neededBytes) { report("database_compaction_skipped", { reason: "disk_space", neededBytes, availableBytes: roomBytes }); return; }
  owner.verifyIdentity();
  const bytesBefore = statSync(owner.path).size;
  const startedAt = Date.now();
  const daemonSettings = `PRAGMA busy_timeout = ${pragma("busy_timeout")}; PRAGMA wal_autocheckpoint = ${pragma("wal_autocheckpoint")};`;
  // A daemon write during the rewrite waits for it instead of failing on the lock, and leaves the
  // checkpoint of the rewritten pages to the worker rather than doing it on the daemon's thread.
  owner.database.exec(`PRAGMA busy_timeout = ${daemonWriteWaitMs}; PRAGMA wal_autocheckpoint = 0;`);
  let worker: Worker;
  try { worker = new Worker(compaction, { eval: true, workerData: { path: owner.path } }); } catch (error) {
    owner.database.exec(daemonSettings);
    throw error;
  }
  let checkpoint: unknown;
  worker.unref();
  worker.on("message", (message) => { checkpoint = message; });
  worker.on("error", (error) => { report("database_compaction_failed", { message: error.message }); });
  worker.on("exit", () => {
    try { owner.database.exec(daemonSettings); } catch { /* the daemon closed its database meanwhile */ }
    if (checkpoint !== undefined) report("database_compacted", { bytesBefore, bytesAfter: statSync(owner.path).size, elapsedMs: Date.now() - startedAt, checkpoint });
  });
};

/**
 * Gives free pages back to disk once, shortly after start, when they are a large share of the file,
 * as migration 97 leaves them. The free pages are their own marker: a compaction that did not finish
 * leaves them in place and the next start tries again; one that finished leaves none.
 */
export const compactOwnerDatabaseAfterStart = (owner: OwnerDatabase): void => {
  setTimeout(() => {
    try { compact(owner); } catch (error) { report("database_compaction_failed", { message: error instanceof Error ? error.message : String(error) }); }
  }, startDelayMs).unref();
};
