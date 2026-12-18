import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { load } from "js-yaml";
import JSON5 from "json5";
import type { BrowserSetup } from "../browser/browser-setup.js";
import type { Logins } from "../logins/logins-setup.js";
import type { Connections } from "../../connections/index.js";
import { hostOf, type AgentImportItemV1, type AgentImportNamedV1, type AgentImportPreviewV1, type AgentImportResultV1 } from "../../contracts/agent-imports.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { Packages } from "../../packages/index.js";
import { fetchesUnpinned, fileSha256, parseStdioSource, scriptPin, stdioSource, UNPINNED_NOTE } from "../upstream/stdio-source.js";
import type { AgentAdapter, AgentInstallationV1 } from "./agent-adapter.js";
import { onPath } from "./adapters/agent-binary.js";
import { findModels, keyOf, type FoundModel } from "./found-models.js";
import { readOwnedFile } from "./adapters/owned-file.js";
import { keptByConnect, treeDigest } from "./package-projection.js";
import { tomlTables } from "./adapters/toml-fragment.js";

/**
 * What the owner's agents already use, offered to Connect.
 *
 * Agent files are read and never written. A secret found in one goes to the
 * owner that keeps credentials, through the same admission path as any other
 * Connection or Package, and never into a preview, a result or a log.
 */
export interface AgentImports {
  preview(): Promise<AgentImportPreviewV1>;
  apply(itemIds: readonly string[], confirmationContext: string): Promise<AgentImportResultV1>;
  /** The Browser connection setup, beside the other ways a connection arrives from the owner's Mac. */
  readonly browser?: BrowserSetup;
  /** Logins, set up the same way: a pinned program Connect fetches and adds as a connection. */
  readonly logins?: Logins;
}

interface Found {
  item: Omit<AgentImportItemV1, "agents" | "settingNames" | "status"> & { readonly agents: Set<string>; readonly settingNames: Set<string> };
  readonly env: Readonly<Record<string, string>>;
  readonly bearer?: string;
  readonly root?: string;
  readonly model?: FoundModel;
  /** Every place it was found is one project's own settings, not the person's. */
  project: boolean;
  /** What it is without its settings or file contents, as Connect matches it to what it already holds. */
  readonly key: string;
}

const ownNames = new Set(["enclavis-connect", "Enclavis Connect"]);
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const entries = (value: unknown): Array<[string, unknown]> => Object.entries(record(value) ?? {});
const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const textMap = (value: unknown): Record<string, string> => Object.fromEntries(entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
const idOf = (identity: readonly unknown[]): string => createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
/* Setting values go into an item's id only through a key this process alone holds, so an id never helps guess one. */
const SEAL = randomBytes(32);
const sealed = (value: unknown): string => createHmac("sha256", SEAL).update(JSON.stringify(value)).digest("hex");
/* An item's id also holds `pin`, what it runs with: a server's settings or a folder's files. A change
   between the list and the import is then a different item, which the import does not take. */
const pinnedId = (identity: readonly unknown[], pin: unknown): string => idOf(pin === undefined ? identity : [...identity, pin]);
const readJson = (path: string): unknown => { const text = readOwnedFile(path); if (text === undefined) return undefined; try { return JSON5.parse(text) as unknown; } catch { return undefined; } };
const readYaml = (path: string): unknown => { const text = readOwnedFile(path); if (text === undefined) return undefined; try { return load(text); } catch { return undefined; } };
const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
const FROM_PROJECT = `It comes from one project's settings and runs a program on ${HERE}, so you choose it yourself.`;

/** The address Connections would store, or nothing when it cannot be one. */
const remoteAddress = (url: string): string | undefined => {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback) || parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return undefined;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
};

/** Where each agent keeps its tool servers, each marked true when one project's settings hold it. Pi has none. */
const serversOf = (installation: AgentInstallationV1): Array<[string, unknown, boolean?]> => {
  const { agentId, configPath } = installation;
  if (agentId === "claude-code") {
    const folder = dirname(configPath);
    const held = record(readJson(join(basename(folder) === ".claude" ? dirname(folder) : folder, ".claude.json")));
    const projects = entries(held?.projects).filter(([path]) => isAbsolute(path));
    return [...entries(held?.mcpServers), ...projects.flatMap(([path, project]) => [...entries(record(project)?.mcpServers), ...entries(record(readJson(join(path, ".mcp.json")))?.mcpServers)].map(([name, value]): [string, unknown, boolean] => [name, value, true]))];
  }
  if (agentId === "codex" || agentId === "grok-build") {
    const text = readOwnedFile(configPath);
    if (text === undefined) return [];
    const tables = tomlTables(text);
    return [...tables.keys()].flatMap((table) => {
      const name = /^mcp_servers\.([^.]+)$/.exec(table)?.[1];
      return name === undefined ? [] : [[name, { ...tables.get(table), ...(tables.has(`${table}.env`) ? { env: tables.get(`${table}.env`) } : {}), ...(tables.has(`${table}.http_headers`) ? { headers: tables.get(`${table}.http_headers`) } : {}) }] as [string, unknown]];
    });
  }
  if (agentId === "cursor-cli" || agentId === "kimi-code") return entries(record(readJson(configPath))?.mcpServers);
  if (agentId === "droid") return entries(record(readJson(join(dirname(configPath), "mcp.json")))?.mcpServers);
  if (agentId === "opencode" || agentId === "kilo-code") return entries(record(readJson(configPath))?.mcp);
  if (agentId === "hermes") return entries(record(readYaml(configPath))?.mcp_servers);
  if (agentId === "openclaw") return entries(record(record(readJson(configPath))?.mcp)?.servers);
  return [];
};

/** Where each agent keeps its own Skills. Cursor's built-in `skills-cursor` folder is not the owner's. */
const skillRootsOf = ({ agentId, configPath }: AgentInstallationV1): readonly string[] =>
  ["claude-code", "codex", "hermes", "grok-build", "kimi-code", "droid", "cursor-cli"].includes(agentId) ? [join(dirname(configPath), "skills")]
    : agentId === "opencode" ? [join(dirname(configPath), "skill"), join(dirname(configPath), "skills"), join(homedir(), ".agents", "skills")]
      : agentId === "pi" ? [join(homedir(), ".agents", "skills")]
        : agentId === "kilo-code" ? [join(homedir(), ".kilo", "skills")] : [];

const serverFrom = (name: string, value: unknown): Omit<Found, "item" | "project" | "key"> & { readonly item: Omit<Found["item"], "agents" | "itemId"> & { readonly identity: readonly unknown[] } } | undefined => {
  const entry = record(value);
  if (entry === undefined || ownNames.has(name) || entry.enabled === false || entry.disabled === true) return undefined;
  const env = { ...textMap(entry.env), ...textMap(entry.environment) };
  const settingNames = new Set([...Object.keys(env), ...texts(entry.env_vars), ...(typeof entry.bearer_token_env_var === "string" ? [entry.bearer_token_env_var] : [])]);
  const line = Array.isArray(entry.command) ? texts(entry.command) : typeof entry.command === "string" ? [entry.command, ...texts(entry.args)] : [];
  const label = name.slice(0, 128);
  if (line.length > 0) {
    const [program, ...args] = line as [string, ...string[]];
    const command = isAbsolute(program) ? program : program.includes("/") ? undefined : onPath(program, process.env.PATH ?? "");
    const reason = command === undefined || !existsSync(command) ? "Connect could not find its program on this Mac. Install the program, then open Import again."
      : texts(entry.env_vars).length > 0 || typeof entry.bearer_token_env_var === "string" || Object.values(env).some((setting) => setting.includes("${")) ? "It reads settings from your shell, which Connect cannot see. Your harness still uses it as before."
        : entry.cwd !== undefined ? "It runs from its own folder, which Connect does not support yet. Your harness still uses it as before." : undefined;
    const note = reason === undefined && fetchesUnpinned(program, args) ? UNPINNED_NOTE : undefined;
    return { env, item: { kind: "server", label, transport: "stdio", command: command ?? program, args, settingNames, identity: ["stdio", command ?? program, args], ...(reason === undefined ? {} : { reason }), ...(note === undefined ? {} : { note }) } };
  }
  const url = typeof entry.url === "string" ? entry.url : typeof entry.httpUrl === "string" ? entry.httpUrl : typeof entry.serverUrl === "string" ? entry.serverUrl : undefined;
  if (url === undefined) return undefined;
  const headers = textMap(entry.headers);
  for (const header of Object.keys(headers)) settingNames.add(header);
  const authorization = Object.entries(headers).find(([header]) => header.toLowerCase() === "authorization")?.[1];
  const bearer = authorization === undefined ? undefined : /^Bearer (\S+)$/.exec(authorization)?.[1];
  const address = remoteAddress(url);
  const reason = entry.type === "sse" ? "It uses the older SSE connection, which Connect does not speak. Your harness still uses it as before."
    : address === undefined ? "Its address is not a secure web address, so Connect will not import it. Your harness still uses it as before."
      : Object.keys(headers).some((header) => header.toLowerCase() !== "authorization") || authorization !== undefined && (bearer === undefined || bearer.includes("${")) ? "It sends custom headers, which Connect cannot carry yet. Your harness still uses it as before."
        : settingNames.size > Object.keys(headers).length ? "It reads settings from your shell, which Connect cannot see. Your harness still uses it as before." : undefined;
  return { env: {}, ...(bearer === undefined ? {} : { bearer }), item: { kind: "server", label, transport: "http", url: address ?? url, settingNames, identity: ["http", address ?? url], ...(reason === undefined ? {} : { reason }) } };
};

/** One preview and one import over the same read of the agents' files. */
export const createAgentImports = ({ adapters, connections, packages, detect = adapter => adapter.detect() }: {
  readonly adapters: readonly AgentAdapter[];
  readonly connections: Connections;
  readonly packages?: Packages;
  readonly detect?: (adapter: AgentAdapter) => Promise<AgentInstallationV1 | undefined>;
}): AgentImports => {
  const discover = async (): Promise<{ readonly found: Map<string, Found>; readonly imported: ReadonlySet<string>; readonly notCovered: AgentImportPreviewV1["notCovered"] }> => {
    const found = new Map<string, Found>();
    const notCovered: Array<{ agent: string; reason: string }> = [];
    const packageSnapshot = packages === undefined ? undefined : await packages.snapshot();
    const live = packageSnapshot?.packages.filter((item) => item.lifecycleState !== "uninstalled") ?? [];
    const add = (identity: readonly unknown[], pin: unknown, agent: string, make: () => Omit<Found, "item" | "project" | "key"> & { readonly item: Omit<Found["item"], "agents" | "itemId"> }, project = false): string => {
      const itemId = pinnedId(identity, pin);
      const held = found.get(itemId);
      if (held !== undefined) { held.item.agents.add(agent); held.project &&= project; return itemId; }
      const made = make();
      found.set(itemId, { ...made, project, key: idOf(identity), item: { ...made.item, itemId, agents: new Set([agent]) } });
      return itemId;
    };
    for (const adapter of adapters) {
      const installation = await detect(adapter).catch(() => undefined);
      if (installation === undefined) continue;
      const agent = installation.displayName;
      if (installation.agentId === "pi" || installation.agentId === "deepseek-harness") notCovered.push({ agent, reason: "It keeps no tool servers Connect can read, so there is nothing to import from it." });
      for (const [name, value, project] of serversOf(installation)) {
        const server = serverFrom(name, value);
        if (server === undefined) continue;
        const { identity, ...item } = server.item;
        const settings = Object.entries(server.env).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
        const itemId = add(identity, settings.length === 0 ? undefined : sealed(settings), agent, () => ({ ...server, item }), project);
        for (const setting of item.settingNames) found.get(itemId)!.item.settingNames.add(setting);
      }
      for (const skillRoot of skillRootsOf(installation)) {
        // A copy Connect wrote and keeps is its own Skill, not one found in the harness.
        const skills = existsSync(skillRoot) ? readdirSync(skillRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !keptByConnect(join(skillRoot, entry.name)) && existsSync(join(skillRoot, entry.name, "SKILL.md"))) : [];
        for (const skill of skills) {
          const root = join(skillRoot, skill.name);
          add(["skill", root], treeDigest(root), agent, () => ({ env: {}, root, item: { kind: "skill", label: skill.name.slice(0, 128), settingNames: new Set() } }));
        }
      }
      if (installation.agentId === "claude-code") {
        const plugins = entries(record(readJson(join(dirname(installation.configPath), "plugins", "installed_plugins.json")))?.plugins);
        for (const [name, installs] of plugins) {
          const root = Array.isArray(installs) ? record(installs[0])?.installPath : undefined;
          if (typeof root === "string" && isAbsolute(root) && existsSync(root)) add(["plugin", root], treeDigest(root), agent, () => ({ env: {}, root, item: { kind: "plugin", label: name.split("@")[0]!.slice(0, 128), settingNames: new Set() } }));
        }
      }
    }
    for (const model of await findModels()) {
      const itemId = idOf(["model", model.provider]);
      found.set(itemId, { env: {}, model, project: false, key: itemId, item: { itemId, kind: "model", label: model.label, url: model.endpoint, agents: new Set(), settingNames: new Set(model.keyName === undefined ? [] : [model.keyName]), ...(model.models.length ? { models: model.models } : {}), ...(model.keyName === undefined ? {} : { askFirst: true as const }) } });
    }
    const snapshot = await connections.snapshot({ authorityId: "local" });
    const imported = new Set<string>();
    for (const model of snapshot.models) imported.add(idOf(["model", model.provider]));
    for (const source of snapshot.toolSources) {
      const address = source.detail?.source;
      if (address === undefined || source.protocol !== "mcp") continue;
      const stdio = parseStdioSource(address);
      imported.add(idOf(stdio === undefined ? ["http", address] : ["stdio", stdio.command, stdio.args]));
    }
    for (const item of live) if (item.source?.locator.startsWith("file://") === true) { const root = item.source.locator.slice("file://".length); imported.add(idOf(["skill", root])); imported.add(idOf(["plugin", root])); }
    return { found, imported, notCovered };
  };
  const shown = (found: Found, imported: ReadonlySet<string>): AgentImportItemV1 => {
    const { agents, settingNames, ...item } = found.item;
    const status = item.reason !== undefined ? "unsupported" : imported.has(found.key) ? "imported" : "new";
    // A source with no key is a server on this computer: whatever answers at its address gets the prompts.
    const heldBack = status !== "new" ? undefined : found.project ? FROM_PROJECT
      : found.model !== undefined && found.model.keyName === undefined ? `Whatever answers at ${hostOf(found.model.endpoint)} on ${HERE} gets your prompts, so you choose it yourself.` : undefined;
    return { ...item, agents: [...agents].sort(), settingNames: [...settingNames].sort(), status, ...(heldBack === undefined ? {} : { heldBack }) };
  };
  return {
    preview: async () => {
      const { found, imported, notCovered } = await discover();
      return { schema: "AgentImportPreviewV1", items: [...found.values()].map((item) => shown(item, imported)).sort((left, right) => left.kind.localeCompare(right.kind) || left.label.localeCompare(right.label)), notCovered };
    },
    apply: async (itemIds, confirmationContext) => {
      const { found, imported } = await discover();
      const result = { imported: [] as AgentImportNamedV1[], skipped: [] as AgentImportNamedV1[], failed: [] as Array<AgentImportNamedV1 & { reason: string }> };
      const confirm = (plan: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() });
      for (const itemId of new Set(itemIds)) {
        const candidate = found.get(itemId);
        // An id this read does not hold was listed before its item changed or Connect restarted.
        if (candidate === undefined) { result.failed.push({ itemId, label: "An item Connect listed", reason: "source_changed" }); continue; }
        const { item } = candidate;
        const named = { itemId, label: item.label };
        if (shown(candidate, imported).status !== "new") { result.skipped.push(named); continue; }
        // An import applies each plan the moment it prepares it, so no sheet stays open to be replaced: these plans take no session.
        try {
          if (candidate.model !== undefined) {
            const { model } = candidate;
            const key = keyOf(model);
            if (model.keyName !== undefined && key === undefined) { result.failed.push({ ...named, reason: `${model.keyName} is no longer set where Connect runs. Add the key by hand instead.` }); continue; }
            const plan = await connections.prepare({ kind: "add_model", authorityId: "local", provider: model.provider, endpoint: model.endpoint, label: model.label, ...(model.wireProfile === undefined ? {} : { wireProfile: model.wireProfile }), credential: key === undefined ? { kind: "none" } : { kind: "api_key", value: key } }, undefined);
            if (plan.status !== "ready") { result.failed.push({ ...named, reason: plan.reason }); continue; }
            const applied = await connections.apply(plan.planId, confirm(plan));
            if (applied.status === "applied") result.imported.push(named); else result.failed.push({ ...named, reason: "reason" in applied ? String(applied.reason) : applied.status });
            continue;
          }
          if (item.kind === "server") {
            const script = item.transport === "stdio" ? await scriptPin(item.args ?? []) : undefined;
            const source = item.transport === "stdio" ? stdioSource({ command: item.command!, args: item.args ?? [], sha256: await fileSha256(item.command!), ...(script === undefined ? {} : { script }) }) : item.url!;
            const secret = item.transport === "stdio" ? (Object.keys(candidate.env).length === 0 ? undefined : JSON.stringify(candidate.env)) : candidate.bearer;
            const plan = await connections.prepare({ kind: "add_tool_source", authorityId: "local", protocol: "mcp", source, label: item.label, credential: secret === undefined ? { kind: "none" } : { kind: "api_key", value: secret } }, undefined);
            if (plan.status !== "ready") { result.failed.push({ ...named, reason: plan.reason }); continue; }
            const applied = await connections.apply(plan.planId, confirm(plan));
            if (applied.status === "applied") result.imported.push(named); else result.failed.push({ ...named, reason: "reason" in applied ? String(applied.reason) : applied.status });
            continue;
          }
          if (packages === undefined) { result.failed.push({ ...named, reason: "packages_unavailable" }); continue; }
          const locator = `file://${candidate.root!}`;
          const plan = await packages.prepare({ kind: "install", source: item.kind === "skill" ? { kind: "local_directory", rootPath: candidate.root!, locator } : { kind: "claude_plugin_directory", rootPath: candidate.root!, locator }, label: item.label, license: "unknown", desiredState: "enabled" }, undefined);
          if (plan.status !== "ready") { result.failed.push({ ...named, reason: plan.reason }); continue; }
          // The plan copied the folder as it is now, so a folder that changed since the list is left.
          if (pinnedId([item.kind, candidate.root!], treeDigest(candidate.root!)) !== itemId) { result.failed.push({ ...named, reason: "Its files changed after Connect listed it. Open Import again to see it as it is now." }); continue; }
          const applied = await packages.apply(plan.planId, confirm(plan));
          if (applied.status === "applied") result.imported.push(named); else result.failed.push({ ...named, reason: applied.status === "rejected" ? applied.reason : "apply_failed" });
        } catch (error) {
          result.failed.push({ ...named, reason: error instanceof Error ? error.message : "import_failed" });
        }
      }
      return { schema: "AgentImportResultV1", ...result };
    },
  };
};
