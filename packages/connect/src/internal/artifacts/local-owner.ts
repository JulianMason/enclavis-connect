import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { InvocationArtifactOutputV1 } from "../../contracts/types.js";

/** The only owner of artifact metadata and content-addressed bytes. */
export interface ArtifactStore {
  put(bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1;
  putJson(canonicalJson: string, at: string): InvocationArtifactOutputV1;
  read(artifactId: string): { readonly bytes: Buffer; readonly mediaType: string; readonly sha256: string } | undefined;
  update(artifactId: string, bytes: Buffer, mediaType: string, label: string, at: string): InvocationArtifactOutputV1 | undefined;
  remove(artifactId: string, at: string): boolean;
  reconcile(): void;
}

interface Row { readonly artifact_id: string; readonly lineage_id: string; readonly version: number; readonly lifecycle_state: "available" | "tombstoned"; readonly label: string; readonly sha256: string | null; readonly media_type: string | null; readonly size: number | null }
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const validText = (value: string, maximum: number): boolean => value.length > 0 && value.length <= maximum;

export const createArtifactStore = (database: DatabaseSync, root: string): ArtifactStore => {
  const contentRoot = join(root, "sha256");
  const ensure = (): void => { mkdirSync(contentRoot, { recursive: true, mode: 0o700 }); };
  const pathFor = (sha256: string): string => join(contentRoot, sha256);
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
    try { descriptor = openSync(temporary, "wx", 0o600); writeSync(descriptor, bytes); fsyncSync(descriptor); closeSync(descriptor); descriptor = undefined; renameSync(temporary, target); }
    catch (error) { if (descriptor !== undefined) closeSync(descriptor); try { unlinkSync(temporary); } catch {} if (existsSync(target)) { content(sha256); return; } throw error; }
  };
  const byId = (artifactId: string): Row | undefined => database.prepare("SELECT artifact_id, lineage_id, version, lifecycle_state, label, sha256, media_type, size FROM artifacts WHERE artifact_id = ?").get(artifactId) as Row | undefined;
  const put = (bytes: Buffer, mediaType: string, label: string, at: string, lineageId: string = randomUUID(), version = 1, priorArtifactId?: string): InvocationArtifactOutputV1 => {
    if (!validText(mediaType, 128) || !validText(label, 256) || bytes.byteLength > 1024 * 1024 * 1024) throw new Error("artifact metadata is invalid or the artifact is too large");
    const sha256 = digest(bytes); write(bytes, sha256);
    const artifactId = randomUUID();
    database.prepare("INSERT INTO artifacts (artifact_id, lineage_id, version, prior_artifact_id, lifecycle_state, label, sha256, media_type, size, created_at) VALUES (?, ?, ?, ?, 'available', ?, ?, ?, ?, ?)").run(artifactId, lineageId, version, priorArtifactId ?? null, label, sha256, mediaType, bytes.byteLength, at);
    return { kind: "artifact", artifactId, sha256, mediaType, size: bytes.byteLength };
  };
  return {
    put: (bytes, mediaType, label, at) => put(bytes, mediaType, label, at),
    putJson: (canonicalJson, at) => put(Buffer.from(canonicalJson, "utf8"), "application/json", "Tool result", at),
    read: (artifactId) => {
      const row = byId(artifactId);
      if (!row || row.lifecycle_state !== "available" || row.sha256 === null || row.media_type === null || row.size === null) return undefined;
      const bytes = content(row.sha256);
      if (bytes.byteLength !== row.size) throw new Error(`artifact corruption: size mismatch for ${artifactId}`);
      return { bytes, mediaType: row.media_type, sha256: row.sha256 };
    },
    update: (artifactId, bytes, mediaType, label, at) => {
      const current = byId(artifactId);
      return current?.lifecycle_state === "available" ? put(bytes, mediaType, label, at, current.lineage_id, current.version + 1, current.artifact_id) : undefined;
    },
    remove: (artifactId, at) => {
      const current = byId(artifactId);
      if (!current || current.lifecycle_state !== "available") return false;
      // The caller's artifact ID is the capability it was handed. Appending a
      // separate tombstone while leaving that row available makes a deleted URL
      // continue to serve bytes. Revoke the exact version first; content GC is
      // deferred to reconciliation so a crash cannot break another live row.
      return Number(database.prepare("UPDATE artifacts SET lifecycle_state = 'tombstoned', sha256 = NULL, media_type = NULL, size = NULL, created_at = ? WHERE artifact_id = ? AND lifecycle_state = 'available'").run(at, artifactId).changes) === 1;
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
