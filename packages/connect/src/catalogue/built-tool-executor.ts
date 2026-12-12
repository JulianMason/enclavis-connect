import type { BuiltToolProposalRequestV1, BuiltToolSourceReportV1 } from "../contracts/built-tool-types.js";
import { CODE_RUNNER_UNAVAILABLE, loadConductorRuntime } from "../internal/conductor/conductor-runtime-loader.js";
import { bundled } from "./built-tool-folder.js";

/*
 * An Executor v2 app folder as a Connect built tool (executor.sh/docs/build/tools, read
 * 2026-12-05). index.ts stays as written but for its import and export lines, which become
 * use and module.exports. "apps" becomes executor/apps.js, a small module that builds the
 * same schemas and routers and gives each handler ctx.sql over the tool's own data. Each
 * query or mutation is an action in operations.json: a query reads, a mutation changes.
 * Connect reads the actions by running the app's own definitions in the code runner, with
 * no way to reach anything. What does not carry over is named in the report.
 */
const SHIM = `const info = (o) => { const out = {}; if (o && o.title !== undefined) out.title = o.title; if (o && o.description !== undefined) out.description = o.description; return out; };
const make = (json, isOptional) => ({ json, isOptional: isOptional === true, optional: () => make(json, true), default: (value) => make({ ...json, default: value }, true), nullable: () => make({ anyOf: [json, { type: "null" }] }, isOptional) });
const string = (o) => make({ type: "string", ...info(o), ...(o && o.minLength !== undefined ? { minLength: o.minLength } : {}) });
const number = (o) => make({ type: "number", ...info(o) });
const boolean = (o) => make({ type: "boolean", ...info(o) });
const literal = (value) => make({ const: value });
const array = (item) => make({ type: "array", items: item.json });
const record = (value) => make({ type: "object", additionalProperties: value.json });
const json = () => make({});
const jsonSchema = (raw) => make(raw);
const object = (shape, o) => { const properties = {}; const required = []; for (const [key, value] of Object.entries(shape)) { properties[key] = value.json; if (!value.isOptional) required.push(key); } return make({ type: "object", ...info(o), properties, ...(required.length === 0 ? {} : { required }) }); };
const query = (options, run) => ({ kind: "query", options, run });
const mutation = (options, run) => ({ kind: "mutation", options, run });
const router = (children, options) => ({ kind: "router", children, options: options || {} });
const defineApp = (requirements, spec) => ({ kind: "app", accounts: Object.keys(requirements || {}), tools: spec.tools, schedules: Object.keys(spec.schedules || {}), rest: Object.keys(spec).filter((key) => key !== "tools" && key !== "schedules") });
const later = (kind) => () => ({ kind });
const userInterval = later("schedule"), userCron = later("schedule"), interval = later("schedule"), cron = later("schedule");
const always = later("always"), never = later("never");
const snake = (text) => text.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase().replace(/^_+|_+$/g, "");
const operations = (node, path, out) => {
  if (node && (node.kind === "query" || node.kind === "mutation")) { out.push({ name: snake(path.join("_")), path: path.join("."), operation: node }); return out; }
  const children = node && node.kind === "router" ? node.children : node;
  for (const [key, child] of Object.entries(children || {})) operations(child, [...path, key], out);
  return out;
};
const describe = (app) => ({ accounts: app.accounts, schedules: app.schedules, rest: app.rest, actions: operations(app.tools, [], []).map((each) => ({ name: each.name, path: each.path, class: each.operation.kind === "query" ? "read" : "write", title: each.operation.options.title, description: each.operation.options.description, approval: each.operation.options.approval ? each.operation.options.approval.kind : undefined, inputSchema: each.operation.options.input ? each.operation.options.input.json : { type: "object" } })) });
const cursor = (pending) => ({ one: async () => { const rows = (await pending).rows; if (rows.length === 0) throw new Error("The statement gave no row."); return rows[0]; }, toArray: async () => (await pending).rows, run: async () => { await pending; } });
const sql = { exec: (text, ...params) => cursor(catalogue.sql(text, params)), transaction: () => { throw new Error("Connect runs each statement on its own, so sql.transaction did not come over from Executor."); } };
const fetch = () => { throw new Error("Connect reaches a service through a connection the person adds: use catalogue.fetch. ctx.fetch did not come over from Executor."); };
const hex = () => Math.floor(Math.random() * 16).toString(16);
/* ponytail: Math.random ids, enough for row ids; the code runner has no crypto source. */
const crypto = { randomUUID: () => "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, hex) };
const run = async (app, action, input) => {
  const found = operations(app.tools, [], []).find((each) => each.name === action);
  if (!found) throw new Error("This app has no action " + action + ".");
  return found.operation.run({ sql, fetch }, input);
};
module.exports = { string, number, boolean, literal, array, record, json, jsonSchema, object, query, mutation, router, defineApp, userInterval, userCron, interval, cron, always, never, crypto, describe, run };
`;
const SHIM_PATH = "executor/apps.js";
const KNOWN = new Set(["string", "number", "boolean", "literal", "array", "record", "json", "jsonSchema", "object", "query", "mutation", "router", "defineApp", "userInterval", "userCron", "interval", "cron", "always", "never"]);
const MOST = 200;

type Folder = Readonly<Record<string, string>>;
type Converted = { readonly text: string; readonly imports: readonly string[] };
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const join = (from: string, asked: string): string => {
  const parts = from.split("/").slice(0, -1);
  for (const part of asked.split("/")) { if (part === "..") parts.pop(); else if (part !== "." && part !== "") parts.push(part); }
  return parts.join("/");
};
const found = (folder: Folder, path: string): string | undefined => [path, path.replace(/\.js$/, ".ts"), `${path}.ts`, `${path}.js`, `${path}/index.ts`].find((each) => folder[each] !== undefined);

/** One module's import and export lines as use and module.exports, or why it cannot come over. */
const convert = (folder: Folder, path: string, text: string, unknown: Set<string>): Converted | string => {
  const imports: string[] = [];
  const exported: string[] = [];
  let failure: string | undefined;
  let out = text.replace(/^[ \t]*import\s+type\s[\s\S]*?from\s*["'][^"']+["'];?[ \t]*$/gm, "");
  out = out.replace(/^[ \t]*import\s+([\s\S]*?)\s*from\s*["']([^"']+)["'];?[ \t]*$/gm, (_line, clause: string, from: string) => {
    let target: string;
    if (from === "apps" || from.startsWith("apps/")) target = SHIM_PATH;
    else if (from.startsWith(".")) {
      const resolved = found(folder, join(path, from));
      if (resolved === undefined) { failure ??= `${path} imports ${from}, which is not in the folder.`; return ""; }
      imports.push(resolved);
      target = resolved;
    } else { failure ??= `${path} imports the package ${from}. An Executor import brings in the app's own files and "apps" only.`; return ""; }
    const lines: string[] = [];
    const named = /\{([\s\S]*)\}/.exec(clause)?.[1];
    const head = clause.replace(/\{[\s\S]*\}/, "").replace(/,\s*$/, "").trim();
    if (head.startsWith("* as ")) lines.push(`const ${head.slice(5).trim()} = use(${JSON.stringify(target)});`);
    else if (head.length > 0) lines.push(`const ${head} = use(${JSON.stringify(target)}).default;`);
    if (named !== undefined) {
      const names = named.split(",").map((part) => part.trim()).filter((part) => part.length > 0 && !part.startsWith("type "));
      if (target === SHIM_PATH) for (const name of names) if (!KNOWN.has(name.split(/\s+as\s+/)[0]!)) unknown.add(name.split(/\s+as\s+/)[0]!);
      if (names.length > 0) lines.push(`const { ${names.map((part) => part.replace(/\s+as\s+/, ": ")).join(", ")} } = use(${JSON.stringify(target)});`);
    }
    return lines.join(" ");
  });
  if (/^[ \t]*import\s*["']/m.test(out)) failure ??= `${path} imports a file for its side effects, which a built tool does not do.`;
  out = out.replace(/^export\s+type\s*\{[^}]*\}[^\n]*$/gm, "");
  out = out.replace(/^export\s+default\s+/gm, "module.exports.default = ");
  out = out.replace(/^export\s+((?:async\s+)?function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm, (_line, kind: string, name: string) => { if (kind !== "type" && kind !== "interface") exported.push(name); return `${kind} ${name}`; });
  out = out.replace(/^export\s*\{([^}]*)\}\s*;?[ \t]*$/gm, (_line, names: string) => { exported.push(...names.split(",").map((part) => part.trim()).filter(Boolean)); return ""; });
  if (/^export\s/m.test(out)) failure ??= `${path} exports in a way this import does not read, such as export from.`;
  if (failure !== undefined) return failure;
  const shared = exported.map((name) => { const [local, as = local] = name.split(/\s+as\s+/); return `module.exports.${as} = ${local};`; }).join("\n");
  const crypto = /\bcrypto\./.test(out) ? `const crypto = use(${JSON.stringify(SHIM_PATH)}).crypto;\n` : "";
  return { text: `${crypto}${out}${shared.length === 0 ? "" : `\n${shared}\n`}`, imports };
};

const toolName = (folder: Folder, label: string): string => {
  let named = label;
  try { const manifest: unknown = JSON.parse(folder["package.json"] ?? "{}"); if (isObject(manifest) && typeof manifest.name === "string") named = manifest.name; } catch { /* the folder's own name stands */ }
  const name = named.replace(/^@[^/]+\//, "").replace(/^app-/, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/^[^a-z]+|_+$/g, "").slice(0, 63);
  return name.length > 0 ? name : "executor_app";
};
const oneLine = (text: string | undefined): string | undefined => {
  const line = text?.split(/\n\s*\n/).map((part) => part.replace(/\s+/g, " ").trim()).find((part) => part.length > 0 && !part.startsWith("#"));
  return line === undefined ? undefined : line.length <= MOST ? line : `${line.slice(0, MOST - 3)}...`;
};
const entryOf = (folder: Folder): string | undefined => {
  try {
    const manifest: unknown = JSON.parse(folder["package.json"] ?? "{}");
    const exported = isObject(manifest) && isObject(manifest.exports) ? manifest.exports["."] : isObject(manifest) ? manifest.exports ?? manifest.main : undefined;
    if (typeof exported === "string" && folder[exported.replace(/^\.\//, "")] !== undefined) return exported.replace(/^\.\//, "");
  } catch { /* index.ts is the default */ }
  return ["index.ts", "index.js", "src/index.ts"].find((path) => folder[path] !== undefined);
};

type Described = { readonly accounts: readonly string[]; readonly schedules: readonly string[]; readonly rest: readonly string[]; readonly actions: readonly { readonly name: string; readonly path: string; readonly class: "read" | "write"; readonly title?: string; readonly description?: string; readonly approval?: string | null; readonly inputSchema: unknown }[] };

/** The proposal an Executor app folder makes and what came over, or why it cannot come over. */
export const executorProposal = async (attachmentId: string, folder: Folder, label: string, name?: string): Promise<{ readonly request: BuiltToolProposalRequestV1; readonly report: BuiltToolSourceReportV1 } | string> => {
  const entry = entryOf(folder);
  if (entry === undefined) return "This folder has no index.ts, nor a package.json naming the app's file. Choose the folder of one Executor app.";
  const brought: string[] = [];
  const left: string[] = [];
  const files: Record<string, string> = { [SHIM_PATH]: SHIM };
  const unknown = new Set<string>();
  const queue = [entry];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    if (files[path] !== undefined) continue;
    const converted = convert(folder, path, folder[path]!, unknown);
    if (typeof converted === "string") return converted;
    files[path] = converted.text;
    queue.push(...converted.imports);
  }
  if (unknown.size > 0) return `This app uses ${[...unknown].sort().join(", ")} from apps, which Connect does not bring in. Connect brings in queries, mutations, routers, schemas and schedules.`;
  const code = Object.keys(files).filter((path) => path !== SHIM_PATH);
  brought.push(`The app's code: ${code.join(", ")}. Its import lines now load files with use, and "apps" is executor/apps.js.`);
  const runner = await loadConductorRuntime().catch(() => undefined);
  if (runner === undefined) return CODE_RUNNER_UNAVAILABLE;
  const ran = await runner.runConductor({ code: bundled({ source: `return use(${JSON.stringify(SHIM_PATH)}).describe(use(${JSON.stringify(entry)}).default);`, files }), timeoutMs: 10_000, maxOutputBytes: 256 * 1024 }, {});
  if (ran.status !== "completed" || !isObject(ran.value) || !Array.isArray(ran.value.actions)) return `Connect could not read the app's tools: ${ran.status === "failed" ? ran.message : "its default export is not defineApp."}`;
  const app = ran.value as unknown as Described;
  if (app.actions.length === 0) return "The app has no query or mutation in tools, so there is nothing to run.";
  if (app.actions.length > 32) return `The app has ${app.actions.length} tools and a built tool may have 32 actions.`;
  const operations: Record<string, unknown> = {};
  for (const action of app.actions) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(action.name) || operations[action.name] !== undefined) return `The tool ${action.path} has no name Connect can use as an action.`;
    const description = oneLine(action.description ?? action.title) ?? `${action.class === "read" ? "Reads" : "Changes"} with ${action.path}, from the Executor app.`;
    operations[action.name] = { description, inputSchema: action.inputSchema, class: action.class };
  }
  files["operations.json"] = `${JSON.stringify(operations, null, 2)}\n`;
  brought.push(`Its tools as actions: ${app.actions.map((action) => `${action.path === action.name ? action.name : `${action.path} as ${action.name}`}, which ${action.class === "read" ? "reads" : "changes things"}`).join("; ")}.`);
  const asked = app.actions.filter((action) => typeof action.approval === "string");
  if (asked.length > 0) left.push(`The approval each tool sets in code (${asked.map((action) => `${action.path}: ${action.approval}`).join(", ")}). In Connect a change asks you first, and you choose Always allow, Ask or Never for each action.`);
  const screen: string[] = [];
  for (const [path, text] of Object.entries(folder)) {
    if (files[path] !== undefined || path === "package.json") continue;
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(path) ?? /^skills\/([^/]+)\/references\/([^/]+)\.md$/.exec(path);
    if (/^migrations\/\d{4}_[a-z0-9_]+\.sql$/i.test(path)) { files[path] = text; brought.push(`${path}, which shapes the tool's own data.`); }
    else if (skill !== null) { const as = `skills/${skill[1]}${skill[2] === undefined ? "" : `-${skill[2]}`}.md`; files[as] = text; brought.push(`${path} as the skill ${as}.`); }
    else if (path.startsWith("ui/")) screen.push(path);
    else if (/\.(ts|tsx|js|mjs)$/.test(path)) left.push(`${path}: the app's code does not load it${/client/i.test(path) ? "; it is code for Executor's browser client" : ""}.`);
    else if (/\.md$/i.test(path) && !path.includes("/")) { files[path] = text; brought.push(`${path}, kept with the tool to read.`); }
    else left.push(`${path}: not part of a built tool.`);
  }
  if (screen.length > 0) left.push(`Its screen (${screen.join(", ")}): Executor's screen is a React app that needs a build step. A Connect screen is plain HTML and JavaScript in ui/ with connect.js.`);
  if (app.schedules.length > 0) left.push(`Its schedules (${app.schedules.join(", ")}). Add a schedule for an action on the tool's Schedules tab.`);
  if (app.accounts.length > 0) left.push(`The accounts it asks for (${app.accounts.join(", ")}). Add each service as a connection, then name it in needs.json.`);
  if (app.rest.length > 0) left.push(`Parts of defineApp: ${app.rest.join(", ")}.`);
  if (code.some((path) => /\bfetch\s*\(/.test(folder[path] ?? ""))) left.push("ctx.fetch. In Connect a tool reaches a service through a connection, with catalogue.fetch.");
  if (code.some((path) => /\.transaction\s*\(/.test(folder[path] ?? ""))) left.push("sql.transaction. Connect runs each statement on its own.");
  let manifest: Readonly<Record<string, unknown>> = {};
  try { const parsed: unknown = JSON.parse(folder["package.json"] ?? "{}"); if (isObject(parsed)) manifest = parsed; } catch { /* no description */ }
  const packages = Object.keys(isObject(manifest.dependencies) ? manifest.dependencies : {}).filter((each) => each !== "apps");
  if (packages.length > 0) left.push(`The packages in package.json (${packages.join(", ")}). Its code does not load them, so the tool runs without them.`);
  const description = oneLine(typeof manifest.description === "string" ? manifest.description : undefined) ?? oneLine(folder["README.md"]) ?? `Brought in from the Executor app ${label}.`;
  const request: BuiltToolProposalRequestV1 = {
    attachmentId, byPerson: true, name: name ?? toolName(folder, label), description, inputSchema: { type: "object" },
    source: `return await use(${JSON.stringify(SHIM_PATH)}).run(use(${JSON.stringify(entry)}).default, action, input);\n`, hosts: [], connections: [],
    class: app.actions.some((action) => action.class === "write") ? "write" : "read", files, message: `Brought in from the Executor app ${label}`,
    origin: { kind: "executor", locator: label },
  };
  return { request, report: { brought, left } };
};

