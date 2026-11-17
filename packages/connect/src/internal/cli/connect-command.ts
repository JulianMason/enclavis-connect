import { request } from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { controlSocketPath, requestControl, requestGrant } from "../control/control-client.js";
import { AGENT_METADATA, agentIdNamed } from "../agents/agent-adapter.js";

/*
 * `connect`: Connect's tools and built tools from a shell, for the person and
 * for a harness that prefers one. It talks to connectd over the owner socket
 * only. With a harness token (ENCLAVIS_CONNECT_TOKEN or --token) it acts as that
 * harness, with that harness's Toolkit and Trust settings. Without one, the
 * person names the harness to act as with --as, and Connect gives a five
 * minute pass for it. Answers are JSON on standard output.
 */
const USAGE = `Usage: connect <command> [arguments] [--token TOKEN | --as HARNESS]
  list                        every tool you may call
  search TEXT                 tools that match TEXT
  describe PATH               a tool's input
  call PATH [JSON]            call a tool with JSON input
  execute FILE                run a JavaScript program that calls tools (FILE - reads standard input)
  resume REQUEST              wait for the person's answer to a paused call, then its result
  skills [NAME]               Connect's guidance: catalogue, artifacts, composition, tool_apps
  tools                       your built tools
  create DIR                  propose a built tool from a folder (tool.json, main.js and its files)
  save NAME DIR -m MESSAGE    save a folder as the next version of a built tool
  history NAME                a built tool's versions
  restore NAME VERSION        save an older version again as the newest
  run NAME [JSON]             run a built tool's live version
  export NAME                 copy a built tool's data to your Downloads folder (the person only)
A harness token comes from Connect, on the harness's page under Tokens.
Harnesses: ${AGENT_METADATA.map(([id]) => id).join(", ")}`;

class Refusal extends Error {}
type Who = { readonly token?: string; readonly agentId?: string };

const parseArgs = (args: readonly string[]): { readonly words: string[]; readonly flags: Map<string, string> } => {
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (["--token", "--as", "-m", "--message"].includes(word)) { const value = args[index + 1]; if (value === undefined) throw new Refusal(`${word} needs a value.`); flags.set(word === "--message" ? "-m" : word, value); index += 1; }
    else words.push(word);
  }
  return { words, flags };
};

const viaSocket = (bearer: string, message: object): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const raw = JSON.stringify(message);
  const req = request({ socketPath: controlSocketPath(), path: "/v1/control/mcp", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(raw), authorization: `Bearer ${bearer}` } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  });
  req.on("error", () => reject(new Refusal("connectd is not answering. Start Enclavis Connect, then try again.")));
  req.end(raw);
});

const parsed = (text: unknown): unknown => { if (typeof text !== "string") return text; try { return JSON.parse(text) as unknown; } catch { return text; } };

/** One of Connect's MCP tools, called as the harness. */
const tool = async (who: Who, name: string, args: object): Promise<Record<string, unknown>> => {
  if (who.token === undefined && who.agentId === undefined) throw new Refusal("Pass a harness token with --token or ENCLAVIS_CONNECT_TOKEN, or name the harness to act as with --as.");
  const bearer = who.token ?? (await requestGrant(who.agentId!).catch(() => { throw new Refusal("Connect gave no pass for this harness. Attach it in Connect first."); })).token;
  const answer = await viaSocket(bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const value = parsed(answer.body) as { result?: { structuredContent?: unknown; content?: { text?: unknown }[]; isError?: boolean }; error?: { message?: unknown } } | string;
  if (typeof value !== "object" || value === null) throw new Refusal(`Connect answered HTTP ${answer.status}.`);
  if (value.error !== undefined) throw new Refusal(answer.status === 401 ? "Connect did not accept this token. It may be revoked or past its end, or its harness detached." : String(value.error.message ?? "Connect refused this."));
  const out = value.result?.structuredContent ?? parsed(value.result?.content?.[0]?.text);
  // A call that waits for the person prints its request, as Executor's CLI does; connect resume takes it from there.
  const waits = typeof out === "object" && out !== null && (out as { status?: unknown }).status === "continuation";
  if (value.result?.isError === true && !waits) throw new Refusal(typeof out === "string" ? out : JSON.stringify(out));
  const record = (typeof out === "object" && out !== null ? out : { output: out }) as Record<string, unknown>;
  if (record.status === "refused") throw new Refusal(String(record.message ?? "Connect refused this."));
  return record;
};

const json = (text: string | undefined): Record<string, unknown> => {
  if (text === undefined) return {};
  const value = parsed(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refusal("Input is one JSON object, such as '{\"title\": \"Hello\"}'.");
  return value as Record<string, unknown>;
};

/** A tool folder: tool.json holds what is not a file; every other file is the folder, main.js first. */
const folder = (directory: string): { readonly meta: Record<string, unknown>; readonly files: Record<string, string> } => {
  let meta: Record<string, unknown>;
  try { meta = json(readFileSync(join(directory, "tool.json"), "utf8")); } catch { throw new Refusal(`${directory} needs a tool.json with name, description, inputSchema, hosts, connections and class.`); }
  const files: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at)) {
      if (entry.startsWith(".")) continue;
      const path = join(at, entry);
      if (statSync(path).isDirectory()) walk(path);
      else { const name = relative(directory, path).split("\\").join("/"); if (name !== "tool.json") files[name] = readFileSync(path, "utf8"); }
      if (Object.keys(files).length > 500) throw new Refusal("A tool folder holds at most 500 files.");
    }
  };
  walk(directory);
  if (files["main.js"] === undefined) throw new Refusal(`${directory} needs a main.js.`);
  return { meta, files };
};
const shape = (meta: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(["description", "inputSchema", "hosts", "connections", "class"].filter((key) => meta[key] !== undefined).map((key) => [key, meta[key]]));

const builtTools = async (who: Who): Promise<Array<Record<string, unknown>>> =>
  ((await tool(who, "search", { sourceLabel: "Built tools", limit: 50 })).items as Array<Record<string, unknown>> | undefined) ?? [];
const versionOf = async (who: Who, name: string, version?: number): Promise<Record<string, unknown>> => await tool(who, "tool_files", { name, ...(version === undefined ? {} : { version }) });

const commands: Readonly<Record<string, (who: Who, words: string[], flags: Map<string, string>) => Promise<unknown>>> = {
  list: async (who) => (await tool(who, "search", { limit: 50 })).items,
  search: async (who, [text]) => { if (text === undefined) throw new Refusal("connect search TEXT"); return (await tool(who, "search", { text, limit: 20 })).items; },
  describe: async (who, [path]) => { if (path === undefined) throw new Refusal("connect describe PATH"); return await tool(who, "describe", { path }); },
  call: async (who, [path, input]) => { if (path === undefined) throw new Refusal("connect call PATH [JSON]"); return await tool(who, "invoke", { path, input: json(input) }); },
  execute: async (who, [file]) => {
    if (file === undefined) throw new Refusal("connect execute FILE");
    let code: string;
    try { code = readFileSync(file === "-" ? 0 : file, "utf8"); } catch { throw new Refusal(`Connect could not read ${file}.`); }
    return await tool(who, "execute", { code, wait: false });
  },
  resume: async (who, [requestId]) => { if (requestId === undefined) throw new Refusal("connect resume REQUEST"); return await tool(who, "resume", { requestId }); },
  skills: async (who, [name]) => (await tool(who, "skills", name === undefined ? {} : { name })).skills,
  tools: async (who) => (await builtTools(who)).map((item) => ({ path: item.path, description: item.description })),
  create: async (who, [directory]) => {
    if (directory === undefined) throw new Refusal("connect create DIR");
    const { meta, files } = folder(directory);
    const { "main.js": source, ...rest } = files;
    return await tool(who, "propose_tool", { name: meta.name, ...shape(meta), source, files: rest, ...(typeof meta.message === "string" ? { message: meta.message } : {}) });
  },
  save: async (who, [name, directory], flags) => {
    const message = flags.get("-m");
    if (name === undefined || directory === undefined || message === undefined) throw new Refusal("connect save NAME DIR -m MESSAGE");
    const { meta, files } = folder(directory);
    const newest = await versionOf(who, name, Number((await versionOf(who, name)).newest));
    // A file the newest version has and the folder does not is removed.
    const gone = Object.keys(newest.files as Record<string, string>).filter((path) => files[path] === undefined);
    return await tool(who, "save_tool", { name, baseVersion: newest.version, message, files: { ...files, ...Object.fromEntries(gone.map((path) => [path, null])) }, ...shape(meta) });
  },
  history: async (who, [name]) => {
    if (name === undefined) throw new Refusal("connect history NAME");
    const newest = Number((await versionOf(who, name)).newest);
    const versions = [];
    for (let version = newest; version >= Math.max(1, newest - 49); version -= 1) {
      const found = await tool(who, "tool_files", { name, version, path: "main.js" }).catch(() => undefined);
      if (found !== undefined) versions.push({ version, state: found.state, ...(found.message === undefined ? {} : { message: found.message }) });
    }
    return versions;
  },
  restore: async (who, [name, asked]) => {
    const version = Number(asked);
    if (name === undefined || !Number.isSafeInteger(version) || version < 1) throw new Refusal("connect restore NAME VERSION");
    const old = await versionOf(who, name, version);
    const newest = await versionOf(who, name, Number(old.newest));
    const files = old.files as Record<string, string>;
    const gone = Object.keys(newest.files as Record<string, string>).filter((path) => files[path] === undefined);
    return await tool(who, "save_tool", { name, baseVersion: newest.version, message: `Restore version ${version}`, files: { ...files, ...Object.fromEntries(gone.map((path) => [path, null])) }, ...shape(old) });
  },
  run: async (who, [name, input]) => {
    if (name === undefined) throw new Refusal("connect run NAME [JSON]");
    const found = (await builtTools(who)).find((item) => typeof item.path === "string" && item.path.endsWith(`.${name}`));
    if (found === undefined) throw new Refusal("No live built tool with this name that this harness may use. See connect tools.");
    return await tool(who, "invoke", { path: found.path, input: json(input) });
  },
  export: async (who, [name]) => {
    if (name === undefined) throw new Refusal("connect export NAME");
    if (who.token !== undefined) throw new Refusal("A tool's data is the person's own. The person exports it, in Connect or with connect export and no token.");
    return await requestControl("built_tools.data_change", "commit", { name, change: "export" }).catch((error: Error) => { throw new Refusal(/HTTP 409/.test(error.message) ? (parsed(error.message.replace(/^[^{]*/, "")) as { message?: string }).message ?? error.message : error.message); });
  },
};

export const runConnectCommand = async (args: readonly string[]): Promise<number> => {
  const fail = (message: string): number => {
    console.error(message);
    if (!process.stdout.isTTY) process.stdout.write(`${JSON.stringify({ error: message })}\n`);
    return 1;
  };
  try {
    const { words, flags } = parseArgs(args);
    const [name, ...rest] = words;
    const command = name === undefined ? undefined : commands[name];
    if (command === undefined) { console.error(USAGE); return 2; }
    const token = flags.get("--token") ?? process.env.ENCLAVIS_CONNECT_TOKEN;
    const as = flags.get("--as");
    const agentId = as === undefined ? undefined : agentIdNamed(as);
    if (as !== undefined && agentId === undefined) return fail(`Connect knows no harness named ${as}.`);
    const value = await command({ ...(token === undefined || token === "" ? {} : { token }), ...(agentId === undefined ? {} : { agentId }) }, rest, flags);
    process.stdout.write(`${JSON.stringify(value ?? null, null, 2)}\n`);
    return 0;
  } catch (error) {
    return fail(error instanceof Refusal ? error.message : "Connect could not do this.");
  }
};
