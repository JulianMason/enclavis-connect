import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { PackageManifestV1, SkillLibrarySourceV1 } from "../contracts/package-types.js";
import { treeLimits } from "../internal/bounded-files.js";
import { findPackageRevision, insertPackageRevision, insertPackageRevisionFiles, listPackageRevisionFiles, nextPackageRevision } from "../internal/persistence/package-store.js";
import { checkSkillText, filesDigest, readSkillSource, SkillSourceRefusal, type FetchedFileV1, type FoundSkillV1, type SkillSourceV1 } from "./skill-fetch.js";

/*
 * The skill library: skills a person installed from a source, and their own. Each skill is one
 * package whose revisions are its versions. A fetched version waits until the person makes it
 * live with the digest of the text they read; the live version keeps serving until then.
 * Skills are read-only guidance: nothing here grants access or touches Toolkit policy.
 */

type Row = Record<string, SQLOutputValue>;
export interface SkillSourceRowV1 { readonly sourceId: string; readonly kind: "github" | "address"; readonly locator: string; readonly path?: string; readonly ref?: string; readonly connectionId?: string; readonly checkedAt?: string }
interface SkillRowV1 { readonly skillId: string; readonly sourceId?: string; readonly name: string; readonly live?: number; readonly waiting?: number; readonly follows: boolean }
export interface LibrarySkillV1 { readonly skillId: string; readonly name: string; readonly description: string; readonly files: readonly { readonly path: string; readonly text: string; readonly sha256: string; readonly size: number }[] }

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const text = (value: SQLOutputValue): string | undefined => value === null || value === undefined ? undefined : String(value);
const number = (value: SQLOutputValue): number | undefined => value === null || value === undefined ? undefined : Number(value);
const inOneStep = <T>(database: DatabaseSync, work: () => T): T => {
  database.exec("BEGIN IMMEDIATE");
  try { const done = work(); database.exec("COMMIT"); return done; } catch (error) { try { database.exec("ROLLBACK"); } catch { /* the failed statement already ended it */ } throw error; }
};

/* The owner's skill library ledger: what they did, in plain words, with the version's digest and never its text. */
type LibraryEventKind = "source_add" | "install" | "make_live" | "decline" | "update" | "edit" | "roll_back" | "delete" | "source_remove";
const eventWords: Record<LibraryEventKind, (name: string) => string> = {
  source_add: (name) => `You added the skill source ${name}.`,
  install: (name) => `You installed ${name}. It waits for you to read it before agents see it.`,
  make_live: (name) => `You made ${name} live. Agents can read this version.`,
  decline: (name) => `You turned down the waiting version of ${name}.`,
  update: (name) => `A new version of ${name} came from its source. It waits for you to read it.`,
  edit: (name) => `You wrote a new version of ${name}. Agents read it now.`,
  roll_back: (name) => `You moved ${name} back to an earlier version. Agents read that one now.`,
  delete: (name) => `You deleted ${name}. Agents no longer see it.`,
  source_remove: (name) => `You removed the skill source ${name}.`,
};
const noteEvent = (database: DatabaseSync, kind: LibraryEventKind, name: string, digest: string | undefined, at: string): void => {
  database.prepare("INSERT INTO skill_library_events (kind, name, digest, at) VALUES (?, ?, ?, ?)").run(kind, name.slice(0, 200), digest ?? null, at);
};
const libraryActivity = (database: DatabaseSync) => (database.prepare("SELECT kind, name, digest, at FROM skill_library_events ORDER BY seq DESC").all() as Row[])
  .map((row) => ({ at: String(row.at), kind: String(row.kind), text: eventWords[row.kind as LibraryEventKind](String(row.name)), ...(text(row.digest) === undefined ? {} : { digest: text(row.digest)! }) }));

/** The package that holds a library skill's versions. */
export const skillPackageId = (skillId: string): string => `skills/${sha256(skillId).slice(0, 40)}`;
/** A library skill's address: skill://<skillId>/SKILL.md, and skill://<skillId>/<path> for a bundled file. */
export const skillAddress = (skillId: string, path = "SKILL.md"): string => `skill://${skillId}/${path}`;

const sourceFrom = (row: Row): SkillSourceRowV1 => ({ sourceId: String(row.source_id), kind: row.kind === "github" ? "github" : "address", locator: String(row.locator), ...(text(row.path) === undefined ? {} : { path: text(row.path)! }), ...(text(row.ref) === undefined ? {} : { ref: text(row.ref)! }), ...(text(row.connection_id) === undefined ? {} : { connectionId: text(row.connection_id)! }), ...(text(row.checked_at) === undefined ? {} : { checkedAt: text(row.checked_at)! }) });
const skillFrom = (row: Row): SkillRowV1 => ({ skillId: String(row.skill_id), ...(text(row.source_id) === undefined ? {} : { sourceId: text(row.source_id)! }), name: String(row.name), ...(number(row.live_revision) === undefined ? {} : { live: number(row.live_revision)! }), ...(number(row.waiting_revision) === undefined ? {} : { waiting: number(row.waiting_revision)! }), follows: Number(row.follows_source) === 1 });
export const listSkillSources = (database: DatabaseSync): readonly SkillSourceRowV1[] => (database.prepare("SELECT * FROM skill_sources ORDER BY source_id").all() as Row[]).map(sourceFrom);
export const findSkillSource = (database: DatabaseSync, sourceId: string): SkillSourceRowV1 | undefined => { const row = database.prepare("SELECT * FROM skill_sources WHERE source_id = ?").get(sourceId) as Row | undefined; return row === undefined ? undefined : sourceFrom(row); };
const listSkills = (database: DatabaseSync, sourceId?: string): readonly SkillRowV1[] => (sourceId === undefined ? database.prepare("SELECT * FROM skill_library ORDER BY skill_id").all() : database.prepare("SELECT * FROM skill_library WHERE source_id = ? ORDER BY skill_id").all(sourceId) as Row[]).map((row) => skillFrom(row as Row));
const findSkill = (database: DatabaseSync, skillId: string): SkillRowV1 => {
  const row = database.prepare("SELECT * FROM skill_library WHERE skill_id = ?").get(skillId) as Row | undefined;
  if (row === undefined) throw new SkillSourceRefusal("There is no such skill.");
  return skillFrom(row);
};

const sourceIdOf = (source: SkillSourceV1): string => source.kind === "github" ? `github/${source.locator.toLowerCase().replace(/\.git$/, "")}` : `web/${new URL(source.locator).host.toLowerCase()}`;
const installedId = (sourceId: string, name: string): string => `installed/${sourceId}/${name}`;
const origin = (skill: SkillRowV1): SkillLibrarySourceV1["origin"] => skill.skillId.startsWith("own/") ? "own" : skill.skillId.startsWith("installed/github/") ? "github" : "address";

const writeVersion = (database: DatabaseSync, skillId: string, checked: { name: string; description: string; license: string }, source: SkillLibrarySourceV1, files: readonly FetchedFileV1[], at: string): { revision: number; digest: string } => {
  const packageId = skillPackageId(skillId);
  const revision = nextPackageRevision(database, packageId);
  const digest = filesDigest(files);
  const stored = files.map((file) => ({ contributionId: "skill", path: file.path, bytes: file.bytes, sha256: sha256(file.bytes), size: file.bytes.byteLength, executable: false }));
  const manifest: PackageManifestV1 = { schema: "PackageManifestV1", packageId, revision, label: checked.name, source, license: checked.license.slice(0, 256), rootSha256: digest, contributions: [{ kind: "skill", contributionId: "skill", name: checked.name, description: checked.description, files: stored.map(({ path, sha256: hash, size }) => ({ path, sha256: hash, size, executable: false })) }] };
  insertPackageRevision(database, { packageId, revision, manifest, rootSha256: digest, sourceLocator: source.locator.slice(0, 2048), license: checked.license.slice(0, 256) }, at);
  insertPackageRevisionFiles(database, packageId, revision, stored, at);
  return { revision, digest };
};

const version = (database: DatabaseSync, skillId: string, revision: number) => {
  const packageId = skillPackageId(skillId);
  const row = findPackageRevision(database, packageId, revision);
  if (row === undefined) throw new SkillSourceRefusal("That version does not exist.");
  const files = listPackageRevisionFiles(database, packageId, revision, "skill");
  const contribution = row.manifest.contributions[0];
  const source = row.manifest.source.kind === "skill_library" ? row.manifest.source : undefined;
  return { revision, digest: row.rootSha256, description: contribution?.kind === "skill" ? contribution.description : "", from: source?.locator ?? "", ...(source?.pin === undefined ? {} : { pin: source.pin }), files };
};
const skillText = (files: readonly { path: string; bytes: Buffer }[]): string => files.find((file) => file.path === "SKILL.md")?.bytes.toString("utf8") ?? "";

/* What changed between two versions: each file, and the lines of SKILL.md that differ between the shared start and end. */
const changes = (before: ReturnType<typeof version>, after: ReturnType<typeof version>) => {
  const old = new Map(before.files.map((file) => [file.path, file.sha256]));
  const files = [...after.files.filter((file) => old.get(file.path) !== file.sha256).map((file) => ({ path: file.path, change: old.has(file.path) ? "changed" : "added" })), ...before.files.filter((file) => !after.files.some((next) => next.path === file.path)).map((file) => ({ path: file.path, change: "removed" }))];
  const a = skillText(before.files).split("\n");
  const b = skillText(after.files).split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return { files, skillText: { fromLine: start + 1, removed: a.slice(start, a.length - end), added: b.slice(start, b.length - end) } };
};

const stateOf = (skill: SkillRowV1): { state: string; stateText: string } =>
  skill.live === undefined ? { state: "waiting", stateText: "Installed but not live. Read it, then make it live. Agents do not see it yet." }
    : skill.waiting !== undefined ? { state: "update_waiting", stateText: "Live. An update is waiting for you to read. Agents still see the current version." }
      : !skill.follows && origin(skill) !== "own" ? { state: "live_local_copy", stateText: "Live. This is your own copy, so it no longer follows its source." }
        : { state: "live", stateText: "Live. Agents can read it." };
const summary = (database: DatabaseSync, skill: SkillRowV1) => {
  const shown = version(database, skill.skillId, skill.live ?? skill.waiting!);
  return { skillId: skill.skillId, address: skillAddress(skill.skillId), name: skill.name, description: shown.description, from: origin(skill), ...(skill.sourceId === undefined ? {} : { sourceId: skill.sourceId }), followsSource: skill.follows, ...stateOf(skill) };
};

/** Every source and skill, for a list. */
export const readSkillLibrary = (database: DatabaseSync) => ({
  schema: "ConnectSkillLibraryV1" as const,
  sources: listSkillSources(database).map((source) => ({ ...source, private: source.connectionId !== undefined })),
  skills: listSkills(database).map((skill) => summary(database, skill)),
  activity: libraryActivity(database),
});

/** One skill: its live text, the waiting version with what changed, and every version. */
export const readSkill = (database: DatabaseSync, skillId: string, revision?: number) => {
  const skill = findSkill(database, skillId);
  const shown = (revision: number) => { const read = version(database, skillId, revision); return { revision, digest: read.digest, from: read.from, ...(read.pin === undefined ? {} : { pin: read.pin }), text: skillText(read.files), files: read.files.map((file) => ({ path: file.path, size: file.size })) }; };
  const versions = (database.prepare("SELECT revision, root_sha256, created_at FROM package_revisions WHERE package_id = ? ORDER BY revision").all(skillPackageId(skillId)) as Row[]).map((row) => ({ revision: Number(row.revision), digest: String(row.root_sha256), at: String(row.created_at) }));
  return {
    schema: "ConnectSkillV1" as const,
    skill: summary(database, skill),
    ...(skill.live === undefined ? {} : { live: shown(skill.live) }),
    ...(skill.waiting === undefined ? {} : { waiting: { ...shown(skill.waiting), ...(skill.live === undefined ? {} : { changes: changes(version(database, skillId, skill.live), version(database, skillId, skill.waiting)) }) } }),
    ...(revision === undefined ? {} : { version: shown(revision) }),
    versions,
  };
};

/** Lists a source's skills, marking those already installed. */
const listed = (database: DatabaseSync, sourceId: string, found: readonly FoundSkillV1[]) => found.map((skill) => ({ ...skill, installed: database.prepare("SELECT 1 FROM skill_library WHERE skill_id = ?").get(installedId(sourceId, skill.name)) !== undefined }));

export const addSkillSource = async (database: DatabaseSync, source: SkillSourceV1 & { readonly connectionId?: string }, token: string | undefined, at: string) => {
  const sourceId = sourceIdOf(source);
  if (findSkillSource(database, sourceId) !== undefined) throw new SkillSourceRefusal("This source is already added. Look for updates on it instead.");
  const read = await readSkillSource(source, new Set(), token);
  inOneStep(database, () => {
    database.prepare("INSERT INTO skill_sources (source_id, kind, locator, path, ref, connection_id, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(sourceId, source.kind, source.locator, source.path ?? null, source.ref ?? null, source.connectionId ?? null, at, at);
    noteEvent(database, "source_add", sourceId, undefined, at);
  });
  return { schema: "ConnectSkillSourceV1" as const, sourceId, pin: read.pin, skills: listed(database, sourceId, read.found) };
};

export const listSkillSource = async (database: DatabaseSync, sourceId: string, token: string | undefined) => {
  const source = findSkillSource(database, sourceId);
  if (source === undefined) throw new SkillSourceRefusal("There is no such source.");
  const read = await readSkillSource(source, new Set(), token);
  return { schema: "ConnectSkillSourceV1" as const, sourceId, pin: read.pin, skills: listed(database, sourceId, read.found) };
};

const pinned = (source: SkillSourceRowV1, pin: string, sourcePath: string): SkillLibrarySourceV1 => ({ kind: "skill_library", origin: source.kind, pin, locator: source.kind === "github" ? `github:${source.locator}@${pin}${sourcePath === "" ? "" : `:${sourcePath}`}` : sourcePath });

/** Installs the picked skills as waiting versions. None is live until the person makes it live. */
export const installSkills = async (database: DatabaseSync, sourceId: string, names: readonly string[], token: string | undefined, at: string) => {
  const source = findSkillSource(database, sourceId);
  if (source === undefined) throw new SkillSourceRefusal("There is no such source.");
  const read = await readSkillSource(source, new Set(names), token);
  const refused = names.filter((name) => !read.fetched.some((skill) => skill.name === name)).map((name) => ({ name, reason: read.found.find((skill) => skill.name === name)?.problem ?? "The source has no skill with that name." }));
  const installed = inOneStep(database, () => read.fetched.flatMap((skill) => {
    const skillId = installedId(sourceId, skill.name);
    if (database.prepare("SELECT 1 FROM skill_library WHERE skill_id = ?").get(skillId) !== undefined) { refused.push({ name: skill.name, reason: "It is already installed. Look for updates instead." }); return []; }
    const written = writeVersion(database, skillId, skill, pinned(source, skill.pin, skill.sourcePath), skill.files, at);
    database.prepare("INSERT INTO skill_library (skill_id, source_id, source_path, name, live_revision, waiting_revision, follows_source, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 1, ?, ?)").run(skillId, sourceId, skill.sourcePath === "" ? "." : skill.sourcePath.slice(0, 2048), skill.name, written.revision, at, at);
    noteEvent(database, "install", skill.name, written.digest, at);
    return [{ skillId, address: skillAddress(skillId), digest: written.digest, pin: skill.pin, files: skill.files.length, size: skill.files.reduce((sum, file) => sum + file.bytes.byteLength, 0), ...(skill.leftOut.length === 0 ? {} : { leftOut: skill.leftOut }) }];
  }));
  return { schema: "ConnectSkillInstallV1" as const, installed, refused };
};

/** Makes the waiting version live, only when `digest` is the version the person read. */
export const makeSkillLive = (database: DatabaseSync, skillId: string, digest: string, at: string) => {
  const skill = findSkill(database, skillId);
  if (skill.waiting === undefined) throw new SkillSourceRefusal("Nothing is waiting for this skill.");
  if (version(database, skillId, skill.waiting).digest !== digest) throw new SkillSourceRefusal("The waiting version is not the one you read. Read it again, then make it live.");
  inOneStep(database, () => {
    database.prepare("UPDATE skill_library SET live_revision = waiting_revision, waiting_revision = NULL, updated_at = ? WHERE skill_id = ?").run(at, skillId);
    noteEvent(database, "make_live", skill.name, digest, at);
  });
  return readSkill(database, skillId);
};

/** Turns down the waiting version. A skill that was never live goes away. */
export const declineSkillUpdate = (database: DatabaseSync, skillId: string, at: string) => {
  const skill = findSkill(database, skillId);
  if (skill.waiting === undefined) throw new SkillSourceRefusal("Nothing is waiting for this skill.");
  const declined = version(database, skillId, skill.waiting).digest;
  if (skill.live === undefined) {
    inOneStep(database, () => { removeVersions(database, skillId); noteEvent(database, "decline", skill.name, declined, at); });
    return { schema: "ConnectSkillDeletedV1" as const, skillId };
  }
  inOneStep(database, () => {
    database.prepare("UPDATE skill_library SET waiting_revision = NULL, updated_at = ? WHERE skill_id = ?").run(at, skillId);
    noteEvent(database, "decline", skill.name, declined, at);
  });
  return readSkill(database, skillId);
};

/** Fetches each followed skill again. A changed one gets a waiting version; nothing installs by itself. */
export const checkSkillUpdates = async (database: DatabaseSync, sourceId: string, token: string | undefined, at: string) => {
  const source = findSkillSource(database, sourceId);
  if (source === undefined) throw new SkillSourceRefusal("There is no such source.");
  const following = listSkills(database, sourceId).filter((skill) => skill.follows);
  const read = await readSkillSource(source, new Set(following.map((skill) => skill.name)), token);
  const results = inOneStep(database, () => following.map((skill) => {
    const fetched = read.fetched.find((next) => next.name === skill.name);
    if (fetched === undefined) return { skillId: skill.skillId, result: "unavailable", resultText: read.found.find((next) => next.name === skill.name)?.problem ?? "The source no longer has this skill. The live version stays." };
    const latest = nextPackageRevision(database, skillPackageId(skill.skillId)) - 1;
    if (version(database, skill.skillId, latest).digest === filesDigest(fetched.files)) return { skillId: skill.skillId, result: skill.waiting === undefined ? "current" : "update_waiting", resultText: skill.waiting === undefined ? "No change." : "An update is waiting for you to read." };
    const written = writeVersion(database, skill.skillId, fetched, pinned(source, fetched.pin, fetched.sourcePath), fetched.files, at);
    database.prepare("UPDATE skill_library SET waiting_revision = ?, updated_at = ? WHERE skill_id = ?").run(written.revision, at, skill.skillId);
    noteEvent(database, "update", skill.name, written.digest, at);
    return { skillId: skill.skillId, result: "update_waiting", resultText: "An update is waiting for you to read. Agents still see the current version." };
  }));
  database.prepare("UPDATE skill_sources SET checked_at = ? WHERE source_id = ?").run(at, sourceId);
  return { schema: "ConnectSkillUpdatesV1" as const, sourceId, pin: read.pin, results };
};

/** Removes a source. Skills never made live go with it; live ones stay as local copies unless `removeLiveSkills`. */
export const removeSkillSource = (database: DatabaseSync, sourceId: string, removeLiveSkills: boolean, at: string) => {
  if (findSkillSource(database, sourceId) === undefined) throw new SkillSourceRefusal("There is no such source.");
  const kept = inOneStep(database, () => {
    database.prepare("DELETE FROM skill_sources WHERE source_id = ?").run(sourceId);
    noteEvent(database, "source_remove", sourceId, undefined, at);
    return listSkills(database, sourceId).flatMap((skill) => {
      if (skill.live === undefined || removeLiveSkills) { noteEvent(database, "delete", skill.name, servedDigest(database, skill), at); removeVersions(database, skill.skillId); return []; }
      database.prepare("UPDATE skill_library SET follows_source = 0, waiting_revision = NULL, updated_at = ? WHERE skill_id = ?").run(at, skill.skillId);
      return [skill.skillId];
    });
  });
  return { schema: "ConnectSkillSourceRemovedV1" as const, sourceId, kept, keptText: kept.length === 0 ? "No skills from it remain." : "These live skills stay as your own copies and no longer follow a source." };
};

const removeVersions = (database: DatabaseSync, skillId: string): void => {
  database.prepare("DELETE FROM skill_library WHERE skill_id = ?").run(skillId);
  database.prepare("DELETE FROM package_revision_files WHERE package_id = ?").run(skillPackageId(skillId));
  database.prepare("DELETE FROM package_revisions WHERE package_id = ?").run(skillPackageId(skillId));
};
const servedDigest = (database: DatabaseSync, skill: SkillRowV1): string => version(database, skill.skillId, skill.live ?? skill.waiting!).digest;
export const deleteSkill = (database: DatabaseSync, skillId: string, at: string) => {
  const skill = findSkill(database, skillId);
  const digest = servedDigest(database, skill);
  inOneStep(database, () => { removeVersions(database, skillId); noteEvent(database, "delete", skill.name, digest, at); });
  return { schema: "ConnectSkillDeletedV1" as const, skillId };
};

const ownText = (skillText: string, name: string) => {
  if (Buffer.byteLength(skillText) > treeLimits.maximumFileBytes) throw new SkillSourceRefusal("SKILL.md is too long.");
  return checkSkillText(skillText, name);
};

/** A person's own skill, live at once: they wrote what agents will read. */
export const createOwnSkill = (database: DatabaseSync, name: string, skillText: string, at: string) => {
  const skillId = `own/${name}`;
  if (database.prepare("SELECT 1 FROM skill_library WHERE skill_id = ?").get(skillId) !== undefined) throw new SkillSourceRefusal("You already have a skill with that name.");
  const checked = ownText(skillText, name);
  inOneStep(database, () => {
    const written = writeVersion(database, skillId, checked, { kind: "skill_library", origin: "own", locator: skillAddress(skillId) }, [{ path: "SKILL.md", bytes: Buffer.from(skillText) }], at);
    database.prepare("INSERT INTO skill_library (skill_id, source_id, source_path, name, live_revision, waiting_revision, follows_source, created_at, updated_at) VALUES (?, NULL, NULL, ?, ?, NULL, 0, ?, ?)").run(skillId, name, written.revision, at, at);
    noteEvent(database, "edit", name, written.digest, at);
  });
  return readSkill(database, skillId);
};

/** A new live version with new SKILL.md text and the other files kept. An installed skill then stops following its source. */
export const editSkill = (database: DatabaseSync, skillId: string, skillText: string, at: string) => {
  const skill = findSkill(database, skillId);
  if (skill.live === undefined) throw new SkillSourceRefusal("Make this skill live or delete it before you edit it.");
  const checked = ownText(skillText, skill.name);
  const kept = version(database, skillId, skill.live).files.filter((file) => file.path !== "SKILL.md").map((file) => ({ path: file.path, bytes: file.bytes }));
  inOneStep(database, () => {
    const written = writeVersion(database, skillId, checked, { kind: "skill_library", origin: origin(skill), locator: skillAddress(skillId) }, [{ path: "SKILL.md", bytes: Buffer.from(skillText) }, ...kept], at);
    database.prepare("UPDATE skill_library SET live_revision = ?, waiting_revision = NULL, follows_source = 0, updated_at = ? WHERE skill_id = ?").run(written.revision, at, skillId);
    noteEvent(database, "edit", skill.name, written.digest, at);
  });
  return { ...readSkill(database, skillId), ...(origin(skill) === "own" || !skill.follows ? {} : { notice: "This is now your own copy. It no longer follows its source, so updates from the source will not reach it." }) };
};

/** Serves an earlier version again, only when `digest` is the version the person read. */
export const rollBackSkill = (database: DatabaseSync, skillId: string, revision: number, digest: string, at: string) => {
  const skill = findSkill(database, skillId);
  if (version(database, skillId, revision).digest !== digest) throw new SkillSourceRefusal("That version is not the one you read. Read it again, then roll back.");
  inOneStep(database, () => {
    database.prepare("UPDATE skill_library SET live_revision = ?, updated_at = ? WHERE skill_id = ?").run(revision, at, skillId);
    noteEvent(database, "roll_back", skill.name, digest, at);
  });
  return readSkill(database, skillId);
};

/** The live skills every attached agent can read. */
export const liveLibrarySkills = (database: DatabaseSync): readonly LibrarySkillV1[] => listSkills(database).flatMap((skill) => {
  if (skill.live === undefined) return [];
  const live = version(database, skill.skillId, skill.live);
  return [{ skillId: skill.skillId, name: skill.name, description: live.description, files: live.files.map((file) => ({ path: file.path, text: file.bytes.toString("utf8"), sha256: file.sha256, size: file.size })) }];
});
