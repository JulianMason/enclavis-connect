import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface OwnerLock {
  readonly path: string;
  release(): void;
}

interface LockRecord {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
}

const ownerLockPath = (dataDir: string): string => `${dataDir}/connectd.owner.lock`;

const processIsAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readRecord = (path: string): LockRecord | undefined => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LockRecord>;
    if (typeof value.pid !== "number" || typeof value.token !== "string" || typeof value.startedAt !== "string") return undefined;
    return value as LockRecord;
  } catch {
    return undefined;
  }
};

export const acquireOwnerLock = (dataDir: string): OwnerLock => {
  mkdirSync(dirname(dataDir), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = ownerLockPath(dataDir);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const record: LockRecord = { pid: process.pid, token, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        path,
        release: () => {
          if (released) return;
          released = true;
          const current = readRecord(path);
          if (current?.token === token) unlinkSync(path);
        },
      };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const current = readRecord(path);
      if (current && processIsAlive(current.pid)) throw new Error(`connectd is already owned by process ${current.pid}`);
      if (attempt === 1) throw new Error(`connectd owner lock is stale but could not be recovered at ${path}`);
      const quarantine = `${path}.stale-${process.pid}-${Date.now()}`;
      try {
        renameSync(path, quarantine);
        try { unlinkSync(quarantine); } catch (unlinkError) {
          if (!(unlinkError instanceof Error) || !("code" in unlinkError) || (unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
        }
      } catch (renameError) {
        if (!(renameError instanceof Error) || !("code" in renameError) || (renameError as NodeJS.ErrnoException).code !== "ENOENT") throw renameError;
      }
    }
  }
  throw new Error(`could not acquire connectd owner lock at ${path}`);
};
