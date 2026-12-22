/*
 * sources.pass and asks.settled, from the Enclavis team cloud only, a paired device of kind cloud
 * (docs/contracts/cloud-source-v1.md). sources.pass hands this Mac the cloud's own tools as an MCP source, one per
 * workspace, with a short lived pass as its bearer; the newest pass replaces the one held. asks.settled wakes the
 * calls that waited for a person's yes. The pass is kept where every source key is kept and is never echoed. The
 * source's tools follow the same governance as any MCP source.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readConnectionSecret } from "../credentials/connection-secret.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { nextAuthorityRevision } from "../persistence/authority-revision.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { clearToolConnectionCredential, insertStagedToolConnection, listToolConnections, replaceCatalogueTools, settleStagedToolConnection } from "../persistence/tool-connection-store.js";
import { forgetAsks, settleAsk, SOURCE_ACCOUNT_PREFIX } from "../upstream/cloud-source-call.js";
import { createHttpToolSourceProbe } from "../upstream/mcp-client.js";
import { answer, endSource, invalid, only, plan, text, type Input } from "./cloud-connections.js";
import type { CommandResponse } from "./connection-commands.js";

const PATH = "/cloud/v1/source/mcp";
const KEYS = ["url", "workspaceId", "workspaceName", "pass", "expiresAt"];
const actions = new Set(["sources.pass", "asks.settled"]);

const sourceRows = (database: DatabaseSync) => listToolConnections(database).filter((row) => row.accountLabel?.startsWith(SOURCE_ACCOUNT_PREFIX) === true && row.lifecycleState !== "disconnected");
const originOf = (value: string | undefined): string | undefined => { try { return value === undefined ? undefined : new URL(value).origin; } catch { return undefined; } };

/** Why url may not be the cloud's source: https on the origin the first pass named, or a scratch cloud's own loopback origin. */
const urlFault = (database: DatabaseSync, value: unknown): string | undefined => {
  let url: URL;
  try { url = new URL(text(value, 2048) ? value : ""); } catch { return "url must be a URL up to 2048 characters"; }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== PATH) return `url must have the path ${PATH} and no user, query or fragment`;
  const scratch = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.origin === originOf(connectEnvironment.scratchCloudOrigin());
  if (url.protocol !== "https:" && !scratch) return "url must be https";
  // ponytail: Connect records no cloud origin at pairing, so the first pass pins it until the link ends.
  const pinned = sourceRows(database).map((row) => originOf(row.source)).find((origin) => origin !== undefined);
  return pinned === undefined || pinned === url.origin ? undefined : "url must be on the origin of the linked cloud";
};

const pass = async (database: DatabaseSync, credentials: CredentialStore, input: Input): Promise<CommandResponse> => {
  const { workspaceId, workspaceName, expiresAt } = input;
  const fault = (only(input, KEYS) && KEYS.every((key) => input[key] !== undefined) ? undefined : `send ${KEYS.join(", ")} only`)
    ?? urlFault(database, input.url)
    ?? (typeof workspaceId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(workspaceId) ? undefined : "workspaceId must be 1 to 100 letters, digits, _ or -")
    ?? (text(workspaceName, 200) && !/[\x00-\x1f\x7f]/.test(workspaceName) ? undefined : "workspaceName must be text up to 200 characters")
    ?? (typeof input.pass === "string" && /^[A-Za-z0-9_-]{32,256}$/.test(input.pass) ? undefined : "pass must be 32 to 256 base64url characters")
    ?? (typeof expiresAt !== "string" || expiresAt.length > 64 || Number.isNaN(Date.parse(expiresAt)) ? "expiresAt must be an ISO 8601 time" : Date.parse(expiresAt) <= Date.now() ? "the pass has expired" : undefined);
  if (fault !== undefined) return invalid(`${fault[0]!.toUpperCase()}${fault.slice(1)}.`);
  const url = input.url as string, secret = input.pass as string, label = `${workspaceName as string}, from Enclavis`, account = `${SOURCE_ACCOUNT_PREFIX}${workspaceId as string}`;
  const held = sourceRows(database).find((row) => row.accountLabel === account);
  if (held !== undefined) {
    // An older pass still works at the cloud until its own expiry; Connect sends only the newest.
    await credentials.put(credentialLocator(held.connectionId, "api_key", held.generation), secret);
    if (held.label !== label) {
      database.prepare("UPDATE tool_connections SET label = ?, updated_at = ? WHERE connection_id = ?").run(label, new Date().toISOString(), held.connectionId);
      projectionChanged(database);
    }
    return answer(200, {});
  }
  const found = await createHttpToolSourceProbe().discoverTools(url, secret);
  if (found === undefined || found.tools.length === 0) return answer(502, { error: "source_unreachable", message: "Connect could not read any tools at url with this pass." });
  const id = randomUUID(), at = new Date().toISOString(), locator = credentialLocator(id, "api_key", 1);
  await credentials.put(locator, secret);
  database.exec("BEGIN IMMEDIATE");
  try {
    insertStagedToolConnection(database, { connectionId: id, protocol: "mcp", source: url, label, enabled: true, generation: 1, revision: nextAuthorityRevision(database), lifecycleState: "staging", credentialKind: "api_key", credentialLocator: locator.account, accountLabel: account, ...plan() }, at);
    replaceCatalogueTools(database, id, found.tools.map((tool) => ({ connectionId: id, connectionGeneration: 1, operationKey: tool.operationKey, label: tool.label, description: tool.description, inputSchema: tool.inputSchema, deliveryRecipe: tool.deliveryRecipe })), at);
    settleStagedToolConnection(database, id, at);
    database.exec("COMMIT");
  } catch (error) { database.exec("ROLLBACK"); await credentials.remove(locator); throw error; }
  projectionChanged(database);
  return answer(200, {});
};

const settled = (database: DatabaseSync, credentials: CredentialStore, input: Input): CommandResponse => {
  if (!only(input, ["askId", "decision"]) || !text(input.askId, 200) || !["approve", "deny"].includes(String(input.decision))) return invalid("Send askId and decision, approve or deny, only.");
  settleAsk(input.askId, input.decision as "approve" | "deny", async (connectionId) => {
    const row = sourceRows(database).find((each) => each.connectionId === connectionId);
    return row === undefined ? undefined : await readConnectionSecret(credentials, row);
  });
  return answer(200, {});
};

// One pass at a time, so two passes for a new workspace cannot both add its source.
let passing: Promise<unknown> = Promise.resolve();

/** A cloud source action from a paired device, or undefined for any other action. Only the team cloud may send one. */
export const cloudSource = async (database: DatabaseSync, credentials: CredentialStore | undefined, raw: string, kind: string | undefined): Promise<CommandResponse | undefined> => {
  let sent: { actionId?: unknown; operation?: unknown; input?: unknown } = {};
  try { sent = JSON.parse(raw) as typeof sent; } catch { return undefined; }
  if (typeof sent.actionId !== "string" || !actions.has(sent.actionId)) return undefined;
  if (kind !== "cloud") return answer(403, { error: "connect_local_only" });
  if (credentials === undefined) return answer(503, { error: "credentials_unavailable", message: "Connect cannot reach its credential store, so it cannot keep the pass." });
  const input = typeof sent.input === "object" && sent.input !== null && !Array.isArray(sent.input) ? sent.input as Input : undefined;
  if (input === undefined || sent.operation !== "commit") return invalid(`Send ${sent.actionId} as a commit with an input object.`);
  if (sent.actionId === "asks.settled") return settled(database, credentials, input);
  const run = passing.then(() => pass(database, credentials, input));
  passing = run.catch(() => undefined);
  return await run;
};

/** The link ended: every cloud source goes, with its pass, and no call waits for the cloud's yes. */
export const forgetCloudSources = async (database: DatabaseSync, credentials: CredentialStore): Promise<boolean> => {
  forgetAsks();
  const rows = sourceRows(database);
  for (const row of rows) {
    await credentials.remove(credentialLocator(row.connectionId, "api_key", row.generation));
    endSource(database, row.connectionId);
    clearToolConnectionCredential(database, row.connectionId, new Date().toISOString());
  }
  return rows.length > 0;
};
