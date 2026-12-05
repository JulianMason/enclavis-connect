import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolOriginV1, BuiltToolProposalRequestV1, BuiltToolV1 } from "../contracts/built-tool-types.js";
import { isText, readGithubFolder, SkillSourceRefusal } from "../packages/skill-fetch.js";
import { isBuiltToolsConnection, listBuiltTools } from "../internal/persistence/built-tool-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { ENTRY } from "./built-tool-folder.js";

/*
 * A built tool from a folder somewhere else. The folder is the one `connect create` takes:
 * tool.json holds the name, description, inputSchema, class, hosts and connections, and
 * every other file is the tool, main.js first. A connection is named by its label on this
 * Mac or its id. Each version waits for the person's own Make live, as any proposal does.
 */
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const MANIFEST = "tool.json";

/** The proposal one folder makes, for the harness the person chose; tool.json stays in the folder so a change to it shows as one. */
export const folderProposal = (database: DatabaseSync, attachmentId: string, folder: Readonly<Record<string, string>>, message: string, origin: BuiltToolOriginV1, name?: string): BuiltToolProposalRequestV1 | string => {
  let meta: unknown;
  try { meta = JSON.parse(folder[MANIFEST] ?? ""); } catch { return `The folder needs a ${MANIFEST} with name, description, inputSchema, class, hosts and connections.`; }
  if (!isObject(meta)) return `${MANIFEST} must be one JSON object.`;
  const { [ENTRY]: source, ...files } = folder;
  if (source === undefined) return "The folder needs a main.js.";
  const connected = listToolConnections(database).filter((row) => row.lifecycleState === "connected" && !isBuiltToolsConnection(row));
  const connections = [];
  for (const use of Array.isArray(meta.connections) ? meta.connections : []) {
    const named = isObject(use) && typeof use.connection === "string" ? use.connection : "";
    const found = connected.find((row) => row.connectionId === named || row.label.toLowerCase() === named.toLowerCase());
    if (found === undefined) return `No connection here is named ${named || "as tool.json says"}. Add it, or rename yours to match, then try again.`;
    connections.push({ ...(use as Record<string, unknown>), connection: found.connectionId });
  }
  return { attachmentId, byPerson: true, name: name ?? meta.name, description: meta.description, inputSchema: meta.inputSchema, class: meta.class, hosts: meta.hosts, connections, source, files, message, origin };
};

const short = (commit: string): string => commit.slice(0, 7);
const textFolder = (files: readonly { readonly path: string; readonly bytes: Buffer }[]): Record<string, string> => {
  const binary = files.find((file) => !isText(file.bytes));
  if (binary !== undefined) throw new SkillSourceRefusal(`${binary.path} is not text. A built tool holds text files only.`);
  return Object.fromEntries(files.map((file) => [file.path, file.bytes.toString("utf8")]));
};

/** A tool from one folder of a GitHub repository, pinned to the commit the branch or tag names now. */
export const githubProposal = async (database: DatabaseSync, attachmentId: string, asked: { readonly locator: string; readonly path?: string; readonly ref?: string; readonly connectionId?: string }, token: string | undefined): Promise<BuiltToolProposalRequestV1 | string> => {
  const read = await readGithubFolder(asked, token);
  const origin: BuiltToolOriginV1 = { kind: "github", locator: asked.locator, ...(asked.path === undefined ? {} : { path: asked.path }), ...(asked.ref === undefined ? {} : { ref: asked.ref }), commit: read.pin, ...(asked.connectionId === undefined ? {} : { connectionId: asked.connectionId }) };
  return folderProposal(database, attachmentId, textFolder(read.files), `From GitHub ${asked.locator} at ${short(read.pin)}`, origin);
};

/** The newest version of a tool that came from GitHub, whose origin an update check reads again. */
export const githubOrigin = (database: DatabaseSync, name: string): (BuiltToolV1 & { readonly origin: BuiltToolOriginV1 }) | undefined =>
  listBuiltTools(database).find((tool): tool is BuiltToolV1 & { readonly origin: BuiltToolOriginV1 } => tool.name === name && tool.origin?.kind === "github");

/**
 * Reads the tool's GitHub folder again. A new commit becomes a new version that waits,
 * whatever Review says, and the answer names the version it is compared with.
 */
export const githubUpdate = async (database: DatabaseSync, attachmentId: string, name: string, token: string | undefined): Promise<BuiltToolProposalRequestV1 | { readonly current: string } | string> => {
  const before = githubOrigin(database, name);
  if (before === undefined) return "This tool did not come from GitHub.";
  const read = await readGithubFolder(before.origin, token);
  if (read.pin === before.origin.commit) return { current: `No change. ${before.origin.locator} is still at ${short(read.pin)}.` };
  return folderProposal(database, attachmentId, textFolder(read.files), `Update from GitHub ${before.origin.locator}: ${short(before.origin.commit ?? "")} to ${short(read.pin)}`, { ...before.origin, commit: read.pin }, name);
};
