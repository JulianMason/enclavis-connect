import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableResourceDescriptionV1, ResourceSummaryV1 } from "../contracts/types.js";
import { dataDirectory } from "../internal/persistence/owner-database.js";
import { digest } from "./local-owner-parts.js";
import { toolPath } from "./tool-path.js";
import { safeSkillName } from "../internal/agents/native-skills.js";

/* Tools as a folder: one read only TypeScript file for each tool a harness may call, made from
   the catalogue. A program sent to execute imports these files; Connect turns each import into
   catalogue.invoke, so every call goes the one way a call goes, with its trust, approvals and lineage. */

/** The folder Connect owns for every harness's tools files. Nothing outside it is written. */
export const toolsRoot = (): string => join(dataDirectory(), "tools");
/** One attachment's tools folder. The name is a digest, so any attachment id gives a safe folder. */
export const toolsFolderOf = (attachmentId: string): string => join(toolsRoot(), digest(attachmentId).slice(0, 16));
/** The folder to tell a harness about, once Connect has written it. */
export const shownToolsFolder = (attachmentId: string): string | undefined => {
  const folder = toolsFolderOf(attachmentId);
  return existsSync(join(folder, "README.md")) ? folder : undefined;
};
const stemsIn = (directory: string): string[] => {
  try { return readdirSync(directory).filter((name) => name.endsWith(".ts") && name !== "index.ts").map((name) => name.slice(0, -3)).sort(); } catch { return []; }
};
/** Room for the file names in the guide; past it a connection shows only its count. */
const namesRoom = 1_500;
/**
 * The first thing a harness reads about calling tools, once its folder is written: the files it
 * holds, named, and the one program shape that calls them, so it needs no search or listing first.
 */
export const toolsFolderGuide = (attachmentId: string): string | undefined => {
  const folder = shownToolsFolder(attachmentId);
  if (folder === undefined) return undefined;
  let sources: string[];
  try { sources = readdirSync(join(folder, "servers")).sort(); } catch { return undefined; }
  const files = sources.map((source) => ({ source, stems: stemsIn(join(folder, "servers", source)) })).filter(({ stems }) => stems.length > 0);
  const first = files[0];
  if (first === undefined) return undefined;
  let room = namesRoom;
  const lines = files.map(({ source, stems }) => {
    const named = `servers/${source}/: ${stems.join(", ")}`;
    room -= named.length;
    return room >= 0 ? named : `servers/${source}/: ${stems.length} ${stems.length === 1 ? "tool" : "tools"}, list the folder to see them`;
  });
  return `Your tools are typed files in ${folder}, one file for each tool. Call them first this way: send execute one program that imports the tools the work needs and returns what you want back, such as\n`
    + `import { ${first.stems[0]} } from "./servers/${first.source}/${first.stems[0]}.ts"; return await ${first.stems[0]}({ /* its input */ });\n`
    + `Only the returned value comes back; console.log output does not. Read a tool's file only when you need its input type. Your files: ${lines.join("; ")}.`;
};

const reserved = new Set("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await async index connect".split(" "));
/** A file stem that is also a JavaScript name and fits the native folder grammar: lower case letters, digits and _. */
const stemOf = (key: string): string => {
  const plain = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 100) || "tool";
  return /^[0-9]/.test(plain) || reserved.has(plain) ? `tool_${plain}` : plain;
};
const pascal = (stem: string): string => stem.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");

export interface ToolFileV1 { readonly source: string; readonly stem: string; readonly path: string; readonly item: ResourceSummaryV1 }

/** Each tool's place in the folder, the same for the same tools: sorted by path, a clash numbered in that order. */
export const toolFileNames = (items: readonly ResourceSummaryV1[]): readonly ToolFileV1[] => {
  const taken = new Set<string>();
  return [...items].map((item) => ({ item, path: toolPath(item) })).sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)).map(({ item, path }) => {
    const source = path.slice(0, path.indexOf(".")).slice(0, 100);
    const base = stemOf(item.address.operationKey);
    let stem = base;
    for (let count = 2; taken.has(`${source}/${stem}`); count += 1) stem = `${base}_${count}`;
    taken.add(`${source}/${stem}`);
    return { source: safeSkillName(source), stem: safeSkillName(stem), path, item };
  });
};

const comment = (text: string, indent: string): string => {
  const lines = text.replace(/\*\//g, "* /").trim().split(/\r?\n/);
  return lines.length === 1 ? `${indent}/** ${lines[0]} */\n` : `${indent}/**\n${lines.map((line) => `${indent} * ${line}`.trimEnd()).join("\n")}\n${indent} */\n`;
};
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const key = (name: string): string => /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);

/** A TypeScript type for a JSON Schema. What it cannot say exactly, such as $ref, it calls unknown. */
export const schemaType = (schema: unknown, indent = "", depth = 0): string => {
  const shape = record(schema);
  if (shape === undefined || depth > 8) return "unknown";
  if ("const" in shape) return JSON.stringify(shape.const) ?? "unknown";
  if (Array.isArray(shape.enum)) return shape.enum.map((value) => JSON.stringify(value) ?? "unknown").join(" | ") || "never";
  const choices = Array.isArray(shape.anyOf) ? shape.anyOf : Array.isArray(shape.oneOf) ? shape.oneOf : undefined;
  if (choices !== undefined) return choices.map((choice) => schemaType(choice, indent, depth + 1)).join(" | ") || "unknown";
  if (Array.isArray(shape.allOf)) return shape.allOf.map((part) => schemaType(part, indent, depth + 1)).join(" & ") || "unknown";
  if (Array.isArray(shape.type)) return shape.type.map((type) => schemaType({ ...shape, type }, indent, depth + 1)).join(" | ") || "unknown";
  switch (shape.type) {
    case "string": return "string";
    case "integer": case "number": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "array": return `Array<${schemaType(shape.items, indent, depth + 1)}>`;
  }
  const properties = record(shape.properties);
  if (shape.type !== "object" && properties === undefined) return "unknown";
  const extra = shape.additionalProperties === false ? undefined : record(shape.additionalProperties) === undefined ? "unknown" : schemaType(shape.additionalProperties, indent, depth + 1);
  if (properties === undefined || Object.keys(properties).length === 0) return extra === undefined ? "Record<string, never>" : `Record<string, ${extra}>`;
  const required = new Set(Array.isArray(shape.required) ? shape.required.filter((name): name is string => typeof name === "string") : []);
  const inner = `${indent}  `;
  const fields = Object.entries(properties).map(([name, property]) => {
    const said = record(property)?.description;
    return `${typeof said === "string" && said.trim().length > 0 ? comment(said, inner) : ""}${inner}${key(name)}${required.has(name) ? "" : "?"}: ${schemaType(property, inner, depth + 1)};\n`;
  });
  return `{\n${fields.join("")}${extra === undefined || extra === "unknown" ? "" : `${inner}[key: string]: ${extra};\n`}${indent}}`;
};

const made = "// Made by Enclavis Connect. Read only: Connect writes this folder again when your tools change.\n";

/** The file for one tool. */
export const toolFile = (file: ToolFileV1, described: AvailableResourceDescriptionV1): string => {
  const name = pascal(file.stem);
  const output = schemaType(described.outputSchema);
  return `${made}// Use it in a program you send to execute: import { ${file.stem} } from "./servers/${file.source}/${file.stem}.ts";\n`
    + `import { call } from "../../connect.ts";\n\n`
    + `export type ${name}Input = ${schemaType(described.inputSchema)};\n`
    + `export type ${name}Output = ${output === "Record<string, never>" ? "unknown" : output};\n\n`
    + comment([described.label, described.description === described.label ? "" : described.description].filter(Boolean).join("\n\n"), "")
    + `export async function ${file.stem}(input: ${name}Input): Promise<${name}Output> {\n  return await call(${JSON.stringify(file.path)}, input) as ${name}Output;\n}\nexport default ${file.stem};\n`;
};

const connectFile = `${made}/** Calls one tool by its path, such as team_notes.add_note. It works only in a program you send to execute: Connect makes the call, with the owner's trust settings and approvals, and keeps it in Activity. */\nexport declare function call(path: string, input?: Record<string, unknown>): Promise<unknown>;\n`;

/** Every file of one harness's folder, by its path in the folder. */
export const folderFiles = (files: readonly { readonly file: ToolFileV1; readonly described: AvailableResourceDescriptionV1 }[], skills: readonly { readonly name: string; readonly about: string }[]): ReadonlyMap<string, string> => {
  const written = new Map<string, string>([["connect.ts", connectFile]]);
  const sources = [...new Set(files.map(({ file }) => file.source))];
  for (const { file, described } of files) written.set(`servers/${file.source}/${file.stem}.ts`, toolFile(file, described));
  for (const source of sources) written.set(`servers/${source}/index.ts`, `${made}${files.filter(({ file }) => file.source === source).map(({ file }) => `export * from "./${file.stem}.ts";\n`).join("")}`);
  const first = files[0]?.file;
  const example = first === undefined ? "" : `\n    import { ${first.stem} } from "./servers/${first.source}/${first.stem}.ts";\n    return await ${first.stem}({ /* its input */ });\n\nOr import a whole connection: import * as ${first.source} from "./servers/${first.source}/index.ts".\n`;
  written.set("README.md", `# Your tools as files\n\nMade by Enclavis Connect. Read only. Connect writes this folder again when your tools change.\n\n`
    + `Each file in servers/<connection>/ is one tool you may call. Read a file to see the input it takes and what it gives back.\n\n`
    + `To call tools, send a program to the execute tool and import the files by their path in this folder.${example}\n`
    + `Connect makes each call the same way as any other call: the owner's trust settings and approvals apply, and the call shows in Activity. A file that is gone is a tool you may no longer call.\n\n`
    + `Connections:\n\n${sources.length === 0 ? "None yet.\n" : sources.map((source) => { const tools = files.filter(({ file }) => file.source === source); return `servers/${source}/: ${tools.length} ${tools.length === 1 ? "tool" : "tools"} from ${tools[0]?.file.item.sourceLabel ?? source}\n`; }).join("")}\n`
    + `skills/README.md lists the skills Connect gives you.\n`);
  written.set("skills/README.md", `# Skills\n\nMade by Enclavis Connect. Read only. These are the skills Connect manages for you; Connect keeps them, not this folder.\n\n`
    + `Read one with the skills tool, or in a program you send to execute: await catalogue.tool({ name: "skills", input: { name } }).\n\n`
    + `${skills.length === 0 ? "None yet.\n" : skills.map((skill) => `${skill.name}: ${skill.about.replace(/\s+/g, " ").trim().slice(0, 200)}\n`).join("")}`);
  return written;
};

/* Imports in an execute program. The interpreter has no modules, so each import of a tools file becomes a
   const bound to a function that calls catalogue.invoke with that file's tool path. The path is read from
   the file Connect wrote, so what a harness read is what runs; invoke still checks scope and policy now. */

const prelude = "const __connectCall = async (path, input) => { const answer = await catalogue.invoke({ path: path, input: input ?? {} }); if (answer.status !== \"completed\") throw new Error(answer.message ?? (path + \" ended \" + answer.status)); return answer.output.kind === \"inline_json\" ? JSON.parse(answer.output.canonicalJson) : answer.output; };\nconst __connectTool = (path) => (input) => __connectCall(path, input);\n";
const importStatement = /^[ \t]*import\s+(type\s+)?([\w$*{}\s,]+?)\s+from\s*["']([^"']+)["'][ \t]*;?/gm;
// Only the body line Connect writes counts; a description in the file's comments cannot name another tool.
const calledPath = /^  return await call\(("(?:[^"\\\n]|\\.)*"), input\)/m;

type Module = { readonly kind: "connect" } | { readonly kind: "tool"; readonly stem: string; readonly path: string } | { readonly kind: "source"; readonly tools: ReadonlyMap<string, string> };

const toolIn = (folder: string, source: string, stem: string): string | undefined => {
  if (!/^[a-z0-9_]+$/.test(source) || !/^[a-z0-9_]+$/.test(stem) || stem === "index") return undefined;
  try { const quoted = calledPath.exec(readFileSync(join(folder, "servers", source, `${stem}.ts`), "utf8"))?.[1]; return quoted === undefined ? undefined : JSON.parse(quoted) as string; } catch { return undefined; }
};
const moduleAt = (folder: string, specifier: string): Module | string => {
  const at = specifier.lastIndexOf("servers/");
  if (at < 0) return /(^|\/)connect(\.[cm]?[jt]s)?$/.test(specifier) ? { kind: "connect" } : `A program can import only files from your tools folder, not ${specifier}.`;
  const parts = specifier.slice(at + "servers/".length).replace(/\.[cm]?[jt]s$/, "").split("/").filter(Boolean);
  const gone = `No tool file at servers/${parts.join("/")}. You may no longer call that tool, or your tools changed. List your tools folder again.`;
  if (parts.length === 1 || (parts.length === 2 && parts[1] === "index")) {
    let stems: string[];
    try { stems = readdirSync(join(folder, "servers", parts[0]!)).filter((name) => name.endsWith(".ts") && name !== "index.ts").map((name) => name.slice(0, -3)).sort(); } catch { return gone; }
    const tools = new Map(stems.flatMap((stem) => { const path = toolIn(folder, parts[0]!, stem); return path === undefined ? [] : [[stem, path] as const]; }));
    return tools.size === 0 ? gone : { kind: "source", tools };
  }
  const path = parts.length === 2 ? toolIn(folder, parts[0]!, parts[1]!) : undefined;
  return path === undefined ? gone : { kind: "tool", stem: parts[1]!, path };
};
const bound = (module: Module, imported: string): string | undefined =>
  module.kind === "connect" ? (imported === "call" ? "__connectCall" : undefined)
  : module.kind === "tool" ? (imported === module.stem || imported === "default" ? `__connectTool(${JSON.stringify(module.path)})` : undefined)
  : module.tools.has(imported) ? `__connectTool(${JSON.stringify(module.tools.get(imported))})` : undefined;
const whole = (module: Module): string =>
  module.kind === "connect" ? "{ call: __connectCall }"
  : module.kind === "tool" ? `{ ${module.stem}: __connectTool(${JSON.stringify(module.path)}), default: __connectTool(${JSON.stringify(module.path)}) }`
  : `{ ${[...module.tools].map(([stem, path]) => `${stem}: __connectTool(${JSON.stringify(path)})`).join(", ")} }`;

/** The program with its tools file imports made into calls, or the sentence that refuses it. A program with no import is returned as it is. */
export const resolveToolImports = (code: string, attachmentId: string): { readonly code: string } | { readonly refusal: string } => {
  if (!/^[ \t]*import[\s{*]/m.test(code)) return { code };
  const folder = toolsFolderOf(attachmentId);
  let refusal: string | undefined;
  const rewritten = code.replace(importStatement, (_statement, typeOnly: string | undefined, clause: string, specifier: string) => {
    if (typeOnly !== undefined || refusal !== undefined) return "";
    const module = moduleAt(folder, specifier);
    if (typeof module === "string") { refusal = module; return ""; }
    const lines: string[] = [];
    const named = /\{([^}]*)\}/.exec(clause);
    const outside = clause.replace(/\{[^}]*\}/, "").split(",").map((part) => part.trim()).filter(Boolean);
    for (const part of outside) {
      const namespace = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      if (namespace !== null) { lines.push(`const ${namespace[1]} = ${whole(module)};`); continue; }
      if (!/^[A-Za-z_$][\w$]*$/.test(part)) { refusal = `Connect could not read the import from ${specifier}.`; return ""; }
      const value = module.kind === "source" ? whole(module) : bound(module, module.kind === "tool" ? module.stem : "call");
      lines.push(`const ${part} = ${value};`);
    }
    for (const entry of (named?.[1] ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
      if (/^type\s/.test(entry)) continue;
      const [imported, local = imported] = entry.split(/\s+as\s+/).map((part) => part.trim());
      const value = bound(module, imported!);
      if (value === undefined || !/^[A-Za-z_$][\w$]*$/.test(local!)) { refusal = `${specifier} has no ${imported}. Read the file to see its name.`; return ""; }
      lines.push(`const ${local} = ${value};`);
    }
    return lines.join(" ");
  });
  if (refusal !== undefined) return { refusal };
  if (/^[ \t]*import[\s{*]/m.test(rewritten)) return { refusal: "Connect could not read an import in this program. Import tools files as: import { name } from \"./servers/<connection>/<name>.ts\"." };
  return { code: `${prelude}${rewritten}` };
};
