import type { DatabaseSync } from "node:sqlite";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import type { MacLink } from "../reach/mac-link.js";
import type { MemberKeys } from "../reach/member-keys.js";
import type { RunnerBridge } from "../reach/runner-bridge.js";
import { TEAM_CHANGES, TEAM_READS, TeamRefused, type Team } from "../reach/team.js";
import { SharedSetRefused, type SharedSets } from "../reach/shared-sets.js";
import type { TeamSso } from "../reach/team-sso.js";
import type { GuestHandover, HandoverTake } from "../reach/handover-take.js";
import { addPairedDevice, pairedDeviceByKey } from "../persistence/paired-device-store.js";
import type { CommandResponse } from "./connection-commands.js";

/** A paired device or shared set action and the owner route it runs on. */
export type ReachActionV1 = { readonly kind: "reach"; readonly path: `/devices/${string}` | `/sets/${string}` | `/team/${string}`; readonly input: WireObject };
export interface Reach { readonly link: MacLink; readonly team: Team; readonly sets: SharedSets; readonly sso: TeamSso; readonly runner?: RunnerBridge; readonly members?: MemberKeys; readonly guest?: GuestHandover }

const keys = (value: WireObject, allowed: readonly string[], required: readonly string[] = allowed): boolean => Object.keys(value).every((key) => allowed.includes(key)) && required.every((key) => value[key] !== undefined);
const text = (value: WireValue | undefined, maximum = 256): value is string => isWireText(value) && value.length >= 1 && value.length <= maximum;
const name = (value: WireValue | undefined): boolean => text(value, 80) && (value as string).trim().length > 0;
const x25519 = (value: WireValue | undefined): value is string => isWireText(value) && /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, "base64url").length === 32;
const signIns = (value: WireValue | undefined): boolean => value === undefined || isWireObject(value) && Object.keys(value).length <= 256 && Object.values(value).every((key) => text(key, 8192));

const routes: Record<string, { readonly operation: string; readonly path: ReachActionV1["path"]; readonly valid: (input: WireObject) => boolean }> = {
  "devices.read": { operation: "query", path: "/devices/read", valid: (input) => keys(input, []) },
  "devices.pair": { operation: "commit", path: "/devices/pair", valid: (input) => keys(input, ["name", "kind"], []) && (input.name === undefined || name(input.name)) && (input.kind === undefined || input.kind === "cloud") },
  "devices.pair_computer": { operation: "commit", path: "/devices/pair-computer", valid: (input) => keys(input, ["publicKey", "name"]) && x25519(input.publicKey) && isWireText(input.name) && input.name.trim().length >= 1 && input.name.trim().length <= 64 },
  "devices.rename": { operation: "commit", path: "/devices/rename", valid: (input) => keys(input, ["deviceId", "name"]) && text(input.deviceId, 64) && name(input.name) },
  "devices.remove": { operation: "commit", path: "/devices/remove", valid: (input) => keys(input, ["deviceId"]) && text(input.deviceId, 64) },
  "devices.reach": { operation: "commit", path: "/devices/reach", valid: (input) => keys(input, ["deviceId", "reach"]) && text(input.deviceId, 64) && (input.reach === "reads" || input.reach === "full") },
  "devices.rotate": { operation: "commit", path: "/devices/rotate", valid: (input) => keys(input, ["deviceId"]) && text(input.deviceId, 64) },
  "devices.phone": { operation: "commit", path: "/devices/phone", valid: (input) => keys(input, ["op", "code", "name", "enclavis"], ["op"]) && ["on", "off", "pair", "confirm", "cancel", "awake-on", "awake-off"].includes(String(input.op)) && (input.op === "confirm" ? isWireText(input.code) && /^\d{6}$/.test(input.code) : input.code === undefined) && (input.name === undefined || input.op === "pair" && name(input.name)) && (input.enclavis === undefined || input.op === "pair" && input.enclavis === true) },
  "devices.team": { operation: "commit", path: "/devices/team", valid: (input) => keys(input, ["op", "keyId"], ["op"]) && ["trust", "untrust", "allow"].includes(String(input.op)) && (input.op === "allow" ? text(input.keyId, 64) : input.keyId === undefined) },
  "devices.runner": { operation: "query", path: "/devices/runner", valid: (input) => keys(input, []) },
  "devices.runner_repair": { operation: "commit", path: "/devices/runner-repair", valid: (input) => keys(input, []) },
  "sets.rotate_owner": { operation: "commit", path: "/sets/rotate-owner", valid: (input) => keys(input, []) },
  "devices.handover_take": { operation: "commit", path: "/devices/handover-take", valid: (input) => keys(input, ["handover"]) && isWireObject(input.handover) },
  "devices.handover_wipe": { operation: "commit", path: "/devices/handover-wipe", valid: (input) => keys(input, []) },
  "devices.relay": { operation: "commit", path: "/devices/relay", valid: (input) => keys(input, ["url"]) && (input.url === null || text(input.url, 2048) && (input.url as string).startsWith("wss://")) },
  "team.read": { operation: "query", path: "/team/read", valid: (input) => keys(input, ["action", "input"], ["action"]) && (TEAM_READS as readonly WireValue[]).includes(input.action!) && (input.input === undefined || isWireObject(input.input)) },
  "team.change": { operation: "commit", path: "/team/change", valid: (input) => keys(input, ["action", "input"], ["action"]) && (TEAM_CHANGES as readonly WireValue[]).includes(input.action!) && (input.input === undefined || isWireObject(input.input)) },
  "team.sso.read": { operation: "query", path: "/team/sso-read", valid: (input) => keys(input, []) },
  "team.sso.change": { operation: "commit", path: "/team/sso-change", valid: (input) => keys(input, ["op", "issuer", "clientId", "secret", "allowedDomains", "defaultRole", "openJoin", "email", "role"], ["op"]) && ["set", "off", "invite", "uninvite"].includes(String(input.op)) },
  "sets.read": { operation: "query", path: "/sets/read", valid: (input) => keys(input, []) },
  "sets.export": { operation: "commit", path: "/sets/export", valid: (input) => keys(input, ["name"]) && text(input.name, 120) },
  "sets.preview": { operation: "query", path: "/sets/preview", valid: (input) => keys(input, ["bundle"]) && isWireObject(input.bundle) },
  "sets.import": { operation: "commit", path: "/sets/import", valid: (input) => keys(input, ["bundle", "planDigest", "keys"], ["bundle", "planDigest"]) && isWireObject(input.bundle) && isWireText(input.planDigest) && /^[0-9a-f]{64}$/.test(input.planDigest) && signIns(input.keys) },
};
export const REACH_ACTIONS = Object.keys(routes);
export const isReachQuery = (actionId: string): boolean => routes[actionId]?.operation === "query";

export const parseReachAction = (actionId: string, operation: string, value: WireValue | undefined): ReachActionV1 | undefined => {
  const route = routes[actionId];
  return route !== undefined && route.operation === operation && isWireObject(value) && route.valid(value) ? { kind: "reach", path: route.path, input: value } : undefined;
};

const answer = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const refused = (message: string): CommandResponse => ({ status: 422, body: JSON.stringify({ error: "reach_refused", message }) });
const gone = (): CommandResponse => ({ status: 404, body: JSON.stringify({ error: "not_found", message: "That device is not paired." }) });

/** The phone remote switch, and pairing a phone: the QR link it scans, then the code it shows, typed here. With no name given, the phone's own name stands. Link Enclavis pairs with `enclavis`, so that phone is the Enclavis web link. */
const phone = async (link: MacLink, input: WireObject): Promise<unknown> => {
  if (input.op === "on" || input.op === "off") { link.setPhone(input.op === "on"); return { schema: "PairedDevicesV1", ...link.status() }; }
  if (input.op === "awake-on" || input.op === "awake-off") { link.setPhoneAwake(input.op === "awake-on"); return { schema: "PairedDevicesV1", ...link.status() }; }
  if (input.op === "confirm") return { schema: "PhonePairedV1", deviceId: link.confirmPhone(String(input.code)) };
  if (input.op === "cancel") { link.cancelPhone(); return { schema: "PairedDevicesV1", ...link.status() }; }
  const { code, expiresAt } = await link.pair(input.name === undefined ? undefined : String(input.name).trim(), undefined, "phone", input.enclavis === true);
  const address = await link.address();
  if (address === undefined) throw new Error("Set a relay first.");
  const { relay, route, key } = JSON.parse(Buffer.from(address, "base64url").toString("utf8")) as { relay: string; route: string; key: string };
  return { schema: "PhonePairingV1", code, expiresAt, link: `https://${new URL(relay.replace(/^wss:/, "https:")).host}/pair#p=${code.replace(/\s/g, "")}.${route}.${key}` };
};

/**
 * The Enclavis team cloud, paired for a member's own linked browser with no ask: the owner turned Brain sync on by default.
 * The cloud made its own X25519 pair and sends only the public half, so no private key passes through the browser.
 * Connect binds a cloud device to that key and answers what the cloud's createLink needs. A cloud paired before is removed.
 */
export const pairCloud = async (link: MacLink, database: DatabaseSync, operation: unknown, input: WireObject): Promise<CommandResponse> => {
  const publicKey = input.publicKey;
  if (operation !== "commit" || !keys(input, ["publicKey", "name"]) || !name(input.name)) return refused("Send devices.pair_cloud as a commit with publicKey and name only.");
  if (!x25519(publicKey)) return refused("publicKey must be an X25519 public key, 32 bytes in base64url with no padding.");
  if (pairedDeviceByKey(database, publicKey) !== undefined) return refused("That key is already paired.");
  const address = await link.address();
  if (address === undefined) return refused("Set a relay first.");
  const { relay, route, key } = JSON.parse(Buffer.from(address, "base64url").toString("utf8")) as { relay: string; route: string; key: string };
  // ponytail: one cloud per Mac, since one hosted Enclavis cloud exists. Key it by origin when a second does.
  for (const device of link.status().devices) if (device.kind === "cloud" && device.removedAt === undefined) link.remove(device.deviceId);
  const deviceId = addPairedDevice(database, (input.name as string).trim(), publicKey, new Date().toISOString(), undefined, "cloud");
  return answer({ schema: "CloudPairingV1", deviceId, relay, route, macKey: key });
};

// ponytail: a cloud computer is marked by a trust_changes row Activity does not show, so no migration. Give paired_devices a column when a second marked kind comes.
const COMPUTERS = "SELECT device_id FROM paired_devices WHERE removed_at IS NULL AND kind = 'device' AND json_quote(device_id) IN (SELECT value_json FROM trust_changes WHERE scope = 'device' AND key = 'cloud_computer')";
/** The live cloud computer that holds this key, paired by devices.pair_computer and never by code. */
export const cloudComputerByKey = (database: DatabaseSync, publicKey: string): string | undefined => (database.prepare(`${COMPUTERS} AND public_key = ?`).get(publicKey) as { device_id: string } | undefined)?.device_id;
/** Whether this paired device is a live cloud computer. */
export const isCloudComputer = (database: DatabaseSync, deviceId: string): boolean => database.prepare(`${COMPUTERS} AND device_id = ?`).get(deviceId) !== undefined;

/**
 * A member's cloud computer, paired on the owner's Approve of a phone's ask. The computer made its own X25519 pair
 * and sent only the public half. It is an ordinary device at full reach, and it replaces the cloud computer paired
 * before, never a device the owner paired by code. The same key again answers as it is, with its reach kept.
 */
export const pairComputer = async (link: MacLink, database: DatabaseSync, input: WireObject): Promise<CommandResponse> => {
  const publicKey = String(input.publicKey);
  const address = await link.address();
  if (address === undefined) return refused("Set a relay first.");
  const { relay, route, key } = JSON.parse(Buffer.from(address, "base64url").toString("utf8")) as { relay: string; route: string; key: string };
  let deviceId = cloudComputerByKey(database, publicKey);
  if (deviceId === undefined) {
    if (pairedDeviceByKey(database, publicKey) !== undefined) return refused("That key is already paired.");
    const at = new Date().toISOString();
    const earlier = (database.prepare(COMPUTERS).all() as { device_id: string }[]).map((row) => row.device_id);
    deviceId = addPairedDevice(database, String(input.name).trim(), publicKey, at);
    database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('device', 'cloud_computer', ?, 'person', NULL, ?)").run(JSON.stringify(deviceId), at);
    link.setReach(deviceId, "full");
    for (const old of earlier) link.remove(old);
  }
  return answer({ schema: "ComputerPairingV1", deviceId, relay, route, macKey: key });
};

/** Runs a device or set route. The control action already checked the input and that the person asked. */
export const handleReach = async (reach: Reach, path: string, raw: string, confirmationContext: string, database?: DatabaseSync): Promise<CommandResponse> => {
  let input: WireValue | undefined;
  try { input = parseWireValue(JSON.parse(raw)); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_reach_command" }) }; }
  if (!isWireObject(input)) return { status: 400, body: JSON.stringify({ error: "invalid_reach_command" }) };
  try {
    if (path === "/devices/read") return answer({ schema: "PairedDevicesV1", ...reach.link.status() });
    if (path === "/devices/pair") return answer({ schema: "PairingCodeV1", ...await reach.link.pair(input.name as string | undefined, undefined, input.kind === "cloud" ? "cloud" : undefined) });
    if (path === "/devices/pair-computer") return database === undefined ? refused("This Connect has no store.") : await pairComputer(reach.link, database, input);
    if (path === "/devices/rename") return reach.link.rename(String(input.deviceId), String(input.name).trim()) ? answer({ schema: "PairedDevicesV1", ...reach.link.status() }) : gone();
    if (path === "/devices/remove") return reach.link.remove(String(input.deviceId)) ? answer({ schema: "PairedDevicesV1", ...reach.link.status() }) : gone();
    if (path === "/devices/reach") return reach.link.setReach(String(input.deviceId), input.reach === "full" ? "full" : "reads") ? answer({ schema: "PairedDevicesV1", ...reach.link.status() }) : gone();
    if (path === "/devices/rotate") { const code = await reach.link.rotate(String(input.deviceId)); return code === undefined ? gone() : answer({ schema: "PairingCodeV1", ...code }); }
    if (path === "/devices/phone") return answer(await phone(reach.link, input));
    if (path === "/devices/team") {
      if (reach.members === undefined) return refused("This Connect has no team trust.");
      if (input.op === "trust") await reach.members.trust(); else if (input.op === "untrust") await reach.members.untrust(); else reach.members.allow(String(input.keyId));
      return answer({ schema: "PairedDevicesV1", ...reach.link.status() });
    }
    if (path === "/devices/runner") return answer({ schema: "RunnerStateV1", state: await reach.runner?.state() ?? "missing" });
    if (path === "/devices/runner-repair") return answer({ schema: "RunnerStateV1", ...await reach.runner?.installOnce() ?? { state: "missing" } });
    if (path === "/devices/handover-take") return reach.guest === undefined ? refused("This Connect has no store.") : answer({ schema: "HandoverTakenV1", ...await reach.guest.take(input.handover as unknown as HandoverTake, confirmationContext) });
    if (path === "/devices/handover-wipe") return reach.guest === undefined ? refused("This Connect has no store.") : answer({ schema: "HandoverTakenV1", missing: [], ...await reach.guest.wipe(confirmationContext) });
    if (path === "/sets/rotate-owner") return answer({ schema: "SharedSetOwnerV1", ...await reach.sets.rotateOwner() });
    if (path === "/devices/relay") { await reach.link.setRelay(input.url === null ? undefined : String(input.url)); return answer({ schema: "PairedDevicesV1", ...reach.link.status() }); }
    if (path === "/team/read" || path === "/team/change") return answer(await reach.team.act(undefined, String(input.action), (input.input ?? {}) as WireObject));
    if (path === "/team/sso-read") return answer(await reach.sso.read());
    if (path === "/team/sso-change") return answer(await reach.sso.change(input));
    if (path === "/sets/read") return answer({ schema: "SharedSetsV1", ...await reach.sets.read() });
    if (path === "/sets/export") return answer(await reach.sets.export(String(input.name)));
    if (path === "/sets/preview") return answer(await reach.sets.preview(input.bundle));
    if (path === "/sets/import") return answer(await reach.sets.import(input.bundle, String(input.planDigest), (input.keys ?? {}) as Record<string, string>, confirmationContext));
  } catch (error) {
    if (error instanceof SharedSetRefused || error instanceof TeamRefused) return refused(error.message);
    if (error instanceof Error && path.startsWith("/devices/")) return refused(error.message);
    throw error;
  }
  return { status: 404, body: JSON.stringify({ error: "not_found" }) };
};
