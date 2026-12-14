import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { InvocationArtifactOutputV1 } from "../../contracts/types.js";
import { toolResult } from "../persistence/tool-result.js";

/** The only owner of artifact metadata and content-addressed bytes. */
export interface ArtifactStore {
  put(bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1;
  /** Open bytes that become an artifact only when `seal` keeps them. */
  stage(): StagedArtifact;
  putJson(canonicalJson: string, at: string): InvocationArtifactOutputV1;
  read(artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  /** Resolve the current version of a lineage. Historical versions remain available through read(). */
  readCurrent(artifactId: string): { readonly artifactId: string; readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  /** Serve an immutable URL unless its lineage has since been tombstoned. */
  readDelivery(artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  update(artifactId: string, bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1 | undefined;
  remove(artifactId: string, at: string): boolean;
  reconcile(): void;
  /** Adds one part of a file too large for one call to an upload `holder` started, or starts one. Text is a refusal. */
  stagePart(holder: string, uploadId: string | undefined, bytes: Buffer): { readonly uploadId: string; readonly parts: number; readonly size: number } | string;
  /** Keeps an upload's parts, and a last part if given, as one artifact when they hash to `sha256`. Text is a refusal. */
  finishParts(holder: string, uploadId: string, sha256: string, mediaType: string, label: string, at: string, last?: Buffer): InvocationArtifactOutputV1 | string;
}

export interface StagedArtifact {
  write(bytes: Buffer): void;
  /** Stores the staged bytes in the same transaction as `settle`; they stay only when `settle` returns true. */
  seal(mediaType: string, label: string, at: string, settle: (artifact: InvocationArtifactOutputV1) => boolean): boolean;
  /** Removes the staged bytes unless `seal` kept them. */
  discard(): void;
}

interface Row { readonly artifact_id: string; readonly lineage_id: string; readonly version: number; readonly lifecycle_state: "available" | "tombstoned"; readonly label: string; readonly sha256: string | null; readonly media_type: string | null; readonly size: number | null }
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const validText = (value: string, maximum: number): boolean => value.length > 0 && value.length <= maximum;
const maximumArtifactBytes = 1024 * 1024 * 1024;
const heldMs = 10 * 60_000;
const noUpload = "Connect holds no upload of yours with that uploadId. It lets go of parts 10 minutes after the last one; start again without uploadId.";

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
  const staging = new Set<string>();
  const stage = (): StagedArtifact => {
    ensure();
    const temporary = join(contentRoot, `.staged-${randomUUID()}.tmp`);
    let handle: number | undefined = openSync(temporary, "wx", 0o600);
    staging.add(temporary);
    const hash = createHash("sha256");
    let size = 0;
    const release = (): void => {
      if (handle !== undefined) try { closeSync(handle); } catch {}
      handle = undefined;
      if (staging.delete(temporary)) try { unlinkSync(temporary); } catch {}
    };
    return {
      write: (bytes) => {
        if (handle === undefined || size + bytes.byteLength > maximumArtifactBytes) throw new Error("staged artifact is closed or too large");
        writeFully(handle, bytes); hash.update(bytes); size += bytes.byteLength;
      },
      seal: (mediaType, label, at, settle) => {
        if (handle === undefined || !validText(mediaType, 128) || !validText(label, 256)) throw new Error("staged artifact is closed or its metadata is invalid");
        try {
          fsyncSync(handle); closeSync(handle); handle = undefined;
          const sha256 = hash.digest("hex");
          const artifact: InvocationArtifactOutputV1 = { kind: "artifact", artifactId: randomUUID(), sha256, mediaType, size };
          database.exec("BEGIN IMMEDIATE");
          try {
            database.prepare("INSERT INTO artifacts (artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, label, sha256, media_type, size, created_at) VALUES (?, ?, 1, NULL, 'available', ?, ?, ?, ?, ?)").run(artifact.artifactId, randomUUID(), label, sha256, mediaType, size, at);
            if (!settle(artifact)) { database.exec("ROLLBACK"); return false; }
            // The bytes are in place before the row commits. A crash between leaves only unreferenced bytes, which reconcile removes.
            renameSync(temporary, pathFor(sha256));
            staging.delete(temporary);
            database.exec("COMMIT");
          } catch (error) { try { database.exec("ROLLBACK"); } catch {} throw error; }
          return true;
        } finally { release(); }
      },
      discard: release,
    };
  };
  const byId = (artifactId: string): Row | undefined => database.prepare("SELECT artifact_id, lineage_id, version, lifecycle_state, label, sha256, media_type, size FROM artifacts WHERE artifact_id = ?").get(artifactId) as Row | undefined;
  // The internal model reader uses byId. Generic delivery, previews and edits
  // must not expose any version of a model answer through its lineage.
  const publicArtifact = (artifactId: string): Row | undefined => {
    const row = byId(artifactId);
    if (!row || database.prepare(`SELECT 1 FROM artifacts a JOIN invocations i ON i.result_artifact_id = a.artifact_id
      WHERE a.lineage_id = ? AND NOT (${toolResult}) LIMIT 1`).get(row.lineage_id)) return;
    return row;
  };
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
  /*
   * Parts of a file too large for one call, written to a staged file for the
   * harness that sends them. All a harness holds at once stays within one
   * artifact's bound; an upload with no part for 10 minutes is let go, and a
   * restart lets go of every one, since reconcile removes staged bytes.
   */
  const uploads = new Map<string, { readonly holder: string; readonly staged: StagedArtifact; size: number; parts: number; timer?: NodeJS.Timeout }>();
  const letGo = (uploadId: string): void => {
    const upload = uploads.get(uploadId);
    if (upload === undefined) return;
    clearTimeout(upload.timer); uploads.delete(uploadId); upload.staged.discard();
  };
  const fits = (holder: string, more: number): boolean => [...uploads.values()].reduce((sum, upload) => upload.holder === holder ? sum + upload.size : sum, more) <= maximumArtifactBytes;
  const tooLarge = "A harness may hold at most 1 GiB of parts at once, the most one artifact may be. Connect let go of this upload's parts.";
  const stagePart = (holder: string, uploadId: string | undefined, bytes: Buffer): { readonly uploadId: string; readonly parts: number; readonly size: number } | string => {
    const held = uploadId === undefined ? undefined : uploads.get(uploadId);
    if (uploadId !== undefined && held?.holder !== holder) return noUpload;
    if (!fits(holder, bytes.byteLength)) { if (uploadId !== undefined) letGo(uploadId); return tooLarge; }
    const id = uploadId ?? randomUUID();
    const upload = held ?? { holder, staged: stage(), size: 0, parts: 0 };
    uploads.set(id, upload);
    try { upload.staged.write(bytes); } catch (error) { letGo(id); throw error; }
    upload.size += bytes.byteLength; upload.parts += 1;
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => letGo(id), heldMs).unref();
    return { uploadId: id, parts: upload.parts, size: upload.size };
  };
  const finishParts = (holder: string, uploadId: string, sha256: string, mediaType: string, label: string, at: string, last?: Buffer): InvocationArtifactOutputV1 | string => {
    const upload = uploads.get(uploadId);
    if (upload?.holder !== holder) return noUpload;
    if (last !== undefined && !fits(holder, last.byteLength)) { letGo(uploadId); return tooLarge; }
    clearTimeout(upload.timer); uploads.delete(uploadId);
    let made: InvocationArtifactOutputV1 | undefined;
    try {
      if (last !== undefined) upload.staged.write(last);
      if (upload.staged.seal(mediaType, label, at, (artifact) => { made = artifact; return artifact.sha256 === sha256; })) return made!;
      return `The parts make a file whose sha256 is ${made!.sha256}, not ${sha256}, so Connect did not keep it and let go of the parts. Send them again.`;
    } finally { upload.staged.discard(); }
  };
  return {
    put: (bytes, mediaType, label, at) => put(bytes, mediaType, label, at),
    stage,
    stagePart,
    finishParts,
    putJson: (canonicalJson, at) => put(Buffer.from(canonicalJson, "utf8"), "application/json", "Tool result", at),
    read: (artifactId) => {
      const row = byId(artifactId);
      return row === undefined ? undefined : bytesFor(row, artifactId);
    },
    readCurrent: (artifactId) => {
      const requested = publicArtifact(artifactId);
      if (requested === undefined) return undefined;
      const row = latest(requested.lineage_id);
      if (row === undefined) return undefined;
      const stored = bytesFor(row, row.artifact_id);
      return stored === undefined ? undefined : { artifactId: row.artifact_id, ...stored };
    },
    readDelivery: (artifactId) => {
      const requested = publicArtifact(artifactId);
      if (requested === undefined || latest(requested.lineage_id)?.lifecycle_state === "tombstoned") return undefined;
      return bytesFor(requested, artifactId);
    },
    update: (artifactId, bytes, mediaType, label, at) => {
      const requested = publicArtifact(artifactId);
      const current = requested === undefined ? undefined : latest(requested.lineage_id);
      return current?.artifact_id === artifactId && current.lifecycle_state === "available" ? put(bytes, mediaType, label, at, current.lineage_id, current.version + 1, current.artifact_id) : undefined;
    },
    remove: (artifactId, at) => {
      const requested = publicArtifact(artifactId);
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
      // Bytes are not hashed here: every read already checks them, and hashing the whole store held each start for seconds.
      for (const name of readdirSync(contentRoot)) {
        const path = join(contentRoot, name);
        if (/^[0-9a-f]{64}$/.test(name) && !referenced.has(name) || /^\..+\.tmp$/.test(name) && !staging.has(path)) unlinkSync(path);
      }
    },
  };
};
