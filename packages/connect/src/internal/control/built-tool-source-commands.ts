import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolProposalRequestV1, BuiltToolSourceChangedV1, BuiltToolSourceChangeV1 } from "../../contracts/built-tool-types.js";
import type { Catalogue } from "../../catalogue/index.js";
import { githubOrigin, githubProposal, githubUpdate } from "../../catalogue/built-tool-sources.js";
import { folderOf } from "../../catalogue/built-tool-folder.js";
import { SkillSourceRefusal } from "../../packages/skill-fetch.js";
import { type WireValue, isWireObject, isWireText } from "../agents/wire-value.js";
import { findLiveAttachment } from "../persistence/attachment-store.js";
import { findBuiltTool, listBuiltTools } from "../persistence/built-tool-store.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { CommandResponse } from "./connection-commands.js";
import { gitHubKey } from "./skill-commands.js";

const text = (value: WireValue | undefined, most: number): value is string => isWireText(value) && value.trim().length > 0 && value.length <= most;
const toolName = (value: WireValue | undefined): value is string => isWireText(value) && /^[a-z][a-z0-9_]{0,62}$/.test(value);
const only = (item: { readonly [key: string]: WireValue | undefined }, keys: readonly string[]): boolean => Object.keys(item).every((key) => keys.includes(key));

/** The one input parser for built_tools.source. */
export const parseToolSource = (value: WireValue | undefined): BuiltToolSourceChangeV1 | undefined => {
  if (!isWireObject(value)) return undefined;
  const item = value;
  if (item.op === "github_add" && only(item, ["op", "agentId", "locator", "path", "ref", "connectionId"]) && text(item.agentId, 64) && text(item.locator, 200)
    && (item.path === undefined || text(item.path, 1024)) && (item.ref === undefined || text(item.ref, 256)) && (item.connectionId === undefined || text(item.connectionId, 128)))
    return { op: "github_add", agentId: item.agentId, locator: item.locator, ...(item.path === undefined ? {} : { path: item.path }), ...(item.ref === undefined ? {} : { ref: item.ref }), ...(item.connectionId === undefined ? {} : { connectionId: item.connectionId }) };
  if (item.op === "github_check" && only(item, ["op", "name"]) && toolName(item.name)) return { op: "github_check", name: item.name };
  return undefined;
};

const refused = (message: string): CommandResponse => ({ status: 409, body: JSON.stringify({ error: "built_tool_changed", message }) });
const attachedAs = (database: DatabaseSync, agentId: string): string | undefined => { const row = findLiveAttachment(database, agentId); return row?.lifecycleState === "attached" ? row.attachmentId : undefined; };

/**
 * A tool brought in from GitHub, or a check of its folder for a new commit. Each saves a
 * version that waits for the person's own Make live; Review off does not make it live.
 */
export const handleToolSource = async (raw: string, database: DatabaseSync, credentials: CredentialStore | undefined, catalogue: Pick<Catalogue, "propose"> | undefined): Promise<CommandResponse> => {
  const change = JSON.parse(raw) as BuiltToolSourceChangeV1;
  if (catalogue?.propose === undefined) return { status: 503, body: JSON.stringify({ error: "built_tools_unavailable" }) };
  try {
    const before = change.op === "github_check" ? githubOrigin(database, change.name) : undefined;
    const agentId = change.op === "github_add" ? change.agentId : before?.proposerAgent;
    const attachmentId = agentId === undefined ? undefined : attachedAs(database, agentId);
    if (change.op === "github_check" && before === undefined) return refused("This tool did not come from GitHub.");
    if (attachmentId === undefined) return refused("Choose a harness that is attached. The tool is saved for it.");
    const token = await gitHubKey(database, credentials, change.op === "github_add" ? change.connectionId : before?.origin.connectionId);
    const request: BuiltToolProposalRequestV1 | { readonly current: string } | string = change.op === "github_add" ? await githubProposal(database, attachmentId, change, token) : await githubUpdate(database, attachmentId, change.name, token);
    if (typeof request === "string") return refused(request);
    if ("current" in request) return { status: 200, body: JSON.stringify({ schema: "BuiltToolSourceChangedV1", op: change.op, name: before!.name, message: request.current } satisfies BuiltToolSourceChangedV1) };
    if (change.op === "github_add" && listBuiltTools(database).some((tool) => tool.name === request.name)) return refused("A built tool here has that name. Rename it, or check that tool for an update instead.");
    const saved = await catalogue.propose(request);
    if (saved.status === "refused") return refused(saved.message);
    projectionChanged(database);
    const versions = listBuiltTools(database).filter((tool) => tool.name === saved.name && tool.version !== saved.version);
    const against = versions.find((tool) => tool.status === "live") ?? versions[0];
    const now = findBuiltTool(database, saved.name, saved.version)!;
    const theirs = against === undefined ? {} : folderOf(against);
    const mine = folderOf(now);
    const changed = against === undefined ? undefined : [...new Set([...Object.keys(mine), ...Object.keys(theirs)])].filter((path) => mine[path] !== theirs[path]).sort();
    const answer: BuiltToolSourceChangedV1 = { schema: "BuiltToolSourceChangedV1", op: change.op, name: saved.name, version: saved.version, ...(against === undefined ? {} : { against: against.version }), ...(changed === undefined ? {} : { changed }), message: `${now.message ?? "Saved"}. Version ${saved.version} waits for you to read it and make it live.` };
    return { status: 200, body: JSON.stringify(answer) };
  } catch (error) {
    if (error instanceof SkillSourceRefusal) return refused(error.message);
    throw error;
  }
};
