import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolProposalRequestV1, BuiltToolV1 } from "../contracts/built-tool-types.js";
import { TRUST, trustAmount } from "../internal/trust/trust-settings.js";
import { isBuiltToolsConnection, listBuiltTools, needsOf, toolActions } from "../internal/persistence/built-tool-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { mayCall } from "./tool-events.js";
import { toolPath } from "./tool-path.js";
import { connectVersion } from "../internal/host/runtime-identity.js";
import { packagesOf, type StoredPackageV1 } from "../internal/persistence/npm-package-store.js";
import { packageEntry } from "./built-tool-packages.js";

/**
 * A built tool is a folder. main.js is its source and runs as the tool; any
 * other .js or .ts file is a module the source loads with use("lib/x.js").
 * The source and its modules may be TypeScript: the runtime takes the types
 * out of the whole program with TypeScript's own transpiler, which needs no
 * WebAssembly, so it works in the daemon under --jitless. operations.json names its actions,
 * each called by its own path; needs.json names the services the person
 * connects for it; any other file is data that use returns as
 * text, or parsed for .json; skills/*.md
 * are guidance for harnesses; migrations/*.sql shape the tool's own data and
 * ui/ is its screen. Neither is part of the program. How many files and how much text it may hold
 * is the Trust page's choice, for the harness that saves it.
 */
export const ENTRY = "main.js";
const pathPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}(\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}){0,7}$/;
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
/** main.js alone may hold 8 MiB, the most the store keeps for a source. */
const MAIN_MOST = 8 * 1024 * 1024;

/** The whole folder of one version, main.js first. */
export const folderOf = (tool: Pick<BuiltToolV1, "source" | "files">): Readonly<Record<string, string>> => ({ [ENTRY]: tool.source, ...tool.files });

/** The skills a tool carries, by name: skills/reply.md is reply. */
export const skillsOf = (tool: Pick<BuiltToolV1, "files">): readonly { readonly name: string; readonly path: string; readonly text: string }[] =>
  Object.entries(tool.files).filter(([path]) => /^skills\/[^/]+\.md$/.test(path)).map(([path, text]) => ({ name: path.slice(7, -3), path, text }));

/** The skills of the live tools this harness may call, named tool/skill, with the text only when asked by name or `withText`. */
export const toolSkills = (database: DatabaseSync, attachmentId: string, name?: string, withText = false) =>
  listBuiltTools(database).filter((tool) => tool.status === "live" && mayCall(database, attachmentId, tool)).flatMap((tool) => skillsOf(tool).map((skill) => ({
    name: `${tool.name}/${skill.name}`, tool: tool.name, version: tool.version, ...(withText || name === `${tool.name}/${skill.name}` ? { guidance: skill.text } : {}),
  })));

/** The live tools this harness may call that have a screen, ui/index.html, with their ui/ files when asked by name. */
export const toolScreens = (database: DatabaseSync, attachmentId: string, name?: string) => {
  const connection = listToolConnections(database).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
  return connection === undefined ? [] : listBuiltTools(database).filter((tool) => tool.status === "live" && tool.files["ui/index.html"] !== undefined && (name === undefined || tool.name === name) && mayCall(database, attachmentId, tool)).map((tool) => ({
    name: tool.name, connectionId: connection.connectionId, path: toolPath({ sourceLabel: connection.label, address: { operationKey: tool.name } }),
    ...(name === undefined ? {} : { files: Object.fromEntries(Object.entries(tool.files).filter(([path]) => path.startsWith("ui/"))) }),
  }));
};

/** Whether a version names actions in operations.json. */
/** The operation key one call of a tool runs: the tool itself, or one of its actions, which a tool with actions must name. */
export const actionKey = (tool: Pick<BuiltToolV1, "name" | "files">, action: unknown): { readonly key: string } | string => {
  const actions = toolActions(tool.files);
  if (typeof actions !== "object") return action === undefined ? { key: tool.name } : "This tool has no actions.";
  return actions.some((each) => each.name === action) ? { key: `${tool.name}.${String(action)}` } : `Choose an action: ${actions.map((each) => each.name).join(", ")}.`;
};

/** The files beside main.js, checked against the Trust page's limits for this harness, or why not. */
export const checkedFolder = (database: DatabaseSync, agentId: string, source: string, files: unknown): Readonly<Record<string, string>> | string => {
  const given = files === undefined ? {} : files;
  if (!isObject(given)) return "files must be an object of { path: text }, such as { \"lib/format.js\": \"...\", \"skills/use.md\": \"...\" }.";
  const most = trustAmount(database, "tool_files", { agentId }) ?? TRUST.tool_files.value;
  const room = (trustAmount(database, "tool_size", { agentId }) ?? TRUST.tool_size.value) * 1024;
  const entries = Object.entries(given).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length + 1 > most) return `A built tool may hold ${most} files, main.js included. The person can change this on the Permissions page.`;
  let size = bytes(source);
  if (size > MAIN_MOST) return `main.js holds ${Math.ceil(size / 1024)} KiB and may hold ${MAIN_MOST / 1024} KiB. Move code into modules beside it, such as lib/part.js, and load them with use.`;
  for (const [path, text] of entries) {
    if (path === ENTRY || path === "main.ts") return "main.js is the source, and it may be written in TypeScript. Send it as source, not in files.";
    if (!pathPattern.test(path) || path.length > 200 || path.split("/").some((part) => part === "." || part === "..")) return `${path} is not a path in the folder. Use letters, digits, dot, dash and underscore, with / between folders.`;
    if (typeof text !== "string") return `${path} must be text.`;
    size += bytes(text);
  }
  if (size > room) return `The folder holds ${Math.ceil(size / 1024)} KiB and a built tool may hold ${room / 1024} KiB. The person can change this on the Permissions page.`;
  return Object.fromEntries(entries as [string, string][]);
};

/** The one message a version is saved with, or why not. */
export const checkedMessage = (message: unknown): string | undefined | { readonly refused: string } => {
  if (message === undefined) return undefined;
  return typeof message === "string" && message.trim().length > 0 && message.trim().length <= 500 ? message.trim() : { refused: "message must say what changed, in at most 500 characters." };
};

/*
 * The program the runtime runs: every module and data file, then main.js.
 * A tool that is only main.js runs exactly as it was written.
 */
export const bundled = (tool: Pick<BuiltToolV1, "source" | "files">, packages: readonly StoredPackageV1[] = []): string => {
  const entries = Object.entries(tool.files).filter(([path]) => !/^(skills|ui|migrations)\//.test(path));
  if (entries.length === 0 && packages.length === 0) return tool.source;
  const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
  const isCode = (path: string): boolean => path.endsWith(".js") || path.endsWith(".ts");
  const data = Object.fromEntries(entries.filter(([path]) => !isCode(path)).map(([path, text]) => [path, path.endsWith(".json") ? parsed(text) : text]));
  /* A .ts module goes in as written: the runtime takes the types out of the whole program. */
  const code = entries.filter(([path]) => isCode(path));
  const modules = code.map(([path, text]) => `${JSON.stringify(path)}: (module, exports, use) => {\n${text}\n}`).join(",\n");
  /* The interpreter refuses `in` on an object that holds functions, so loaded paths are kept as plain lists. */
  return `const __data = ${JSON.stringify(data)};
const __dataPaths = ${JSON.stringify(Object.keys(data))};
const __codePaths = ${JSON.stringify(code.map(([path]) => path))};
const __modules = {
${modules}
};
const __loaded = {};
const __done = [];
${packages.length === 0 ? "" : packageLoader(packages)}const use = (asked) => {
  const path = asked.startsWith("./") ? asked.slice(2) : asked;
  if (__dataPaths.includes(path)) return __data[path];
  if (!__codePaths.includes(path)) ${packages.length === 0 ? "throw new Error(\"This tool has no file \" + asked + \".\")" : "return __require(\"\", asked)"};
  if (!__done.includes(path)) { const module = { exports: {} }; __loaded[path] = module; __done.push(path); __modules[path](module, module.exports, use); }
  return __loaded[path].exports;
};
${packages.length === 0 ? tool.source : `{\n${tool.source}\n}`}`;
};

/*
 * npm packages, loaded with require as Node loads CommonJS, from the files Connect keeps and
 * nothing else: no Node module, no file outside node_modules. Each package module is a function
 * whose parameters hide the tool's own names, so a package reaches catalogue, tools, search,
 * input, use and the tool's files only through what the tool passes it. main.js runs in a block,
 * so its own names stay out of reach too; a tool that loads packages ends with return.
 */
const HIDDEN = ["catalogue", "tools", "search", "input", "action", "use", "__data", "__dataPaths", "__codePaths", "__modules", "__loaded", "__done", "stepsSeen", "stepName", "stepTools"];
const packageLoader = (packages: readonly StoredPackageV1[]): string => {
  const files = packages.flatMap((item) => Object.entries(item.files).map(([path, text]) => [`node_modules/${item.name}/${path}`, text] as const));
  const code = files.filter(([path]) => !path.endsWith(".json"));
  const data = Object.fromEntries(files.filter(([path]) => path.endsWith(".json")).map(([path, text]) => { try { return [path, JSON.parse(text) as unknown]; } catch { return [path, text]; } }));
  const mains = Object.fromEntries(packages.map((item) => [item.name, `node_modules/${item.name}/${packageEntry(JSON.parse(item.files["package.json"]!) as Record<string, unknown>, (path) => item.files[path] !== undefined)}`]));
  return `const __packageData = ${JSON.stringify(data)};
const __packageDataPaths = ${JSON.stringify(Object.keys(data))};
const __packageCodePaths = ${JSON.stringify(code.map(([path]) => path))};
const __packageMains = ${JSON.stringify(mains)};
const __packageNames = ${JSON.stringify(Object.keys(mains))};
const __packageModules = {
${code.map(([path, text]) => `${JSON.stringify(path)}: (module, exports, require, ${HIDDEN.join(", ")}) => {\n${text}\n}`).join(",\n")}
};
const __packageLoaded = {};
const __packageDone = [];
const __normal = (path) => { const parts = []; for (const part of path.split("/")) { if (part === "" || part === ".") continue; if (part === "..") { if (parts.length === 0) return undefined; parts.pop(); } else parts.push(part); } return parts.join("/"); };
const __find = (path) => { if (path === undefined) return undefined; for (const tried of [path, path + ".js", path + ".cjs", path + ".json", path + "/index.js", path + "/index.cjs", path + "/index.json"]) { if (__packageCodePaths.includes(tried) || __packageDataPaths.includes(tried)) return tried; } return undefined; };
const __require = (from, asked) => {
  const named = asked.startsWith("@") ? asked.split("/").slice(0, 2).join("/") : asked.split("/")[0];
  const relative = asked.startsWith("./") || asked.startsWith("../");
  if (!relative && !__packageNames.includes(named)) throw new Error("This tool has no file or package " + asked + ". A built tool loads only the npm packages its package-lock.json pins, and no Node module.");
  const path = relative ? __find(__normal(from + "/" + asked)) : asked === named ? __packageMains[named] : __find("node_modules/" + asked);
  if (path === undefined) throw new Error("The package file " + asked + " is not in this tool's packages.");
  if (__packageDataPaths.includes(path)) return __packageData[path];
  if (!__packageDone.includes(path)) { const module = { exports: {} }; __packageLoaded[path] = module; __packageDone.push(path); const folder = path.split("/").slice(0, -1).join("/"); __packageModules[path](module, module.exports, (next) => __require(folder, next)); }
  return __packageLoaded[path].exports;
};
`;
};

/** One version's folder for a harness that reads or changes it. It holds no key, and no id but the connections a tool names or a need of it can name. */
export const toolFiles = (database: DatabaseSync, input: unknown): Readonly<Record<string, unknown>> => {
  const record = isObject(input) ? input : {};
  const versions = listBuiltTools(database).filter((tool) => tool.name === record.name);
  const tool = record.version === undefined ? versions.find((item) => item.status === "live") ?? versions[0] : versions.find((item) => item.version === record.version);
  if (tool === undefined) return { schema: "BuiltToolFilesV1", status: "refused", message: versions.length === 0 ? "No built tool has this name. Search for built tools, or propose one with propose_tool." : `This tool has versions ${versions.map((item) => item.version).join(", ")}.` };
  const actions = toolActions(tool.files);
  const needs = needsOf(database, tool);
  const packages = packagesOf(database, tool);
  return {
    schema: "BuiltToolFilesV1", status: "found", name: tool.name, version: tool.version, newest: versions[0]!.version, state: tool.status, ...(tool.message === undefined ? {} : { message: tool.message }),
    description: tool.description, inputSchema: JSON.parse(tool.inputSchema) as unknown, class: tool.class, hosts: tool.hosts,
    ...(typeof actions === "object" ? { actions: actions.map((action) => ({ path: `${tool.name}.${action.name}`, class: action.class })) } : {}),
    connections: tool.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })),
    ...(needs === undefined ? {} : { needs: needs.map(({ connectionId, ...need }) => ({ ...need, ...(connectionId === undefined ? {} : { connection: connectionId }) })) }),
    ...(typeof record.path === "string" ? { files: Object.fromEntries(Object.entries(folderOf(tool)).filter(([path]) => path === record.path)), paths: Object.keys(folderOf(tool)) } : { files: folderOf(tool) }),
    skills: skillsOf(tool).map((skill) => skill.name),
    ...(packages.length === 0 ? {} : { packages }),
    connectVersion: connectVersion(),
  };
};

/*
 * The parts of a change too large for one call, held in memory for the
 * harness that sends them, on top of one base version. They are gone after
 * ten minutes, when Connect restarts, or once the change is saved.
 */
const HELD_MS = 10 * 60_000;
const drafts = new Map<string, { readonly folder: Record<string, string>; parts: number; at: number }>();

/**
 * A change a harness saves on top of the newest version: files to write, a
 * null to remove one, text to append to a file, and a message. What it does
 * not send stays as it was. With stage the change is held for the next call;
 * the call without stage saves every held part as one version. It then goes
 * through every check a proposal does, and Review decides whether it is live
 * at once or waits for the person.
 */
export const saveRequest = (database: DatabaseSync, attachmentId: string, input: unknown, heldFor = attachmentId): BuiltToolProposalRequestV1 | { readonly staged: string } | string => {
  const record = isObject(input) ? input : {};
  const versions = listBuiltTools(database).filter((tool) => tool.name === record.name);
  const base = versions[0];
  if (base === undefined) return "No built tool has this name. Use propose_tool for a new one.";
  const key = `${heldFor}\u0000${base.name}\u0000${String(record.baseVersion)}`;
  const now = Date.now();
  for (const [held, draft] of drafts) if (now - draft.at > HELD_MS) drafts.delete(held);
  if (record.baseVersion !== base.version) { drafts.delete(key); return `Version ${base.version} is the newest. Read it with tool_files, then save your change on top of it.`; }
  if (typeof record.message !== "string" || record.message.trim() === "") return "message must say what changed.";
  if (!isObject(record.files) && record.files !== undefined) return "files must be an object of { path: text }, with null to remove a file.";
  if (!isObject(record.append) && record.append !== undefined) return "append must be an object of { path: text } to add to the end of each file.";
  const draft = drafts.get(key) ?? { folder: { ...folderOf(base) }, parts: 0, at: now };
  const folder = { ...draft.folder };
  for (const [path, text] of Object.entries(record.files ?? {})) {
    if (text === null) { if (path === ENTRY) return "main.js is the source and cannot be removed."; delete folder[path]; } else if (typeof text === "string") folder[path] = text; else return `${path} must be text, or null to remove it.`;
  }
  for (const [path, text] of Object.entries(record.append ?? {})) {
    if (typeof text !== "string") return `append ${path} must be text.`;
    folder[path] = `${folder[path] ?? ""}${text}`;
  }
  const room = (trustAmount(database, "tool_size", { agentId: base.proposerAgent }) ?? TRUST.tool_size.value) * 1024;
  const size = Object.values(folder).reduce((sum, text) => sum + bytes(text), 0);
  if (size > room) { drafts.delete(key); return `The folder would hold ${Math.ceil(size / 1024)} KiB and a built tool may hold ${room / 1024} KiB. Connect let go of the parts it held. The person can change this on the Permissions page.`; }
  if (record.stage === true) {
    drafts.set(key, { folder, parts: draft.parts + 1, at: now });
    return { staged: `Connect holds ${draft.parts + 1 === 1 ? "one part" : `${draft.parts + 1} parts`} of this change, ${Math.ceil(size / 1024)} KiB in all, for 10 minutes. Send the next part with stage: true, or call save_tool without stage to save them as one version.` };
  }
  drafts.delete(key);
  const { [ENTRY]: source, ...files } = folder;
  return {
    attachmentId, name: base.name, message: record.message, source, files,
    description: record.description ?? base.description, inputSchema: record.inputSchema ?? JSON.parse(base.inputSchema) as unknown,
    hosts: record.hosts ?? base.hosts, class: record.class ?? base.class,
    connections: record.connections ?? base.connections.map((use) => ({ alias: use.alias, connection: use.connectionId, placement: use.placement })),
  };
};
