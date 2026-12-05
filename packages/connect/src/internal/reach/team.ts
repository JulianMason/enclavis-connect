/*
 * A team on one Connect. Each member is a paired device with a role; the person at this computer is
 * the owner. Every team action, from the owner here or from a member over their own sealed link,
 * runs through act(), which checks the actor's role first. The roles, in plain words:
 *   owner: everything, and the only one who changes roles, approval rules and who may approve.
 *   admin: adds members and shared tools, models, skills and Toolkits; removes members who are not admins.
 *   member: adds their own connections and client keys, and answers approvals a rule names them for.
 * Everyone reads the member list and the approval rules. A member reads only shared connections,
 * their own connections, their own keys and their own history.
 */
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { Connections } from "../../connections/index.js";
import { defaultToolkitId, type ResumeRequestV1 } from "../../contracts/types.js";
import { createApprovalResume, createOwnerConfirmation } from "../../contracts/validation.js";
import { SkillSourceRefusal } from "../../packages/skill-fetch.js";
import { createOwnSkill } from "../../packages/skill-library.js";
import { currentToolkit } from "../../toolkits/local-owner.js";
import type { GrantRegister } from "../agents/grants.js";
import { isWireObject, isWireText, type WireObject, type WireValue } from "../agents/wire-value.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import { addClientKey, listPairedDevices, revokeClientKey } from "../persistence/paired-device-store.js";
import { projectById } from "../persistence/project-store.js";
import { connectionMember, memberOfAgent, teamRole, type TeamRole } from "../persistence/team-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import type { MacLink } from "./mac-link.js";

export class TeamRefused extends Error {}
const refuse = (text: string): never => { throw new TeamRefused(text); };
const notAllowed = "Your role in the team does not allow this.";
const incomplete = "That team action is not complete.";

const text = (value: WireValue | undefined, maximum = 256): string => isWireText(value) && value.trim().length >= 1 && value.length <= maximum ? value.trim() : refuse(incomplete);
const optional = (value: WireValue | undefined, maximum = 256): string | undefined => value === undefined ? undefined : text(value, maximum);
const roleIn = (value: WireValue | undefined): TeamRole => value === "owner" || value === "admin" || value === "member" ? value : refuse("A role is owner, admin or member.");
const rank: Record<TeamRole, number> = { member: 0, admin: 1, owner: 2 };

/** A member's own connection must reach the internet, not this computer or the network it sits on. */
const privateHost = (host: string): boolean => {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (name === "localhost" || /\.(localhost|local|internal|lan|home)$/.test(name)) return true;
  if (isIP(name) === 4) { const [a, b] = name.split(".").map(Number) as [number, number]; return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127); }
  if (isIP(name) === 6) return name === "::1" || name === "::" || /^f[cd]/.test(name) || /^fe[89ab]/.test(name) || name.startsWith("::ffff:");
  return false;
};

export interface TeamOptions {
  readonly database: DatabaseSync;
  readonly link: MacLink;
  readonly connections: Connections;
  readonly grants: GrantRegister;
  readonly resume: (request: ResumeRequestV1) => Promise<unknown>;
}

export interface Team {
  /** The owner at this computer acts with no device; a member acts as their device. */
  act(deviceId: string | undefined, action: string, input: WireObject): Promise<unknown>;
  /** A member's team action as it arrived over their link. */
  answer(deviceId: string, body: Buffer): Promise<{ readonly status: number; readonly body: string }>;
}

export const TEAM_READS = ["members", "connections", "keys", "rules", "approvals", "history"] as const;
export const TEAM_CHANGES = ["invite", "remove", "role", "connect", "add_model", "add_skill", "disconnect", "open_toolkit", "add_key", "revoke_key", "rule", "approve"] as const;

interface Pending { readonly invocationId: string; readonly continuationId: string; readonly digest: string; readonly prompt: string; readonly connectionId: string | undefined; readonly tool: string | undefined; readonly requester: string | undefined }

export const createTeam = ({ database, link, connections, grants, resume }: TeamOptions): Team => {
  const confirm = (context: string) => (ready: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: ready.planId, planDigest: ready.planDigest, decision: "approve", confirmationContext: context, confirmedAt: new Date().toISOString() });
  const names = (): Map<string, string> => new Map(listPairedDevices(database).map((device) => [device.deviceId, device.name]));
  const keysOf = (deviceId: string): string[] => (database.prepare("SELECT key_id FROM team_client_keys WHERE device_id = ?").all(deviceId) as { key_id: string }[]).map((row) => `key-${row.key_id}`);

  const pending = (): Pending[] => (database.prepare("SELECT i.invocation_id, i.continuation_id, i.continuation_digest, i.continuation_prompt, i.resource_address, a.agent_id FROM invocations i LEFT JOIN attachments a ON a.attachment_id = i.attachment_id WHERE i.lifecycle_state = 'approval_pending' AND i.continuation_kind = 'approval' AND i.parent_invocation_id IS NULL ORDER BY i.created_at").all() as Record<string, string | null>[]).map((row) => {
    let address: { connectionId?: unknown; operationKey?: unknown } = {};
    try { address = JSON.parse(String(row.resource_address)) as typeof address; } catch { /* no address */ }
    return { invocationId: String(row.invocation_id), continuationId: String(row.continuation_id), digest: String(row.continuation_digest), prompt: String(row.continuation_prompt ?? ""), connectionId: typeof address.connectionId === "string" ? address.connectionId : undefined, tool: typeof address.operationKey === "string" ? address.operationKey : undefined, requester: row.agent_id === null ? undefined : memberOfAgent(database, String(row.agent_id)) };
  });
  const ruleFor = (connectionId: string | undefined): { readonly approvers: readonly string[]; readonly allowSelf: boolean } | undefined => {
    const row = database.prepare("SELECT approvers_json, allow_self FROM team_approval_rules WHERE connection_id IN (?, '*') ORDER BY connection_id = '*'").get(connectionId ?? "*") as { approvers_json: string; allow_self: number } | undefined;
    return row === undefined ? undefined : { approvers: JSON.parse(row.approvers_json) as string[], allowSelf: row.allow_self === 1 };
  };
  /** Why this member may not answer this approval, or undefined when they may. */
  const answerRefusal = (deviceId: string, role: TeamRole, call: Pending): string | undefined => {
    const rule = ruleFor(call.connectionId);
    if (rule === undefined || !(rule.approvers.includes(deviceId) || rule.approvers.includes(`role:${role}`))) return "No approval rule names you for this call. The owner answers it in Connect.";
    if (call.requester === deviceId && !rule.allowSelf) return "You asked for this call, so someone else on the team answers it.";
    return undefined;
  };

  const act = async (deviceId: string | undefined, action: string, input: WireObject): Promise<unknown> => {
    const role: TeamRole = deviceId === undefined ? "owner" : teamRole(database, deviceId) ?? refuse("This device is no longer in the team.");
    const need = (lowest: TeamRole): void => { if (rank[role] < rank[lowest]) refuse(notAllowed); };
    const context = deviceId === undefined ? "team owner" : `team member ${deviceId}`;

    if (action === "members") {
      const members = new Map((database.prepare("SELECT device_id, role, may_approve FROM team_members").all() as { device_id: string; role: TeamRole; may_approve: number }[]).map((row) => [row.device_id, row]));
      return { schema: "TeamMembersV1", you: deviceId ?? "owner", members: listPairedDevices(database).filter((device) => device.removedAt === undefined).map((device) => ({ deviceId: device.deviceId, name: device.name, role: members.get(device.deviceId)?.role ?? "member", mayApprove: members.get(device.deviceId)?.may_approve === 1, joinedAt: device.pairedAt })) };
    }
    if (action === "invite") {
      const asked = roleIn(input.role);
      if (asked === "member") need("admin"); else need("owner");
      return { schema: "TeamInviteV1", role: asked, ...await link.pair(optional(input.name, 80), asked) };
    }
    if (action === "remove") {
      const target = text(input.deviceId, 64);
      const targetRole = teamRole(database, target) ?? refuse("That device is not in the team.");
      if (role !== "owner" && (role !== "admin" || targetRole !== "member")) refuse(notAllowed);
      link.remove(target);
      return { schema: "TeamChangedV1", done: "The member was removed. Their passes and keys stopped at once." };
    }
    if (action === "role") {
      need("owner");
      const target = text(input.deviceId, 64);
      const asked = roleIn(input.role);
      if (teamRole(database, target) === undefined) refuse("That device is not in the team.");
      database.prepare("INSERT INTO team_members (device_id, role, joined_at) VALUES (?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET role = excluded.role").run(target, asked, new Date().toISOString());
      return { schema: "TeamChangedV1", done: `The member is now ${asked === "admin" ? "an admin" : `a ${asked}`}.` };
    }

    if (action === "connections") {
      const people = names();
      const tools = listToolConnections(database).filter((row) => row.lifecycleState !== "disconnected").flatMap((row) => {
        const member = connectionMember(database, row.connectionId);
        if (member !== undefined && member !== deviceId && role !== "owner") return [];
        return [{ connectionId: row.connectionId, label: row.label, state: row.lifecycleState, kind: "tools", whose: member === undefined ? "shared" : member === deviceId ? "yours" : people.get(member) ?? "a member" }];
      });
      const models = listModelConnections(database).filter((row) => row.lifecycleState !== "disconnected").map((row) => ({ connectionId: row.connectionId, label: row.label, state: row.lifecycleState, kind: "models", whose: "shared" }));
      return { schema: "TeamConnectionsV1", connections: [...tools, ...models] };
    }
    if (action === "connect") {
      const shared = deviceId === undefined || input.shared === true;
      if (shared) need("admin");
      const protocol = input.protocol === undefined ? "mcp" : input.protocol === "mcp" || input.protocol === "openapi" || input.protocol === "graphql" ? input.protocol : refuse("A team connection is an MCP, OpenAPI or GraphQL source.");
      const source = text(input.source, 2048);
      let address: URL;
      try { address = new URL(source); } catch { return refuse("The source must be a web address."); }
      // ponytail: literal addresses only; a name that resolves inside the network passes. Pin the resolved address if members are not trusted with this computer's network.
      if (rank[role] < rank.admin && (address.protocol !== "https:" || privateHost(address.hostname))) refuse("A member's own connection must be an https address on the internet, not this computer or its network.");
      const key = optional(input.key, 8192);
      const before = new Set(listToolConnections(database).map((row) => row.connectionId));
      const ready = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol, source, ...(input.label === undefined ? {} : { label: text(input.label, 120) }), credential: key === undefined ? { kind: "none" } : { kind: "api_key", value: key } }, undefined);
      const applied = ready.status === "ready" ? await connections.apply(ready.planId, confirm(context)(ready)) : undefined;
      if (applied?.status !== "applied") refuse("Connect could not add that connection. Check the address and the key.");
      const made = listToolConnections(database).find((row) => !before.has(row.connectionId));
      if (!shared && made !== undefined) database.prepare("INSERT INTO team_connection_owners (connection_id, device_id) VALUES (?, ?)").run(made.connectionId, deviceId!);
      return { schema: "TeamChangedV1", done: shared ? "The connection was added for the whole team." : "The connection was added. Only you can use it.", connectionId: made?.connectionId };
    }
    if (action === "add_model") {
      need("admin");
      const key = optional(input.key, 8192);
      const ready = await connections.prepare({ kind: "add_model", authorityId: "local", provider: text(input.provider, 64), endpoint: text(input.endpoint, 2048), ...(input.label === undefined ? {} : { label: text(input.label, 120) }), credential: key === undefined ? { kind: "none" } : { kind: "api_key", value: key } }, undefined);
      const applied = ready.status === "ready" ? await connections.apply(ready.planId, confirm(context)(ready)) : undefined;
      if (applied?.status !== "applied") refuse("Connect could not add that model connection.");
      return { schema: "TeamChangedV1", done: "The model connection was added for the whole team." };
    }
    if (action === "disconnect") {
      const connectionId = text(input.connectionId, 128);
      const member = connectionMember(database, connectionId);
      if (member === undefined ? rank[role] < rank.admin : member !== deviceId && rank[role] < rank.admin) refuse(notAllowed);
      const ready = await connections.prepare({ kind: "disconnect", authorityId: "local", connectionId }, undefined);
      const applied = ready.status === "ready" ? await connections.apply(ready.planId, confirm(context)(ready)) : undefined;
      if (applied?.status !== "applied") refuse("Connect could not remove that connection.");
      database.prepare("DELETE FROM team_connection_owners WHERE connection_id = ?").run(connectionId);
      return { schema: "TeamChangedV1", done: "The connection was removed." };
    }
    if (action === "add_skill") {
      need("admin");
      const name = text(input.name, 64);
      // The skill library, not a Package: its live skills reach every caller over MCP, members' agents included.
      try { createOwnSkill(database, name, text(input.text, 1_048_576), new Date().toISOString()); } catch (error) { if (error instanceof SkillSourceRefusal) refuse(error.message); throw error; }
      return { schema: "TeamChangedV1", done: `The skill ${name} was added for the whole team.` };
    }
    if (action === "open_toolkit") {
      need("admin");
      const toolkitId = text(input.toolkitId, 128);
      if (currentToolkit(database, toolkitId) === undefined) refuse("There is no such Toolkit.");
      if (input.open === false) database.prepare("DELETE FROM team_toolkits WHERE toolkit_id = ?").run(toolkitId);
      else database.prepare("INSERT INTO team_toolkits (toolkit_id, opened_at) VALUES (?, ?) ON CONFLICT DO NOTHING").run(toolkitId, new Date().toISOString());
      return { schema: "TeamChangedV1", done: input.open === false ? "Members can no longer give their keys that Toolkit." : "Members can now give their keys that Toolkit." };
    }

    if (action === "keys") {
      const rows = database.prepare(`SELECT key_id, device_id, label, toolkit_id, project_id, created_at, revoked_at FROM team_client_keys ${rank[role] >= rank.admin ? "" : "WHERE device_id = ?"} ORDER BY created_at`).all(...(rank[role] >= rank.admin ? [] : [deviceId!])) as Record<string, string | null>[];
      return { schema: "TeamKeysV1", keys: rows.map((row) => ({ keyId: row.key_id, deviceId: row.device_id, label: row.label, toolkitId: row.toolkit_id, projectId: row.project_id ?? undefined, createdAt: row.created_at, revoked: row.revoked_at !== null })) };
    }
    if (action === "add_key") {
      if (deviceId === undefined) refuse("A client key belongs to a member's device. Make it from that device.");
      const toolkitId = optional(input.toolkitId, 128) ?? defaultToolkitId;
      if (currentToolkit(database, toolkitId) === undefined) refuse("There is no such Toolkit.");
      if (toolkitId !== defaultToolkitId && rank[role] < rank.admin && database.prepare("SELECT 1 FROM team_toolkits WHERE toolkit_id = ?").get(toolkitId) === undefined) refuse("That Toolkit is not open to members. Ask an admin to open it.");
      const projectId = optional(input.projectId, 64);
      if (projectId !== undefined && projectById(database, projectId) === undefined) refuse("There is no such project.");
      const keyId = randomBytes(8).toString("hex");
      const secret = `eck_${keyId}_${randomBytes(32).toString("base64url")}`;
      addClientKey(database, { keyId, deviceId: deviceId!, label: text(input.label, 80), toolkitId, projectId, secretSha256: createHash("sha256").update(secret).digest("hex") }, new Date().toISOString());
      return { schema: "TeamKeyV1", keyId, key: secret, shown: "This key is shown once. Give it to your agent as its pass for this device's local address." };
    }
    if (action === "revoke_key") {
      const keyId = text(input.keyId, 16);
      const owner = (database.prepare("SELECT device_id FROM team_client_keys WHERE key_id = ?").get(keyId) as { device_id: string } | undefined)?.device_id ?? refuse("There is no such key.");
      if (owner !== deviceId && rank[role] < rank.admin) refuse(notAllowed);
      revokeClientKey(database, keyId, new Date().toISOString());
      grants.revokeFor(`key-${keyId}`);
      return { schema: "TeamChangedV1", done: "The key was revoked. It stopped working at once." };
    }

    if (action === "rules") return { schema: "TeamApprovalRulesV1", rules: (database.prepare("SELECT connection_id, approvers_json, allow_self FROM team_approval_rules ORDER BY connection_id").all() as { connection_id: string; approvers_json: string; allow_self: number }[]).map((row) => ({ connectionId: row.connection_id, approvers: JSON.parse(row.approvers_json) as string[], allowSelf: row.allow_self === 1 })) };
    if (action === "rule") {
      need("owner");
      const connectionId = text(input.connectionId, 128);
      const approvers = Array.isArray(input.approvers) && input.approvers.every((entry) => isWireText(entry) && (/^device-[0-9a-f-]{36}$/.test(entry) || /^role:(owner|admin|member)$/.test(entry))) ? input.approvers as string[] : refuse("Approvers are member device ids or role:owner, role:admin or role:member.");
      if (approvers.length === 0) database.prepare("DELETE FROM team_approval_rules WHERE connection_id = ?").run(connectionId);
      else database.prepare("INSERT INTO team_approval_rules (connection_id, approvers_json, allow_self, set_at) VALUES (?, ?, ?, ?) ON CONFLICT (connection_id) DO UPDATE SET approvers_json = excluded.approvers_json, allow_self = excluded.allow_self, set_at = excluded.set_at").run(connectionId, JSON.stringify(approvers), input.allowSelf === true ? 1 : 0, new Date().toISOString());
      return { schema: "TeamChangedV1", done: approvers.length === 0 ? "The rule was removed. The owner answers these approvals." : "The rule was saved." };
    }
    if (action === "approvals") {
      const calls = pending();
      const mine = deviceId === undefined ? calls : calls.filter((call) => answerRefusal(deviceId, role, call) === undefined || call.requester === deviceId);
      return { schema: "TeamApprovalsV1", approvals: mine.map((call) => ({ invocationId: call.invocationId, continuationId: call.continuationId, decisionDigest: call.digest, prompt: call.prompt, tool: call.tool, yours: call.requester !== undefined && call.requester === deviceId, youMayAnswer: deviceId !== undefined && answerRefusal(deviceId, role, call) === undefined })) };
    }
    if (action === "approve") {
      if (deviceId === undefined) refuse("Answer approvals in the Connect window, or with enclavis-connect control on a headless Connect.");
      const invocationId = text(input.invocationId, 128);
      const continuationId = text(input.continuationId, 128);
      const decision = input.decision === "approve" || input.decision === "deny" ? input.decision : refuse("The answer is approve or deny.");
      const call = pending().find((entry) => entry.invocationId === invocationId && entry.continuationId === continuationId) ?? refuse("That approval is not waiting any more.");
      const why = answerRefusal(deviceId!, role, call);
      if (why !== undefined) refuse(why);
      // One answer per approval: the key refuses a second, so an answer cannot be sent twice.
      try { database.prepare("INSERT INTO team_approval_answers (invocation_id, continuation_id, device_id, decision, answered_at) VALUES (?, ?, ?, ?, ?)").run(invocationId, continuationId, deviceId!, decision, new Date().toISOString()); } catch { refuse("That approval was answered already."); }
      return { schema: "TeamApprovalAnsweredV1", result: await resume({ schema: "ResumeRequestV1", invocationId, continuationId, completion: createApprovalResume({ invocationId, continuationId, decision }) }) };
    }
    if (action === "history") {
      const callers = deviceId === undefined ? undefined : [deviceId, ...keysOf(deviceId)];
      const rows = database.prepare(`SELECT i.invocation_id, i.lifecycle_state, i.created_at, i.resource_address, a.agent_id FROM invocations i JOIN attachments a ON a.attachment_id = i.attachment_id ${callers === undefined ? "" : `WHERE a.agent_id IN (${callers.map(() => "?").join(", ")})`} ORDER BY i.created_at DESC LIMIT 200`).all(...(callers ?? [])) as Record<string, string>[];
      return { schema: "TeamHistoryV1", calls: rows.map((row) => { let address: { operationKey?: string } = {}; try { address = JSON.parse(row.resource_address!) as typeof address; } catch { /* none */ } return { invocationId: row.invocation_id, state: row.lifecycle_state, at: row.created_at, tool: address.operationKey, caller: row.agent_id }; }) };
    }
    return refuse("Connect does not know that team action.");
  };

  return {
    act,
    answer: async (deviceId, body) => {
      let asked: { action?: unknown; input?: unknown };
      try { asked = JSON.parse(body.toString("utf8")) as typeof asked; } catch { asked = {}; }
      if (typeof asked.action !== "string" || !(asked.input === undefined || isWireObject(asked.input as WireValue))) return { status: 400, body: JSON.stringify({ error: { message: incomplete, code: "invalid_team_action" } }) };
      try { return { status: 200, body: JSON.stringify(await act(deviceId, asked.action, (asked.input ?? {}) as WireObject)) }; }
      catch (error) { if (error instanceof TeamRefused) return { status: 403, body: JSON.stringify({ error: { message: error.message, code: "team_refused" } }) }; throw error; }
    },
  };
};
