import { existsSync, mkdirSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";
import { assertOwnedDataDirectory } from "../lifecycle/data-directory.js";
import { databasePath, dataDirectory } from "../persistence/owner-database.js";

/**
 * What a reset moves aside: the database and the folders it points into.
 * The installed runtime, the port, the logs, updates and the locks stay, so
 * Connect starts again as it was installed. Keychain items stay too, because
 * only the backup names them; moving the backup back makes them work again.
 */
const productData = (data: string): readonly string[] => {
  const database = databasePath();
  return [database, `${database}-wal`, `${database}-shm`, `${database}-journal`, ...["agents", "artifacts", "room-wake", "tool-data"].map((name) => join(data, name))].filter((path) => existsSync(path));
};

/** Moves this Mac's Connect data into a dated backup folder. Connect must be stopped first. */
export const runResetCommand = (args: readonly string[]): number => {
  if (args.some((arg) => arg !== "--apply")) { console.error("Usage: enclavis-connect reset [--apply]"); return 2; }
  const data = dataDirectory();
  if (!existsSync(databasePath())) { console.error("Connect has no saved data here. Nothing to reset."); return 1; }
  assertOwnedDataDirectory();
  const moving = productData(data);
  if (!args.includes("--apply")) {
    process.stdout.write(`A reset moves your connections, harnesses, history, sign in and files into a backup folder in ${data}/backups.\n${moving.map((path) => `  ${basename(path)}`).join("\n")}\nNothing was moved. Stop Connect, then run enclavis-connect reset --apply.\n`);
    return 0;
  }
  let lock: OwnerLock;
  try { lock = acquireOwnerLock(data); }
  catch { console.error("Connect is running. Stop it with enclavis-connect stop, then run this again."); return 1; }
  try {
    const backup = join(data, "backups", new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, ""));
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    for (const path of moving) renameSync(path, join(backup, basename(path)));
    process.stdout.write(`Moved your Connect data to ${backup}\nStart Connect to begin again. To go back, stop Connect and move these files back.\n`);
    return 0;
  } finally { lock.release(); }
};
