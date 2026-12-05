import type { DatabaseSync } from "node:sqlite";
import type { SkillChangeV1, SkillReadQueryV1 } from "../../contracts/package-types.js";
import { declaredHosts } from "../../catalogue/code-mode-egress.js";
import { SkillSourceRefusal } from "../../packages/skill-fetch.js";
import { addSkillSource, checkSkillUpdates, createOwnSkill, declineSkillUpdate, deleteSkill, editSkill, findSkillSource, installSkills, listSkillSource, makeSkillLive, readSkill, readSkillLibrary, removeSkillSource, rollBackSkill } from "../../packages/skill-library.js";
import { type WireValue, isWireArray, isWireObject, isWireText } from "../agents/wire-value.js";
import { needsConnectionSecret, readConnectionSecret } from "../credentials/connection-secret.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import type { CommandResponse } from "./connection-commands.js";

const text = (value: WireValue | undefined, most: number): value is string => isWireText(value) && value.length > 0 && value.length <= most;
const libraryId = (value: WireValue | undefined, roots: RegExp): value is string => text(value, 512) && roots.test(value) && !value.includes("..") && !value.includes("//") && /^[a-z0-9._:/-]+$/.test(value);
const skillId = (value: WireValue | undefined): value is string => libraryId(value, /^(own|installed)\//);
const sourceId = (value: WireValue | undefined): value is string => libraryId(value, /^(github|web)\//);
const name = (value: WireValue | undefined): value is string => text(value, 64) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const revision = (value: WireValue | undefined): value is number => Number.isSafeInteger(value) && Number(value) >= 1;
const digest = (value: WireValue | undefined): value is string => isWireText(value) && /^[0-9a-f]{64}$/.test(value);
const only = (item: { [key: string]: WireValue | undefined }, keys: readonly string[]): boolean => Object.keys(item).every((key) => keys.includes(key));
const maximumSkillText = 1_048_576;

export const parseSkillRead = (value: WireValue | undefined): SkillReadQueryV1 | undefined => {
  if (!isWireObject(value) || !only(value, ["skillId", "revision", "sourceId"])) return undefined;
  if (value.sourceId !== undefined) return sourceId(value.sourceId) && value.skillId === undefined && value.revision === undefined ? { sourceId: value.sourceId } : undefined;
  if (value.skillId === undefined) return value.revision === undefined ? {} : undefined;
  return skillId(value.skillId) && (value.revision === undefined || revision(value.revision)) ? { skillId: value.skillId, ...(value.revision === undefined ? {} : { revision: value.revision }) } : undefined;
};

export const parseSkillChange = (value: WireValue | undefined): SkillChangeV1 | undefined => {
  if (!isWireObject(value)) return undefined;
  const item = value;
  if (item.op === "add_source" && only(item, ["op", "kind", "locator", "path", "ref", "connectionId"]) && (item.kind === "github" || item.kind === "address") && text(item.locator, 2048)
    && (item.path === undefined || text(item.path, 1024)) && (item.ref === undefined || text(item.ref, 256)) && (item.connectionId === undefined || item.kind === "github" && text(item.connectionId, 128)))
    return { op: "add_source", kind: item.kind, locator: item.locator, ...(item.path === undefined ? {} : { path: item.path }), ...(item.ref === undefined ? {} : { ref: item.ref }), ...(item.connectionId === undefined ? {} : { connectionId: item.connectionId }) };
  if (item.op === "install" && only(item, ["op", "sourceId", "names"]) && sourceId(item.sourceId) && isWireArray(item.names) && item.names.length >= 1 && item.names.length <= 256 && item.names.every(name)) return { op: "install", sourceId: item.sourceId, names: item.names as string[] };
  if (item.op === "check" && only(item, ["op", "sourceId"]) && sourceId(item.sourceId)) return { op: "check", sourceId: item.sourceId };
  if (item.op === "remove_source" && only(item, ["op", "sourceId", "removeLiveSkills"]) && sourceId(item.sourceId) && typeof item.removeLiveSkills === "boolean") return { op: "remove_source", sourceId: item.sourceId, removeLiveSkills: item.removeLiveSkills };
  if (item.op === "make_live" && only(item, ["op", "skillId", "digest"]) && skillId(item.skillId) && digest(item.digest)) return { op: "make_live", skillId: item.skillId, digest: item.digest };
  if ((item.op === "decline" || item.op === "delete") && only(item, ["op", "skillId"]) && skillId(item.skillId)) return item.op === "decline" ? { op: "decline", skillId: item.skillId } : { op: "delete", skillId: item.skillId };
  if (item.op === "create" && only(item, ["op", "name", "text"]) && name(item.name) && text(item.text, maximumSkillText)) return { op: "create", name: item.name, text: item.text };
  if (item.op === "edit" && only(item, ["op", "skillId", "text"]) && skillId(item.skillId) && text(item.text, maximumSkillText)) return { op: "edit", skillId: item.skillId, text: item.text };
  if (item.op === "rollback" && only(item, ["op", "skillId", "revision", "digest"]) && skillId(item.skillId) && revision(item.revision) && digest(item.digest)) return { op: "rollback", skillId: item.skillId, revision: item.revision, digest: item.digest };
  return undefined;
};

/* A private repository is read with a GitHub connection the person already made; the key is read for the call and never kept. */
export const gitHubKey = async (database: DatabaseSync, credentials: CredentialStore | undefined, connectionId: string | undefined): Promise<string | undefined> => {
  if (connectionId === undefined) return undefined;
  const connection = listToolConnections(database).find((row) => row.connectionId === connectionId && row.enabled && row.lifecycleState === "connected");
  if (connection === undefined || !needsConnectionSecret(connection) || !declaredHosts(database, connection).some((host) => /(^|\.)github(copilot)?\.com$/.test(host))) throw new SkillSourceRefusal("That connection is not a GitHub connection with a key. Connect GitHub first, then try again.");
  const key = credentials === undefined ? undefined : await readConnectionSecret(credentials, connection);
  if (key === undefined) throw new SkillSourceRefusal("The GitHub connection has no key. Sign in to it again, then try again.");
  return key;
};

const answer = (body: object): CommandResponse => ({ status: 200, body: JSON.stringify(body) });

/** The skill library: read it, add and check sources, install, make live, and edit own skills. */
export const handleSkills = async (path: string, raw: string, database: DatabaseSync | undefined, credentials: CredentialStore | undefined): Promise<CommandResponse | undefined> => {
  if (path !== "/skills/read" && path !== "/skills/change") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "skills_unavailable" }) };
  const at = new Date().toISOString();
  const keyFor = (id: string): Promise<string | undefined> => gitHubKey(database, credentials, findSkillSource(database, id)?.connectionId);
  try {
    if (path === "/skills/read") {
      const query = JSON.parse(raw) as SkillReadQueryV1;
      if (query.sourceId !== undefined) return answer(await listSkillSource(database, query.sourceId, await keyFor(query.sourceId)));
      return answer(query.skillId === undefined ? readSkillLibrary(database) : readSkill(database, query.skillId, query.revision));
    }
    const change = JSON.parse(raw) as SkillChangeV1;
    const done = change.op === "add_source" ? await addSkillSource(database, change, change.kind === "github" ? await gitHubKey(database, credentials, change.connectionId) : undefined, at)
      : change.op === "install" ? await installSkills(database, change.sourceId, change.names, await keyFor(change.sourceId), at)
        : change.op === "check" ? await checkSkillUpdates(database, change.sourceId, await keyFor(change.sourceId), at)
          : change.op === "remove_source" ? removeSkillSource(database, change.sourceId, change.removeLiveSkills, at)
            : change.op === "make_live" ? makeSkillLive(database, change.skillId, change.digest, at)
              : change.op === "decline" ? declineSkillUpdate(database, change.skillId, at)
                : change.op === "delete" ? deleteSkill(database, change.skillId, at)
                  : change.op === "create" ? createOwnSkill(database, change.name, change.text, at)
                    : change.op === "edit" ? editSkill(database, change.skillId, change.text, at)
                      : rollBackSkill(database, change.skillId, change.revision, change.digest, at);
    projectionChanged(database);
    return answer(done);
  } catch (error) {
    if (error instanceof SkillSourceRefusal) return { status: 409, body: JSON.stringify({ error: "skill_refused", message: error.message }) };
    throw error;
  }
};
