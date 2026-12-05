/*
 * Shared sets: a signed bundle of what one person set up, with no secret in it, that another
 * person imports after reading a plan. Each existing owner does its own part: connections are
 * signed in with the importer's own key, built tools arrive as proposals, skills arrive turned off.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import type { Connections } from "../../connections/index.js";
import type { BuiltToolPlacementV1 } from "../../contracts/built-tool-types.js";
import { defaultToolkitId, financialToolkitId, type ModelRoutePolicyV1, type ModelWireProfile, type ToolkitCapabilityV1, type ToolkitPolicyActionV1, type ToolkitSelectorV1, type ToolProtocolV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { Packages } from "../../packages/index.js";
import type { Toolkits } from "../../toolkits/index.js";
import { canonicalJson } from "../canonical-json.js";
import { listBuiltTools, saveBuiltToolProposal } from "../persistence/built-tool-store.js";
import { listModelConnections } from "../persistence/model-connection-store.js";
import { listCurrentModelRoutes } from "../persistence/model-route-store.js";
import { findPackageRevision, listPackageInstallations, listPackageRevisionFiles } from "../persistence/package-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { derive } from "./link.js";

interface SetToolSource { readonly ref: string; readonly protocol: ToolProtocolV1; readonly source: string; readonly label: string; readonly needsKey: boolean }
interface SetModelConnection { readonly ref: string; readonly provider: string; readonly endpoint: string; readonly label: string; readonly modelKey?: string; readonly wireProfile: ModelWireProfile; readonly needsKey: boolean }
interface SetBuiltTool { readonly name: string; readonly version: number; readonly description: string; readonly inputSchema: string; readonly source: string; readonly hosts: readonly string[]; readonly class: "read" | "write"; readonly files: Readonly<Record<string, string>>; readonly connections: readonly { readonly alias: string; readonly ref: string; readonly placement: BuiltToolPlacementV1 }[] }
interface SetSkill { readonly name: string; readonly description: string; readonly files: Readonly<Record<string, string>> }
interface SetToolkitRule { readonly ruleId: string; readonly position: number; readonly action: ToolkitPolicyActionV1; readonly selector: Omit<ToolkitSelectorV1, "connectionId"> & { readonly connectionRef?: string } }
interface SetToolkit { readonly slug: string; readonly label: string; readonly defaultAction: ToolkitPolicyActionV1; readonly capabilities: readonly ToolkitCapabilityV1[]; readonly rules: readonly SetToolkitRule[] }
interface SetRoute { readonly label: string; readonly modelId: string; readonly targets: readonly { readonly ref: string; readonly upstreamModelId: string }[]; readonly policy: ModelRoutePolicyV1 }
interface SetItems { readonly toolSources: readonly SetToolSource[]; readonly modelConnections: readonly SetModelConnection[]; readonly builtTools: readonly SetBuiltTool[]; readonly skills: readonly SetSkill[]; readonly toolkits: readonly SetToolkit[]; readonly routes: readonly SetRoute[] }
/** A set signed after the owner changed keys names the first key and each signed handover from it, so importers can follow. */
interface Handover { readonly owner: string; readonly signature: string }
export interface SharedSetV1 { readonly schema: "ConnectSharedSetV1"; readonly setId: string; readonly name: string; readonly revision: number; readonly owner: string; readonly firstOwner?: string; readonly handovers?: readonly Handover[]; readonly createdAt: string; readonly items: SetItems; readonly signature: string }

type Kind = keyof SetItems;
const kinds: readonly Kind[] = ["toolSources", "modelConnections", "builtTools", "skills", "toolkits", "routes"];
const keyOf: Record<Kind, (item: never) => string> = {
  toolSources: (item: SetToolSource) => item.ref, modelConnections: (item: SetModelConnection) => item.ref, builtTools: (item: SetBuiltTool) => item.name,
  skills: (item: SetSkill) => item.name, toolkits: (item: SetToolkit) => item.slug, routes: (item: SetRoute) => item.label,
};
const labelOf = (kind: Kind, item: never): string => kind === "toolSources" || kind === "modelConnections" || kind === "toolkits" || kind === "routes" ? (item as { label: string }).label : (item as { name: string }).name;

export class SharedSetRefused extends Error {}
const refuse = (text: string): never => { throw new SharedSetRefused(text); };
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const maximumBytes = 1_048_576;
const skillName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const safePath = (path: string): boolean => path.length > 0 && path.length <= 512 && !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/* The owner key is an Ed25519 key derived from the one reach root, so it lives and dies with that keychain entry. */
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const ownerKeyOf = (root: Buffer, generation = 1): { readonly privateKey: KeyObject; readonly owner: string } => {
  const privateKey = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, derive(root, generation === 1 ? "enclavis shared sets owner" : `enclavis shared sets owner ${generation}`)]), format: "der", type: "pkcs8" });
  return { privateKey, owner: String(createPublicKey(privateKey).export({ format: "jwk" }).x) };
};
/** The owner key as a person compares it: 16 hex digits in groups of four. */
export const fingerprintOf = (owner: string): string => sha(Buffer.from(owner, "base64url")).slice(0, 16).match(/.{4}/g)!.join(" ");
const signedPart = (bundle: Omit<SharedSetV1, "signature">): Buffer => Buffer.from(canonicalJson({ schema: bundle.schema, setId: bundle.setId, name: bundle.name, revision: bundle.revision, owner: bundle.owner, ...(bundle.handovers === undefined ? {} : { firstOwner: bundle.firstOwner, handovers: bundle.handovers }), createdAt: bundle.createdAt, items: bundle.items }) ?? refuse("This set cannot be written."));
const handoverText = (from: string, to: string): Buffer => Buffer.from(`enclavis shared sets handover ${from} ${to}`);
const signedBy = (owner: string, data: Buffer, signature: string): boolean => {
  try { return verify(null, data, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: owner }, format: "jwk" }), Buffer.from(signature, "base64url")); } catch { return false; }
};
const ownerKey = /^[A-Za-z0-9_-]{43}$/;

/** A tool source address with any user name, password or query taken out, since a key can hide there. */
const withoutSecrets = (source: string): string => {
  if (!/^https?:\/\//.test(source)) return source;
  try { const url = new URL(source); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString(); } catch { return source; }
};
const toolRef = (protocol: string, source: string): string => `tool-${sha(`${protocol} ${source}`).slice(0, 16)}`;
const modelRef = (provider: string, endpoint: string, modelKey: string | undefined): string => `model-${sha(`${provider} ${endpoint} ${modelKey ?? ""}`).slice(0, 16)}`;

/** Checks the signature and the shape a bundle must have before anything reads it further. */
export const verifySharedSet = (value: unknown): SharedSetV1 => {
  const bundle = value as SharedSetV1;
  const ok = typeof value === "object" && value !== null && bundle.schema === "ConnectSharedSetV1" && typeof bundle.setId === "string" && /^[0-9a-f]{32}$/.test(bundle.setId)
    && typeof bundle.name === "string" && bundle.name.length >= 1 && bundle.name.length <= 120 && Number.isSafeInteger(bundle.revision) && bundle.revision >= 1
    && typeof bundle.owner === "string" && ownerKey.test(bundle.owner) && typeof bundle.signature === "string" && typeof bundle.createdAt === "string"
    && (bundle.handovers === undefined ? bundle.firstOwner === undefined : typeof bundle.firstOwner === "string" && ownerKey.test(bundle.firstOwner) && Array.isArray(bundle.handovers) && bundle.handovers.length > 0 && bundle.handovers.every((step) => typeof step === "object" && step !== null && typeof step.owner === "string" && ownerKey.test(step.owner) && typeof step.signature === "string"))
    && typeof bundle.items === "object" && bundle.items !== null && kinds.every((kind) => Array.isArray(bundle.items[kind]) && bundle.items[kind].every((item) => typeof item === "object" && item !== null));
  if (!ok) refuse("This is not a shared set.");
  if (!signedBy(bundle.owner, signedPart(bundle), bundle.signature)) refuse("This set was changed after its owner signed it. It was not imported.");
  // Each key change is signed by the key before it, from the first key to the one that signed the set.
  let previous = bundle.firstOwner ?? bundle.owner;
  for (const step of bundle.handovers ?? []) {
    if (!signedBy(previous, handoverText(previous, step.owner), step.signature)) refuse("The owner's key change in this set was not signed by the key before it. It was not imported.");
    previous = step.owner;
  }
  if (previous !== bundle.owner) refuse("The owner's key change in this set was not signed by the key before it. It was not imported.");
  if (bundle.setId !== sha(`${bundle.firstOwner ?? bundle.owner} ${bundle.name}`).slice(0, 32)) refuse("This set was changed after its owner signed it. It was not imported.");
  for (const skill of bundle.items.skills) if (typeof skill.name !== "string" || !skillName.test(skill.name) || typeof skill.files !== "object" || skill.files === null || !Object.keys(skill.files).every(safePath) || !Object.values(skill.files).every((bytes) => typeof bytes === "string")) refuse("A skill in this set has a file Connect will not write.");
  for (const tool of bundle.items.builtTools) if (typeof tool.name !== "string" || typeof tool.source !== "string" || !Array.isArray(tool.connections) || !Array.isArray(tool.hosts)) refuse("A built tool in this set is not complete.");
  return bundle;
};

interface Imported { readonly setId: string; readonly owner: string; readonly revision: number; readonly bundle: SharedSetV1; readonly importedAt: string }
const importedSet = (db: DatabaseSync, setId: string): Imported | undefined => {
  const row = db.prepare("SELECT set_id, owner_key, revision, bundle_json, imported_at FROM imported_sets WHERE set_id = ?").get(setId) as { set_id: string; owner_key: string; revision: number; bundle_json: string; imported_at: string } | undefined;
  return row === undefined ? undefined : { setId: row.set_id, owner: row.owner_key, revision: Number(row.revision), bundle: JSON.parse(row.bundle_json) as SharedSetV1, importedAt: row.imported_at };
};

export interface SharedSetPlanV1 {
  readonly schema: "SharedSetPlanV1";
  readonly setId: string; readonly name: string; readonly revision: number; readonly owner: string; readonly previousRevision: number | undefined;
  /** Said when the owner moved to a new key since the last import, with a handover the old key signed. */
  readonly keyChange: string | undefined;
  /** What differs from the last import of this set. A first import lists everything as added. */
  readonly difference: { readonly [kind: string]: { readonly added: readonly string[]; readonly changed: readonly string[]; readonly removed: readonly string[]; readonly same: readonly string[] } };
  /** Each step the import takes, in plain words, and the ones that wait for the person. */
  readonly steps: readonly { readonly kind: Kind; readonly key: string; readonly label: string; readonly does: "connected already" | "added with no key" | "sign in with your own key" | "saved as a proposal, not live" | "added turned off" | "created" | "updated" | "no change" | "shown only" }[];
  readonly planDigest: string;
}

export interface SharedSets {
  /** A new owner key, with a handover the current key signs, so sets signed from now on still import over earlier ones. */
  rotateOwner(): Promise<{ readonly owner: string; readonly previous: string }>;
  /** owner is the fingerprint a person reads aloud; ownerKey is the current key a team owner trusts. */
  read(): Promise<{ readonly owner: string; readonly ownerKey: string; readonly imported: readonly { readonly setId: string; readonly name: string; readonly revision: number; readonly owner: string; readonly importedAt: string }[] }>;
  export(name: string): Promise<SharedSetV1>;
  preview(bundle: unknown): Promise<SharedSetPlanV1>;
  import(bundle: unknown, planDigest: string, keys: Readonly<Record<string, string>>, confirmationContext: string): Promise<{ readonly schema: "SharedSetImportV1"; readonly done: readonly string[]; readonly waiting: readonly string[]; readonly failed: readonly string[] }>;
}

export interface SharedSetsOptions { readonly database: DatabaseSync; readonly root: () => Promise<Buffer>; readonly connections: Connections; readonly packages: Packages | undefined; readonly toolkits: Toolkits; readonly dataDirectory: string }

export const createSharedSets = ({ database, root, connections, packages, toolkits, dataDirectory }: SharedSetsOptions): SharedSets => {
  const localTool = (item: SetToolSource) => listToolConnections(database).find((row) => row.protocol === item.protocol && withoutSecrets(row.source) === item.source && row.lifecycleState !== "disconnected");
  const localModel = (item: SetModelConnection) => listModelConnections(database).find((row) => modelRef(row.provider, row.endpoint, row.modelKey) === item.ref && row.lifecycleState !== "disconnected");
  const setRoot = (setId: string): string => join(dataDirectory, "shared-sets", setId);
  const skillPackage = (setId: string, name: string) => listPackageInstallations(database).find((installation) => {
    const revision = findPackageRevision(database, installation.packageId, installation.currentRevision ?? installation.revision);
    return revision !== undefined && revision.sourceLocator.startsWith(`file://${setRoot(setId)}/`) && revision.manifest.contributions.some((contribution) => contribution.kind === "skill" && contribution.name === name);
  });
  const connectionFor = (bundle: SharedSetV1, ref: string): string | undefined => { const item = bundle.items.toolSources.find((source) => source.ref === ref); return item === undefined ? undefined : localTool(item)?.connectionId; };
  const linkedOf = (bundle: SharedSetV1, tool: SetBuiltTool) => tool.connections.flatMap((link) => { const connectionId = connectionFor(bundle, link.ref); return connectionId === undefined ? [] : [{ alias: link.alias, connectionId, placement: link.placement }]; });
  /** An unchanged built tool that is already live or waiting here is not proposed again. */
  const heldTool = (bundle: SharedSetV1, tool: SetBuiltTool): boolean => {
    const shape = (value: Pick<SetBuiltTool, "description" | "inputSchema" | "source" | "hosts" | "class" | "files"> & { readonly connections: unknown }) => canonicalJson({ description: value.description, inputSchema: value.inputSchema, source: value.source, hosts: value.hosts, class: value.class, files: value.files, connections: value.connections });
    const wanted = shape({ ...tool, connections: linkedOf(bundle, tool) });
    return listBuiltTools(database).some((local) => local.name === tool.name && (local.status === "live" || local.status === "proposed") && shape(local) === wanted);
  };

  const plan = async (value: unknown): Promise<{ readonly bundle: SharedSetV1; readonly plan: SharedSetPlanV1 }> => {
    const bundle = verifySharedSet(value);
    const before = importedSet(database, bundle.setId);
    if (before !== undefined && before.owner !== bundle.owner && bundle.firstOwner !== before.owner && !(bundle.handovers ?? []).some((step) => step.owner === before.owner)) refuse("This set was signed by a different owner than the one you imported before. It was not imported.");
    if (before !== undefined && bundle.revision < before.revision) refuse("This set is older than the one you imported before.");
    const difference: Record<string, { added: string[]; changed: string[]; removed: string[]; same: string[] }> = {};
    for (const kind of kinds) {
      const old = new Map((before?.bundle.items[kind] ?? []).map((item) => [keyOf[kind](item as never), item]));
      const entry = { added: [] as string[], changed: [] as string[], removed: [] as string[], same: [] as string[] };
      for (const item of bundle.items[kind]) {
        const previous = old.get(keyOf[kind](item as never));
        old.delete(keyOf[kind](item as never));
        (previous === undefined ? entry.added : canonicalJson(previous) === canonicalJson(item) ? entry.same : entry.changed).push(labelOf(kind, item as never));
      }
      for (const item of old.values()) entry.removed.push(labelOf(kind, item as never));
      difference[kind] = entry;
    }
    const kits = (await toolkits.snapshot({})).toolkits;
    const steps: SharedSetPlanV1["steps"][number][] = [
      ...bundle.items.toolSources.map((item) => ({ kind: "toolSources" as const, key: item.ref, label: item.label, does: localTool(item) !== undefined ? "connected already" as const : item.needsKey ? "sign in with your own key" as const : "added with no key" as const })),
      ...bundle.items.modelConnections.map((item) => ({ kind: "modelConnections" as const, key: item.ref, label: item.label, does: localModel(item) !== undefined ? "connected already" as const : item.needsKey ? "sign in with your own key" as const : "added with no key" as const })),
      ...bundle.items.builtTools.map((item) => ({ kind: "builtTools" as const, key: item.name, label: item.name, does: heldTool(bundle, item) ? "no change" as const : "saved as a proposal, not live" as const })),
      ...bundle.items.skills.map((item) => ({ kind: "skills" as const, key: item.name, label: item.name, does: skillPackage(bundle.setId, item.name) === undefined ? "added turned off" as const : difference.skills.same.includes(item.name) ? "no change" as const : "updated" as const })),
      ...bundle.items.toolkits.map((item) => ({ kind: "toolkits" as const, key: item.slug, label: item.label, does: kits.some((kit) => kit.slug === item.slug) ? "updated" as const : "created" as const })),
      ...bundle.items.routes.map((item) => ({ kind: "routes" as const, key: item.label, label: item.label, does: "shown only" as const })),
    ];
    const unsigned = { schema: "SharedSetPlanV1" as const, setId: bundle.setId, name: bundle.name, revision: bundle.revision, owner: fingerprintOf(bundle.owner), previousRevision: before?.revision, keyChange: before !== undefined && before.owner !== bundle.owner ? `The owner moved from the key ${fingerprintOf(before.owner)} to ${fingerprintOf(bundle.owner)}, and the old key signed the change.` : undefined, difference, steps };
    return { bundle, plan: { ...unsigned, planDigest: sha(`${bundle.signature} ${canonicalJson(unsigned)}`) } };
  };

  const handovers = (): Handover[] => database.prepare("SELECT owner_key AS owner, handover AS signature FROM set_owner_keys ORDER BY generation").all() as unknown as Handover[];
  const generation = (): number => Number((database.prepare("SELECT MAX(generation) AS latest FROM set_owner_keys").get() as { latest: number | null }).latest ?? 1);
  const current = (secret: Buffer) => ownerKeyOf(secret, generation());

  return {
    rotateOwner: async () => {
      const secret = await root();
      const before = current(secret);
      const next = generation() + 1;
      const after = ownerKeyOf(secret, next);
      database.prepare("INSERT INTO set_owner_keys (generation, owner_key, handover, created_at) VALUES (?, ?, ?, ?)").run(next, after.owner, sign(null, handoverText(before.owner, after.owner), before.privateKey).toString("base64url"), new Date().toISOString());
      return { owner: fingerprintOf(after.owner), previous: fingerprintOf(before.owner) };
    },
    read: async () => ({
      ...await root().then((secret) => { const { owner } = current(secret); return { owner: fingerprintOf(owner), ownerKey: owner }; }),
      imported: (database.prepare("SELECT set_id FROM imported_sets ORDER BY imported_at").all() as { set_id: string }[]).map((row) => importedSet(database, row.set_id)!).map((set) => ({ setId: set.setId, name: set.bundle.name, revision: set.revision, owner: fingerprintOf(set.owner), importedAt: set.importedAt })),
    }),

    export: async (name) => {
      const secret = await root();
      const { privateKey, owner } = current(secret);
      const steps = handovers();
      const firstOwner = ownerKeyOf(secret).owner;
      const tools = listToolConnections(database).filter((row) => row.protocol !== "executable" && !row.source.startsWith("connect://") && (row.lifecycleState === "connected" || row.lifecycleState === "disabled"));
      const refs = new Map(tools.map((row) => [row.connectionId, toolRef(row.protocol, withoutSecrets(row.source))]));
      const models = listModelConnections(database).filter((row) => row.lifecycleState === "connected" || row.lifecycleState === "disabled");
      const modelRefs = new Map(models.map((row) => [row.connectionId, modelRef(row.provider, row.endpoint, row.modelKey)]));
      const skills: SetSkill[] = [];
      for (const installation of listPackageInstallations(database).filter((row) => row.lifecycleState === "enabled" || row.lifecycleState === "disabled")) {
        const shared = installation.currentRevision ?? installation.revision;
        const revision = findPackageRevision(database, installation.packageId, shared);
        for (const contribution of revision?.manifest.contributions ?? []) {
          if (contribution.kind !== "skill") continue;
          const files = listPackageRevisionFiles(database, installation.packageId, shared, contribution.contributionId);
          skills.push({ name: contribution.name, description: contribution.description, files: Object.fromEntries(files.map((file) => [file.path, file.bytes.toString("base64")])) });
        }
      }
      const items: SetItems = {
        toolSources: tools.map((row) => ({ ref: refs.get(row.connectionId)!, protocol: row.protocol, source: withoutSecrets(row.source), label: row.label, needsKey: row.credentialKind !== "none" })),
        modelConnections: models.map((row) => ({ ref: modelRefs.get(row.connectionId)!, provider: row.provider, endpoint: row.endpoint, label: row.label, ...(row.modelKey === undefined ? {} : { modelKey: row.modelKey }), wireProfile: row.wireProfile, needsKey: row.credentialKind !== "none" })),
        builtTools: listBuiltTools(database).filter((tool) => tool.status === "live").map((tool) => ({ name: tool.name, version: tool.version, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, hosts: tool.hosts, class: tool.class, files: tool.files, connections: tool.connections.flatMap((link) => refs.has(link.connectionId) ? [{ alias: link.alias, ref: refs.get(link.connectionId)!, placement: link.placement }] : []) })),
        skills,
        toolkits: (await toolkits.snapshot({})).toolkits.filter((kit) => kit.toolkitId !== defaultToolkitId && kit.toolkitId !== financialToolkitId).map((kit) => ({
          slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities,
          rules: kit.rules.flatMap(({ ruleId, position, action, selector: { connectionId, ...selector } }) => connectionId === undefined ? [{ ruleId, position, action, selector }] : refs.has(connectionId) ? [{ ruleId, position, action, selector: { ...selector, connectionRef: refs.get(connectionId)! } }] : []),
        })),
        routes: listCurrentModelRoutes(database).filter((route) => route.lifecycleState === "active").map((route) => ({ label: route.label, modelId: route.modelId, policy: route.policy, targets: route.targets.flatMap((target) => modelRefs.has(target.connectionId) ? [{ ref: modelRefs.get(target.connectionId)!, upstreamModelId: target.upstreamModelId }] : []) })),
      };
      const unsigned = { schema: "ConnectSharedSetV1" as const, setId: sha(`${firstOwner} ${name}`).slice(0, 32), name, revision: Date.now(), owner, ...(steps.length === 0 ? {} : { firstOwner, handovers: steps }), createdAt: new Date().toISOString(), items };
      const bundle: SharedSetV1 = { ...unsigned, signature: sign(null, signedPart(unsigned), privateKey).toString("base64url") };
      if (Buffer.byteLength(JSON.stringify(bundle)) > maximumBytes) refuse("This set is larger than 1 MB. Leave some built tools or skills out.");
      return bundle;
    },

    preview: async (value) => (await plan(value)).plan,

    import: async (value, planDigest, keys, confirmationContext) => {
      const { bundle, plan: planned } = await plan(value);
      if (planned.planDigest !== planDigest) refuse("What this set would change is different now. Look at the plan again.");
      const done: string[] = [];
      const waiting: string[] = [];
      const failed: string[] = [];
      const confirm = (ready: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: ready.planId, planDigest: ready.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() });
      const at = new Date().toISOString();

      // Connections first, each with the importer's own key or none, so the rest can point at them.
      for (const item of [...bundle.items.toolSources, ...bundle.items.modelConnections]) {
        const isTool = "protocol" in item;
        if ((isTool ? localTool(item) : localModel(item)) !== undefined) continue;
        const key = keys[item.ref];
        if (item.needsKey && key === undefined) { waiting.push(`Sign in to ${item.label} with your own key.`); continue; }
        const credential = key === undefined ? { kind: "none" as const } : { kind: "api_key" as const, value: key };
        const ready = await connections.prepare(isTool ? { kind: "add_tool_source", authorityId: "local", protocol: item.protocol, source: item.source, label: item.label, credential } : { kind: "add_model", authorityId: "local", provider: item.provider, endpoint: item.endpoint, label: item.label, ...(item.modelKey === undefined ? {} : { modelKey: item.modelKey }), wireProfile: item.wireProfile, credential }, undefined);
        const applied = ready.status === "ready" ? await connections.apply(ready.planId, confirm(ready)) : undefined;
        if (applied?.status === "applied") done.push(`Added ${item.label}.`); else failed.push(`${item.label} was not added.`);
      }

      // A built tool waits as a proposal, so nothing from the set runs until the person makes it live.
      for (const tool of bundle.items.builtTools) {
        if (heldTool(bundle, tool)) continue;
        const linked = linkedOf(bundle, tool);
        try {
          saveBuiltToolProposal(database, { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, source: tool.source, hosts: tool.hosts, connections: linked, class: tool.class, proposerAgent: "owner", files: tool.files, message: `From the shared set ${bundle.name}, signed by ${fingerprintOf(bundle.owner)}.` }, at);
          done.push(`${tool.name} waits for you to make it live.`);
          if (linked.length < tool.connections.length) waiting.push(`${tool.name} uses a connection you have not signed in to yet. Import the set again after you sign in.`);
        } catch { failed.push(`${tool.name} was not saved.`); }
      }

      // A skill goes through the packages owner, turned off; an update replaces the copy an earlier import added and keeps it on or off.
      for (const skill of bundle.items.skills) {
        const existing = skillPackage(bundle.setId, skill.name);
        if (existing !== undefined && planned.difference.skills.same.includes(skill.name)) continue;
        if (packages === undefined) { failed.push(`${skill.name} was not added.`); continue; }
        const folder = join(setRoot(bundle.setId), String(bundle.revision), skill.name);
        for (const [path, bytes] of Object.entries(skill.files)) { const file = join(folder, path); mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, Buffer.from(bytes, "base64")); }
        const source = { kind: "local_directory" as const, rootPath: folder, locator: `file://${folder}` };
        const ready = await packages.prepare(existing === undefined ? { kind: "install", source, label: skill.name, license: "unknown", desiredState: "disabled" } : { kind: "update", packageId: existing.packageId, revision: existing.currentRevision ?? existing.revision, source, label: skill.name, license: "unknown" }, undefined);
        const applied = ready.status === "ready" ? await packages.apply(ready.planId, confirm(ready)) : undefined;
        if (applied?.status === "applied") done.push(existing === undefined ? `${skill.name} was added turned off.` : `${skill.name} was updated and kept on or off as you left it.`); else failed.push(`${skill.name} was not added.`);
      }

      for (const kit of bundle.items.toolkits) {
        const rules = kit.rules.flatMap(({ selector: { connectionRef, ...selector }, ...rule }) => {
          if (connectionRef === undefined) return [{ ...rule, selector: { ...selector, schema: "ToolkitSelectorV1" as const } }];
          const connectionId = connectionFor(bundle, connectionRef);
          return connectionId === undefined ? [] : [{ ...rule, selector: { ...selector, schema: "ToolkitSelectorV1" as const, connectionId } }];
        });
        const current = (await toolkits.snapshot({})).toolkits.find((item) => item.slug === kit.slug);
        const body = { slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities, rules };
        const ready = await toolkits.prepare(current === undefined ? { kind: "create", ...body } : { kind: "update", toolkitId: current.toolkitId, generation: current.generation, ...body }, undefined);
        const applied = ready.status === "ready" ? await toolkits.apply(ready.planId, confirm(ready)) : undefined;
        if (applied?.status === "applied") done.push(`The Toolkit ${kit.label} was ${current === undefined ? "created" : "updated"}.`); else failed.push(`The Toolkit ${kit.label} was not saved.`);
        if (rules.length < kit.rules.length) waiting.push(`Some rules of ${kit.label} name a connection you have not signed in to yet. Import the set again after you sign in.`);
      }
      // ponytail: routes are shown, not made; add them here once the routes owner takes a plan from a set.
      for (const route of bundle.items.routes) waiting.push(`Add the route ${route.label} yourself if you want it.`);

      database.prepare("INSERT INTO imported_sets (set_id, owner_key, revision, bundle_json, imported_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (set_id) DO UPDATE SET owner_key = excluded.owner_key, revision = excluded.revision, bundle_json = excluded.bundle_json, imported_at = excluded.imported_at")
        .run(bundle.setId, bundle.owner, bundle.revision, JSON.stringify(bundle), at);
      return { schema: "SharedSetImportV1", done, waiting, failed };
    },
  };
};
