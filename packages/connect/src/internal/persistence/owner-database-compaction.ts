import { statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { OwnerDatabase } from "./owner-database.js";

const smallestWorthwhileBytes = 64 * 1024 * 1024;
// ponytail: start waits for the rewrite, about 6 s per GiB of live data; a larger file keeps its free pages until it is compacted while the daemon is stopped.
const largestLiveBytes = 1024 * 1024 * 1024;

/* Runs on its own connection in a worker, so the daemon's thread stays free while SQLite rewrites the file.
   VACUUM is one transaction: a stop before it commits leaves the file as it was. The checkpoint then
   moves the rewritten pages into the file, cuts the file to its new size and empties the log; it is
   tried again while a daemon read holds the log. */
const compaction = `
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const database = new DatabaseSync(workerData.path, { timeout: 5000 });
try {
  // secure_delete as on the daemon's own connection, so no page VACUUM frees keeps old bytes.
  database.exec("PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON; VACUUM;");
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

const compact = async (owner: OwnerDatabase): Promise<void> => {
  const pragma = (name: string): number => Number(Object.values(owner.database.prepare(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
  const pageSize = pragma("page_size");
  const pages = pragma("page_count");
  const freePages = pragma("freelist_count");
  if (freePages * pageSize < smallestWorthwhileBytes || freePages * 4 < pages) return;
  const liveBytes = (pages - freePages) * pageSize;
  if (liveBytes > largestLiveBytes) { report("database_compaction_skipped", { reason: "too_large", liveBytes }); return; }
  // VACUUM writes the live pages twice before the file shrinks: to a temporary copy, then to the log.
  const neededBytes = 2 * liveBytes + smallestWorthwhileBytes;
  const roomBytes = Math.min(availableBytes(dirname(owner.path)), availableBytes(tmpdir()));
  if (roomBytes < neededBytes) { report("database_compaction_skipped", { reason: "disk_space", neededBytes, availableBytes: roomBytes }); return; }
  owner.verifyIdentity();
  const bytesBefore = statSync(owner.path).size;
  const startedAt = Date.now();
  const worker = new Worker(compaction, { eval: true, workerData: { path: owner.path } });
  let checkpoint: unknown;
  worker.on("message", (message) => { checkpoint = message; });
  await new Promise((resolve, reject) => { worker.once("error", reject); worker.once("exit", resolve); });
  report("database_compacted", { bytesBefore, bytesAfter: statSync(owner.path).size, elapsedMs: Date.now() - startedAt, checkpoint });
};

/**
 * Gives free pages back to disk once, during start before anything else uses the database, when they
 * are a large share of the file, as migration 97 leaves them. VACUUM holds the write lock for its whole
 * run, so no daemon write waits on it. The free pages are their own marker: a compaction that did not
 * finish leaves them in place and the next start tries again; one that finished leaves none.
 */
export const compactOwnerDatabase = async (owner: OwnerDatabase): Promise<void> => {
  try { await compact(owner); } catch (error) { report("database_compaction_failed", { message: error instanceof Error ? error.message : String(error) }); }
};
