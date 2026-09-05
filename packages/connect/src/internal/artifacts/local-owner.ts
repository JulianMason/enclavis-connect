import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { InvocationArtifactOutputV1 } from "../../contracts/types.js";

/** The only owner of artifact metadata and content-addressed bytes. */
export interface ArtifactStore {
  put(bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1;
  /** Admit one caller-owned regular file without retaining its whole contents in RAM. */
  putFile(path: string, mediaType: string, label: string, at: string): InvocationArtifactOutputV1;
  putJson(canonicalJson: string, at: string): InvocationArtifactOutputV1;
  read(artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  /** Resolve the current version of a lineage. Historical versions remain available through read(). */
  readCurrent(artifactId: string): { readonly artifactId: string; readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  /** Serve an immutable URL unless its lineage has since been tombstoned. */
  readDelivery(artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  update(artifactId: string, bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1 | undefined;
  remove(artifactId: string, at: string): boolean;
  reconcile(): void;
}

interface Row { readonly artifact_id: string; readonly lineage_id: string; readonly version: number; readonly lifecycle_state: "available" | "tombstoned"; readonly label: string; readonly sha256: string | null; readonly media_type: string | null; readonly size: number | null }
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const validText = (value: string, maximum: number): boolean => value.length > 0 && value.length <= maximum;
const maximumArtifactBytes = 1024 * 1024 * 1024;

export const createArtifactStore = (database: DatabaseSync, root: string): ArtifactStore => {
  const contentRoot = join(root, "sha256");
  const ensure = (): void => { mkdirSync(contentRoot, { recursive: true, mode: 0o700 }); };
  const pathFor = (sha256: string): string => join(contentRoot, sha256);
  const writeFully = (handle: number, bytes: Buffer): void => {
    for (let offset = 0; offset < bytes.byteLength;) {
      const written = writeSync(handle, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) throw new Error("artifact write made no progress");
      offset += written;
    }
  };
  const content = (sha256: string): Buffer => {
    const bytes = readFileSync(pathFor(sha256));
    if (digest(bytes) !== sha256) throw new Error(`artifact corruption: digest mismatch for ${sha256}`);
    return bytes;
  };
  const write = (bytes: Buffer, sha256: string): void => {
    ensure();
    const target = pathFor(sha256);
    if (existsSync(target)) { content(sha256); return; }
    const temporary = join(contentRoot, `.${sha256}.${randomUUID()}.tmp`);
    let descriptor: number | undefined;
    try { descriptor = openSync(temporary, "wx", 0o600); writeFully(descriptor, bytes); fsyncSync(descriptor); closeSync(descriptor); descriptor = undefined; renameSync(temporary, target); }
    catch (error) { if (descriptor !== undefined) closeSync(descriptor); try { unlinkSync(temporary); } catch {} if (existsSync(target)) { content(sha256); return; } throw error; }
  };
  const putFile = (sourcePath: string, mediaType: string, label: string, at: string, lineageId: string = randomUUID(), version = 1, priorArtifactId?: string): InvocationArtifactOutputV1 => {
    if (!validText(mediaType, 128) || !validText(label, 256)) throw new Error("artifact metadata is invalid");
    const source = openSync(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let temporary: string | undefined;
    try {
      const details = fstatSync(source);
      if (!details.isFile() || details.size > maximumArtifactBytes) throw new Error("artifact source is invalid or too large");
      ensure();
      temporary = join(contentRoot, `.staged-${randomUUID()}.tmp`);
      const targetHandle = openSync(temporary, "wx", 0o600);
      const hash = createHash("sha256");
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let size = 0;
      try {
        for (;;) {
          const count = readSync(source, chunk, 0, chunk.byteLength, null);
          if (count === 0) break;
          const bytes = chunk.subarray(0, count);
          if (size + count > maximumArtifactBytes) throw new Error("artifact source grew beyond the maximum size");
          hash.update(bytes);
          writeFully(targetHandle, bytes);
          size += count;
        }
        fsyncSync(targetHandle);
      } finally { closeSync(targetHandle); }
      const sha256 = hash.digest("hex");
      const target = pathFor(sha256);
      if (existsSync(target)) {
        verifyFile(target, sha256, size);
        unlinkSync(temporary);
        temporary = undefined;
      } else {
        renameSync(temporary, target);
        temporary = undefined;
      }
      database.exec("BEGIN IMMEDIATE");
      try {
        const artifactId = randomUUID();
        database.prepare("INSERT INTO artifacts (artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, label, sha256, media_type, size, created_at) VALUES (?, ?, ?, ?, 'available', ?, ?, ?, ?, ?)").run(artifactId, lineageId, version, priorArtifactId ?? null, label, sha256, mediaType, size, at);
        database.exec("COMMIT");
        return { kind: "artifact", artifactId, sha256, mediaType, size };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } finally {
      closeSync(source);
      if (temporary !== undefined) try { unlinkSync(temporary); } catch {}
    }
  };
  const verifyFile = (path: string, expected: string, expectedSize?: number): void => {
    const handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      const hash = createHash("sha256");
      let size = 0;
      for (;;) {
        const count = readSync(handle, chunk, 0, chunk.byteLength, null);
        if (count === 0) break;
        hash.update(chunk.subarray(0, count));
        size += count;
      }
      if (hash.digest("hex") !== expected || expectedSize !== undefined && size !== expectedSize) throw new Error(`artifact corruption: digest mismatch for ${expected}`);
    } finally { closeSync(handle); }
  };
  const byId = (artifactId: string): Row | undefined => database.prepare("SELECT artifact_id, lineage_id, version, lifecycle_state, label, sha256, media_type, size FROM artifacts WHERE artifact_id = ?").get(artifactId) as Row | undefined;
  // SAFETY: SQLite returns the declared artifact columns; schema migration
  // checks validate this table before the owner is constructed.
  const latest = (lineageId: string): Row | undefined => database.prepare("SELECT artifact_id, lineage_id, version, lifecycle_state, label, sha256, media_type, size FROM artifacts WHERE lineage_id = ? ORDER BY version DESC LIMIT 1").get(lineageId) as Row | undefined;
  const bytesFor = (row: Row, artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined => {
    if (row.lifecycle_state !== "available" || row.sha256 === null || row.media_type === null || row.size === null) return undefined;
    const bytes = content(row.sha256);
    if (bytes.byteLength !== row.size) throw new Error(`artifact corruption: size mismatch for ${artifactId}`);
    return { bytes, mediaType: row.media_type, sha256: row.sha256 };
  };
  const put = (bytes: Buffer, mediaType: string, label: string, at: string, lineageId: string = randomUUID(), version = 1, priorArtifactId?: string): InvocationArtifactOutputV1 => {
    if (!validText(mediaType, 128) || !validText(label, 256) || bytes.byteLength > maximumArtifactBytes) throw new Error("artifact metadata is invalid or the artifact is too large");
    const sha256 = digest(bytes); write(bytes, sha256);
    const artifactId = randomUUID();
    database.prepare("INSERT INTO artifacts (artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, label, sha256, media_type, size, created_at) VALUES (?, ?, ?, ?, 'available', ?, ?, ?, ?, ?)").run(artifactId, lineageId, version, priorArtifactId ?? null, label, sha256, mediaType, bytes.byteLength, at);
    return { kind: "artifact", artifactId, sha256, mediaType, size: bytes.byteLength };
  };
  return {
    put: (bytes, mediaType, label, at) => put(bytes, mediaType, label, at),
    putFile: (path, mediaType, label, at) => putFile(path, mediaType, label, at),
    putJson: (canonicalJson, at) => put(Buffer.from(canonicalJson, "utf8"), "application/json", "Tool result", at),
    read: (artifactId) => {
      const row = byId(artifactId);
      return row === undefined ? undefined : bytesFor(row, artifactId);
    },
    readCurrent: (artifactId) => {
      const requested = byId(artifactId);
      if (requested === undefined) return undefined;
      const row = latest(requested.lineage_id);
      if (row === undefined) return undefined;
      const stored = bytesFor(row, row.artifact_id);
      return stored === undefined ? undefined : { artifactId: row.artifact_id, ...stored };
    },
    readDelivery: (artifactId) => {
      const requested = byId(artifactId);
      if (requested === undefined || latest(requested.lineage_id)?.lifecycle_state === "tombstoned") return undefined;
      return bytesFor(requested, artifactId);
    },
    update: (artifactId, bytes, mediaType, label, at) => {
      const requested = byId(artifactId);
      const current = requested === undefined ? undefined : latest(requested.lineage_id);
      return current?.artifact_id === artifactId && current.lifecycle_state === "available" ? put(bytes, mediaType, label, at, current.lineage_id, current.version + 1, current.artifact_id) : undefined;
    },
    remove: (artifactId, at) => {
      const requested = byId(artifactId);
      const current = requested === undefined ? undefined : latest(requested.lineage_id);
      if (!current || current.artifact_id !== artifactId || current.lifecycle_state !== "available") return false;
      // Deletion is a new immutable lineage version. The prior content row is
      // deliberately retained for invocation replay and explicit history; all
      // current readers resolve the new content-free version first.
      const tombstoneId = randomUUID();
      try {
        database.prepare("INSERT INTO artifacts (artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, label, sha256, media_type, size, created_at) VALUES (?, ?, ?, ?, 'tombstoned', ?, NULL, NULL, NULL, ?)").run(tombstoneId, current.lineage_id, current.version + 1, current.artifact_id, current.label, at);
        return true;
      } catch (error) {
        // A concurrent delete may have won the lineage version race. It is
        // already the truthful terminal state, so report the operation as
        // idempotently complete; unrelated constraint errors still surface.
        const after = latest(current.lineage_id);
        if (after?.lifecycle_state === "tombstoned") return true;
        throw error;
      }
    },
    reconcile: () => {
      ensure();
      const live = database.prepare("SELECT sha256 FROM artifacts WHERE lifecycle_state = 'available'").all() as Array<{ sha256: string }>;
      const referenced = new Set(live.map((row) => row.sha256));
      for (const sha256 of referenced) content(sha256);
      for (const name of readdirSync(contentRoot)) if (/^[0-9a-f]{64}$/.test(name) && !referenced.has(name)) unlinkSync(join(contentRoot, name));
    },
  };
};
