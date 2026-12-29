/*
 * A team on one Connect. Each member is a paired device with a role; the person at this computer is
 * the owner. Every team action, from the owner here or from a member over their own sealed link,
 * runs through act(), which checks the actor's role first. The roles, in plain words:
 *   owner: everything, and the only one who changes roles, approval rules and which devices may approve.
 *   admin: adds members and shared tools, models, skills and Toolkits; removes members who are not admins.
 *   member: adds their own connections and client keys, and answers approvals a rule names them for.
 * Everyone reads the member list and the approval rules. A member reads only shared connections,
 * their own connections, their own keys and their own history.
 * Shared sets: the owner keeps the list of set owners the team trusts. An admin publishes a set signed
 * by one of them; every member sees when a newer revision waits, takes it, and imports it on their own
 * Connect, which checks the signature again. A revoked set, or one whose owner the team stops trusting,
 * is no longer handed out.
 */
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Connections } from "../../connections/index.js";
import { defaultToolkitId, type ResumeRequestV1 } from "../../contracts/types.js";
import { createApprovalResume, createOwnerConfirmation } from "../../contracts/validation.js";
import { SkillSourceRefusal } from "../../packages/skill-fetch.js";
import { createOwnSkill } from "../../packages/skill-library.js";
import { currentToolkit } from "../../toolkits/local-owner.js";
import type { GrantRegister } from "../agents/grants.js";
import { parseModelWireProfile } from "../agents/model-wire-profile.js";
import { isWireObject, isWireText, type WireObject, type WireValue } from "../agents/wire-value.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import { addClientKey, listPairedDevices, revokeClientKey } from "../persistence/paired-device-store.js";
import { projectById } from "../persistence/project-store.js";
import { connectionMember, memberOfAgent, teamRole, type TeamRole } from "../persistence/team-store.js";
import { findToolConnectionByPlan, listToolConnections } from "../persistence/tool-connection-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { approvalSigned } from "./link.js";
import { fingerprintOf, SharedSetRefused, verifySharedSet } from "./shared-sets.js";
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
  readonly dataDirectory: string;
}

export interface Team {
  /** The owner at this computer acts with no device; a member acts as their device. */
  act(deviceId: string | undefined, action: string, input: WireObject): Promise<unknown>;
  /** A member's team action as it arrived over their link. */
  answer(deviceId: string, body: Buffer): Promise<{ readonly status: number; readonly body: string }>;
}

export const TEAM_READS = ["members", "connections", "keys", "rules", "approvals", "history", "trusted", "sets"] as const;
export const TEAM_CHANGES = ["invite", "remove", "role", "connect", "add_model", "add_skill", "disconnect", "open_toolkit", "add_key", "revoke_key", "rule", "allow_approve", "approve", "trust_owner", "untrust_owner", "publish_set", "revoke_set", "take_set"] as const;

interface Pending { readonly invocationId: string; readonly continuationId: string; readonly digest: string; readonly prompt: string; readonly connectionId: string | undefined; readonly tool: string | undefined; readonly requester: string | undefined }

export const createTeam = ({ database, link, connections, grants, resume, dataDirectory }: TeamOptions): Team => {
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
      return { schema: "TeamMembersV1", you: deviceId ?? "owner", members: listPairedDevices(database).filter((device) => device.removedAt === undefined && device.kind === "device").map((device) => ({ deviceId: device.deviceId, name: device.name, role: members.get(device.deviceId)?.role ?? "member", mayApprove: members.get(device.deviceId)?.may_approve === 1, joinedAt: device.pairedAt })) };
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
      const ready = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol, source, ...(input.label === undefined ? {} : { label: text(input.label, 120) }), credential: key === undefined ? { kind: "none" } : { kind: "api_key", value: key } }, undefined);
      // The owner row is written under the plan before the connection settles, so its tools are never shared for a moment; it moves to the connection's id after.
      if (!shared && ready.status === "ready") database.prepare("INSERT INTO team_connection_owners (connection_id, device_id) VALUES (?, ?)").run(ready.planId, deviceId!);
      const applied = ready.status === "ready" ? await connections.apply(ready.planId, confirm(context)(ready)) : undefined;
      const made = ready.status === "ready" && applied?.status === "applied" ? findToolConnectionByPlan(database, ready.planId) : undefined;
      if (!shared && ready.status === "ready") {
        if (made === undefined) database.prepare("DELETE FROM team_connection_owners WHERE connection_id = ?").run(ready.planId);
        else database.prepare("UPDATE team_connection_owners SET connection_id = ? WHERE connection_id = ?").run(made.connectionId, ready.planId);
      }
      if (applied?.status !== "applied") refuse("Connect could not add that connection. Check the address and the key.");
      return { schema: "TeamChangedV1", done: shared ? "The connection was added for the whole team." : "The connection was added. Only you can use it.", connectionId: made?.connectionId };
    }
    if (action === "add_model") {
      need("admin");
      const key = optional(input.key, 8192);
      const asked = optional(input.wireProfile, 32);
      const wireProfile = asked === undefined ? undefined : parseModelWireProfile(asked) ?? refuse("A wire profile is openai_compatible, anthropic_api or gemini_api.");
      const ready = await connections.prepare({ kind: "add_model", authorityId: "local", provider: text(input.provider, 64), endpoint: text(input.endpoint, 2048), ...(input.label === undefined ? {} : { label: text(input.label, 120) }), ...(wireProfile === undefined ? {} : { wireProfile }), credential: key === undefined ? { kind: "none" } : { kind: "api_key", value: key } }, undefined);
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
    if (action === "allow_approve") {
      need("owner");
      const target = text(input.deviceId, 64);
      const targetRole = teamRole(database, target) ?? refuse("That device is not in the team.");
      database.prepare("INSERT INTO team_members (device_id, role, may_approve, joined_at) VALUES (?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET may_approve = excluded.may_approve").run(target, targetRole, input.allow === false ? 0 : 1, new Date().toISOString());
      return { schema: "TeamChangedV1", done: input.allow === false ? "That device can no longer answer approvals." : "That device can now answer the approvals a rule names it for." };
    }
    if (action === "approve") {
      if (deviceId === undefined) refuse("Answer approvals in the Connect window, or with enclavis-connect control on a headless Connect.");
      const invocationId = text(input.invocationId, 128);
      const continuationId = text(input.continuationId, 128);
      const decision = input.decision === "approve" || input.decision === "deny" ? input.decision : refuse("The answer is approve or deny.");
      const member = database.prepare("SELECT may_approve, approve_key FROM team_members WHERE device_id = ?").get(deviceId!) as { may_approve: number; approve_key: string | null } | undefined;
      if (member?.may_approve !== 1) refuse("The owner has not let this device answer approvals.");
      // A yes the owner chose to give only in person, with Touch ID or their own press, is never given from another device. A no gives nothing away.
      if (decision === "approve" && (existsSync(join(dataDirectory, "touch-id-on")) || trustOn(database, "press_for_yes"))) refuse("The owner answers approvals in person on this Connect. Answer it there.");
      const call = pending().find((entry) => entry.invocationId === invocationId && entry.continuationId === continuationId) ?? refuse("That approval is not waiting any more.");
      const why = answerRefusal(deviceId!, role, call);
      if (why !== undefined) refuse(why);
      const decisionDigest = text(input.decisionDigest, 128);
      if (decisionDigest !== call.digest) refuse("That answer was made for a different approval card. Read the approvals again.");
      const approveKey = isWireText(input.approveKey) && /^[A-Za-z0-9_-]{43}$/.test(input.approveKey) ? input.approveKey : refuse("That answer carries no approval key.");
      // The device's key is kept the first time it answers over its own sealed link; after that only that key signs for it.
      if (member!.approve_key !== null && member!.approve_key !== approveKey) refuse("That answer was not signed by this device's approval key.");
      const signature = isWireText(input.signature) && /^[A-Za-z0-9_-]{86}$/.test(input.signature) ? input.signature : refuse("That answer is not signed.");
      let good = false;
      try { good = verify(null, approvalSigned(invocationId, continuationId, decisionDigest, decision), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: approveKey }, format: "jwk" }), Buffer.from(signature, "base64url")); } catch { good = false; }
      if (!good) refuse("That answer's signature does not check.");
      // One answer per approval: the key refuses a second, so an answer cannot be sent twice.
      try { database.prepare("INSERT INTO team_approval_answers (invocation_id, continuation_id, device_id, decision, signature, answered_at) VALUES (?, ?, ?, ?, ?, ?)").run(invocationId, continuationId, deviceId!, decision, signature, new Date().toISOString()); } catch { refuse("That approval was answered already."); }
      database.prepare("UPDATE team_members SET approve_key = ? WHERE device_id = ? AND approve_key IS NULL").run(approveKey, deviceId!);
      return { schema: "TeamApprovalAnsweredV1", result: await resume({ schema: "ResumeRequestV1", invocationId, continuationId, completion: createApprovalResume({ invocationId, continuationId, decision }) }) };
    }
    if (action === "trusted") return { schema: "TeamTrustedOwnersV1", owners: (database.prepare("SELECT owner_key, label, added_at FROM team_trusted_owners ORDER BY added_at").all() as Record<string, string>[]).map((row) => ({ ownerKey: row.owner_key, fingerprint: fingerprintOf(row.owner_key), label: row.label, addedAt: row.added_at })) };
    if (action === "trust_owner") {
      need("owner");
      const ownerKey = isWireText(input.ownerKey) && /^[A-Za-z0-9_-]{43}$/.test(input.ownerKey) ? input.ownerKey : refuse("A set owner is the 43 letter owner key from enclavis-connect sets list on their Connect.");
      database.prepare("INSERT INTO team_trusted_owners (owner_key, label, added_at) VALUES (?, ?, ?) ON CONFLICT (owner_key) DO UPDATE SET label = excluded.label").run(ownerKey, text(input.label, 80), new Date().toISOString());
      return { schema: "TeamChangedV1", done: `The team now trusts sets signed by ${fingerprintOf(ownerKey)}. Compare it with the fingerprint the owner reads to you.` };
    }
    if (action === "untrust_owner") {
      need("owner");
      const ownerKey = text(input.ownerKey, 43);
      if (database.prepare("DELETE FROM team_trusted_owners WHERE owner_key = ?").run(ownerKey).changes === 0) refuse("The team does not trust that set owner.");
      database.prepare("UPDATE team_sets SET revoked_at = ? WHERE owner_key = ? AND revoked_at IS NULL").run(new Date().toISOString(), ownerKey);
      return { schema: "TeamChangedV1", done: "The team no longer trusts that set owner. Their sets were revoked." };
    }
    if (action === "publish_set") {
      need("admin");
      let bundle: ReturnType<typeof verifySharedSet>;
      try { bundle = verifySharedSet(input.bundle); } catch (error) { if (error instanceof SharedSetRefused) return refuse(error.message); throw error; }
      // A trusted owner who moved keys with handovers the set carries, each signed by the key before it, stays trusted.
      // Trust moves to the new key, so a set signed by the old key, or a second handover from it, is refused from now on.
      const chain = [bundle.firstOwner ?? bundle.owner, ...(bundle.handovers ?? []).map((step) => step.owner)];
      const trusted = chain.filter((key) => database.prepare("SELECT 1 FROM team_trusted_owners WHERE owner_key = ?").get(key) !== undefined).pop() ?? refuse(`The team does not trust the owner of this set, ${fingerprintOf(bundle.owner)}. The team owner adds them first.`);
      const stored = database.prepare("SELECT revision FROM team_sets WHERE set_id = ?").get(bundle.setId) as { revision: number } | undefined;
      if (stored !== undefined && Number(stored.revision) >= bundle.revision) refuse(`The team already has revision ${stored.revision} of this set. Publish a newer one.`);
      const json = JSON.stringify(bundle);
      if (Buffer.byteLength(json) > 1_048_576) refuse("This set is larger than 1 MiB.");
      if (trusted !== bundle.owner) {
        database.prepare("UPDATE team_trusted_owners SET owner_key = ? WHERE owner_key = ?").run(bundle.owner, trusted);
        database.prepare("UPDATE team_sets SET owner_key = ? WHERE owner_key = ?").run(bundle.owner, trusted);
      }
      database.prepare("INSERT INTO team_sets (set_id, owner_key, revision, bundle_json, published_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT (set_id) DO UPDATE SET revision = excluded.revision, bundle_json = excluded.bundle_json, published_at = excluded.published_at, revoked_at = NULL").run(bundle.setId, bundle.owner, bundle.revision, json, new Date().toISOString());
      return { schema: "TeamChangedV1", done: `Revision ${bundle.revision} of ${bundle.name} was published to the team.`, setId: bundle.setId };
    }
    if (action === "revoke_set") {
      need("admin");
      if (database.prepare("UPDATE team_sets SET revoked_at = ? WHERE set_id = ? AND revoked_at IS NULL").run(new Date().toISOString(), text(input.setId, 64)).changes === 0) refuse("There is no such set, or it was revoked already.");
      return { schema: "TeamChangedV1", done: "The set was revoked. Members can no longer take it." };
    }
    if (action === "sets") {
      const rows = database.prepare("SELECT s.set_id, s.owner_key, s.revision, s.bundle_json, s.published_at, s.revoked_at, t.label, seen.revision AS taken FROM team_sets s LEFT JOIN team_trusted_owners t ON t.owner_key = s.owner_key LEFT JOIN team_set_seen seen ON seen.set_id = s.set_id AND seen.device_id = ? ORDER BY s.published_at").all(deviceId ?? "") as Record<string, string | number | null>[];
      return { schema: "TeamSetsV1", sets: rows.map((row) => ({ setId: row.set_id, name: (JSON.parse(String(row.bundle_json)) as { name: string }).name, revision: Number(row.revision), owner: row.label ?? "an owner the team no longer trusts", fingerprint: fingerprintOf(String(row.owner_key)), publishedAt: row.published_at, revoked: row.revoked_at !== null, yourRevision: row.taken === null ? undefined : Number(row.taken), updateWaiting: deviceId !== undefined && row.revoked_at === null && (row.taken === null || Number(row.taken) < Number(row.revision)) })) };
    }
    if (action === "take_set") {
      const setId = text(input.setId, 64);
      const row = database.prepare("SELECT s.revision, s.bundle_json, s.revoked_at FROM team_sets s JOIN team_trusted_owners t ON t.owner_key = s.owner_key WHERE s.set_id = ?").get(setId) as { revision: number; bundle_json: string; revoked_at: string | null } | undefined;
      if (row === undefined || row.revoked_at !== null) refuse("That set is not available. It may have been revoked.");
      if (deviceId !== undefined) database.prepare("INSERT INTO team_set_seen (set_id, device_id, revision) VALUES (?, ?, ?) ON CONFLICT (set_id, device_id) DO UPDATE SET revision = excluded.revision").run(setId, deviceId, row!.revision);
      // The signed set itself, so the member's own Connect checks the owner's signature before it imports anything.
      return JSON.parse(row!.bundle_json) as unknown;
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
