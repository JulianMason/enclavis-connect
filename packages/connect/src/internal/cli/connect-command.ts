import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { controlEndpoint, controlSocketPath, requestControl, requestGrant } from "../control/control-client.js";
import { AGENT_METADATA, agentIdNamed } from "../agents/agent-adapter.js";

/*
 * `connect`: Connect's tools and built tools from a shell, for the person and
 * for a harness that prefers one. It talks to connectd over the owner socket
 * only. With a harness token (ENCLAVIS_CONNECT_TOKEN, or the first line of
 * standard input with --token-stdin) it acts as that harness, with that harness's Toolkit and Trust settings. Without one, the
 * person names the harness to act as with --as, and Connect gives a five
 * minute pass for it. Answers are JSON on standard output.
 */
const USAGE = `Usage: connect <command> [arguments] [--token-stdin | --as HARNESS]
  list                        every tool you may call
  search TEXT                 tools that match TEXT
  describe PATH               a tool's input
  call PATH [JSON]            call a tool with JSON input
  execute FILE                run a JavaScript program that calls tools (FILE - reads standard input)
  resume REQUEST              wait for the person's answer to a paused call, then its result
  skills [NAME]               Connect's guidance, and the skills of built tools you may call
  tools                       your built tools
  create DIR                  propose a built tool from a folder (tool.json, main.js and its files)
  source NAME [VERSION] --out DIR  write a built tool's folder, the live one if no version, for connect save
  save NAME DIR -m MESSAGE    save a folder as the next version of a built tool
  history NAME                a built tool's versions
  restore NAME VERSION        save an older version again as the newest
  run NAME [JSON]             run a built tool's live version
  export NAME                 copy a built tool's data to your Downloads folder (the person only)
A harness token comes from Connect, on the harness's page under Tokens. Set it in ENCLAVIS_CONNECT_TOKEN,
or pass --token-stdin and send it as the first line of standard input. Connect takes no token on the command line.
Harnesses: ${AGENT_METADATA.map(([id]) => id).join(", ")}`;

/** A refusal as one plain sentence with its cause and its fix, and the reason code a program can read. */
class Refusal extends Error { constructor(message: string, readonly code = "input_invalid", readonly status?: number) { super(message); } }
type Who = { readonly token?: string; readonly agentId?: string };

const parseArgs = (args: readonly string[]): { readonly words: string[]; readonly flags: Map<string, string> } => {
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "--token") throw new Refusal("Connect takes no token on the command line, where other programs can read it. Set ENCLAVIS_CONNECT_TOKEN, or pass --token-stdin and send the token on standard input.");
    if (word === "--token-stdin") { flags.set(word, ""); continue; }
    if (["--as", "-m", "--message", "--out"].includes(word)) { const value = args[index + 1]; if (value === undefined) throw new Refusal(`${word} needs a value.`); flags.set(word === "--message" ? "-m" : word, value); index += 1; }
    else words.push(word);
  }
  return { words, flags };
};

// connectd closes the socket on a message over 1 MiB without reading it, so the command says so before it sends.
const MOST_BYTES = 1_048_576;
const viaSocket = (bearer: string, message: object): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const raw = JSON.stringify(message);
  const size = Buffer.byteLength(raw);
  if (size > MOST_BYTES) { reject(new Refusal(`This message is ${Math.ceil(size / 1024)} KiB, and Connect takes at most 1024 KiB in one message. Make the program, input or files smaller, then try again.`, "message_too_large")); return; }
  const req = request({ socketPath: controlEndpoint(controlSocketPath()), path: "/v1/control/mcp", method: "POST", headers: { "content-type": "application/json", "content-length": size, authorization: `Bearer ${bearer}` } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  });
  req.on("error", (error: NodeJS.ErrnoException) => reject(new Refusal(`connectd is not answering on its socket (${error.code ?? error.message}). Open Enclavis Connect, then try again.`, "connectd_not_answering")));
  req.end(raw);
});

const parsed = (text: unknown): unknown => { if (typeof text !== "string") return text; try { return JSON.parse(text) as unknown; } catch { return text; } };
const words = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/* What the person does next, by the HTTP answer connectd gave. */
const FIX: Readonly<Record<number, string>> = {
  401: "Make a new token on the harness's page in Connect, or attach the harness again.",
  403: "Check the harness's Toolkit and Permissions in Connect.",
  502: "Quit Enclavis Connect and open it again, then try again.",
};
/* The fix for a reason connectd names, which says more than its HTTP answer. */
const REASON_FIX: Readonly<Record<string, string>> = {
  connect_paused: "Turn Connect back on in its window or menu bar, then try again.",
  harness_detached: "Attach the harness again on its page in Connect.",
};

/* An answer that is no result: connectd's own reason code and words carried through, with the fix. */
const refusalOf = (status: number, value: unknown): Refusal => {
  const error = typeof value === "object" && value !== null ? (value as { error?: unknown }).error : undefined;
  const detail = (typeof error === "object" && error !== null ? error : {}) as { message?: unknown; type?: unknown; data?: { reason?: unknown } };
  const code = words(error) ?? words(detail.type) ?? words(detail.data?.reason) ?? (status === 401 ? "token_refused" : status === 403 ? "not_allowed" : status >= 500 ? `connectd_${status}` : "request_refused");
  const cause = status === 401 ? "Connect did not accept this token. It may be revoked or past its end, or its harness detached."
    : words(detail.message) ?? words((value as { message?: unknown } | null)?.message) ?? (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 300) : `connectd answered HTTP ${status} with no reason.`);
  return new Refusal([cause, REASON_FIX[code] ?? FIX[status]].filter(Boolean).join(" "), code, status);
};

/* A tool's own refusal: its message, or its cause and fix, with its reason. */
const toolRefusal = (out: unknown, fallback: string): Refusal => {
  if (typeof out !== "object" || out === null) return new Refusal(words(out) ?? fallback, "tool_failed");
  const record = out as { reason?: unknown; code?: unknown; message?: unknown; cause?: unknown; fix?: unknown };
  const said = words(record.message) ?? ([words(record.cause), words(record.fix)].filter(Boolean).join(" ") || JSON.stringify(out));
  return new Refusal(said, words(record.reason) ?? words(record.code) ?? fallback.replace(/\W+/g, "_"));
};

/** One of Connect's MCP tools, called as the harness. */
const tool = async (who: Who, name: string, args: object): Promise<Record<string, unknown>> => {
  if (who.token === undefined && who.agentId === undefined) throw new Refusal("Set a harness token in ENCLAVIS_CONNECT_TOKEN or send it with --token-stdin, or name the harness to act as with --as.");
  const bearer = who.token ?? (await requestGrant(who.agentId!).catch((error: Error) => { throw new Refusal(`Connect gave no pass for this harness: ${error.message}. Attach it on its page in Connect, then try again.`, "no_pass"); })).token;
  const answer = await viaSocket(bearer, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const value = parsed(answer.body) as { result?: { structuredContent?: unknown; content?: { text?: unknown }[]; isError?: boolean }; error?: { message?: unknown } } | string;
  if (typeof value !== "object" || value === null || value.error !== undefined) throw refusalOf(answer.status, value);
  const out = value.result?.structuredContent ?? parsed(value.result?.content?.[0]?.text);
  // A call that waits for the person prints its request, as Executor's CLI does; connect resume takes it from there.
  const waits = typeof out === "object" && out !== null && (out as { status?: unknown }).status === "continuation";
  if (value.result?.isError === true && !waits) throw toolRefusal(out, "tool_failed");
  const record = (typeof out === "object" && out !== null ? out : { output: out }) as Record<string, unknown>;
  if (record.status === "refused") throw toolRefusal(record, "refused");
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

/** Every tool the search finds, page by page, with no cap on how many. A catalogue that changes midway starts again. */
const everyTool = async (who: Who, filter: object): Promise<Array<Record<string, unknown>>> => {
  const items: Array<Record<string, unknown>> = [];
  for (let cursor: unknown, pages = 0; ; pages += 1) {
    const page = await tool(who, "search", { ...filter, limit: 50, ...(cursor === undefined ? {} : { cursor }) });
    if (page.status === "catalogue_changed" && pages < 5) { items.length = 0; cursor = undefined; continue; }
    items.push(...((page.items as Array<Record<string, unknown>> | undefined) ?? []));
    if (typeof page.nextCursor !== "string") return items;
    cursor = page.nextCursor;
  }
};
const builtTools = async (who: Who): Promise<Array<Record<string, unknown>>> => everyTool(who, { sourceLabel: "Built tools" });
const versionOf = async (who: Who, name: string, version?: number): Promise<Record<string, unknown>> => await tool(who, "tool_files", { name, ...(version === undefined ? {} : { version }) });

// Every command line is a new call. Without its own request id, each run sends the same envelope id, so Connect
// would replay the first run's answer, or refuse the run when another token sent the same work before.
const commands: Readonly<Record<string, (who: Who, words: string[], flags: Map<string, string>) => Promise<unknown>>> = {
  list: async (who) => everyTool(who, {}),
  search: async (who, [text]) => { if (text === undefined) throw new Refusal("connect search TEXT"); return (await tool(who, "search", { text, limit: 20 })).items; },
  describe: async (who, [path]) => { if (path === undefined) throw new Refusal("connect describe PATH"); return await tool(who, "describe", { path }); },
  call: async (who, [path, input]) => { if (path === undefined) throw new Refusal("connect call PATH [JSON]"); return await tool(who, "invoke", { path, input: json(input), clientRequestId: randomUUID() }); },
  execute: async (who, [file]) => {
    if (file === undefined) throw new Refusal("connect execute FILE");
    let code: string;
    try { code = readFileSync(file === "-" ? 0 : file, "utf8"); } catch { throw new Refusal(`Connect could not read ${file}.`); }
    return await tool(who, "execute", { code, wait: false, clientRequestId: randomUUID() });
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
  source: async (who, [name, asked], flags) => {
    const out = flags.get("--out");
    const version = asked === undefined ? undefined : Number(asked);
    if (name === undefined || out === undefined || (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) throw new Refusal("connect source NAME [VERSION] --out DIR");
    const root = resolve(out);
    if (existsSync(root) && readdirSync(root).length > 0) throw new Refusal(`${out} is not empty. Name a new or empty folder.`);
    const found = await versionOf(who, name, version);
    const files = { ...found.files as Record<string, string>, "tool.json": `${JSON.stringify({ name, ...shape(found) }, null, 2)}\n` };
    for (const [path, text] of Object.entries(files)) {
      const at = resolve(root, path);
      if (!at.startsWith(root + sep)) throw new Refusal(`${path} is not a path inside the folder.`);
      mkdirSync(dirname(at), { recursive: true });
      writeFileSync(at, text, { flag: "wx" });
    }
    return { name, version: found.version, state: found.state, folder: root, files: Object.keys(files).length };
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
    if (found === undefined) throw new Refusal("No live built tool with this name that this harness may use. See connect tools.", "not_found");
    return await tool(who, "invoke", { path: found.path, input: json(input), clientRequestId: randomUUID() });
  },
  export: async (who, [name]) => {
    if (name === undefined) throw new Refusal("connect export NAME");
    if (who.token !== undefined) throw new Refusal("A tool's data is the person's own. The person exports it, in Connect or with connect export and no token.", "person_only");
    return await requestControl("built_tools.data_change", "commit", { name, change: "export" }).catch((error: Error) => {
      const status = Number(/HTTP (\d+)/.exec(error.message)?.[1]);
      throw Number.isSafeInteger(status) ? refusalOf(status, parsed(error.message.replace(/^[^{]*/, ""))) : new Refusal(`${error.message} Open Enclavis Connect, then try again.`, "connectd_not_answering");
    });
  },
};

export const runConnectCommand = async (args: readonly string[]): Promise<number> => {
  const fail = (message: string, code: string, status?: number): number => {
    console.error(`${message}\nReason: ${code}${status === undefined ? "" : ` (HTTP ${status})`}`);
    if (!process.stdout.isTTY) process.stdout.write(`${JSON.stringify({ error: message, code, ...(status === undefined ? {} : { status }) })}\n`);
    return 1;
  };
  try {
    const { words, flags } = parseArgs(args);
    const [name, ...rest] = words;
    const command = name === undefined ? undefined : commands[name];
    if (command === undefined) { console.error(USAGE); return 2; }
    if (flags.has("--token-stdin") && name === "execute" && rest[0] === "-") throw new Refusal("--token-stdin and execute - both read standard input. Set ENCLAVIS_CONNECT_TOKEN instead, or pass the program as a file.");
    const token = flags.has("--token-stdin") ? readFileSync(0, "utf8").split(/\r?\n/, 1)[0]!.trim() : process.env.ENCLAVIS_CONNECT_TOKEN;
    const as = flags.get("--as");
    const agentId = as === undefined ? undefined : agentIdNamed(as);
    if (as !== undefined && agentId === undefined) return fail(`Connect knows no harness named ${as}. Harnesses: ${AGENT_METADATA.map(([id]) => id).join(", ")}.`, "unknown_harness");
    const value = await command({ ...(token === undefined || token === "" ? {} : { token }), ...(agentId === undefined ? {} : { agentId }) }, rest, flags);
    process.stdout.write(`${JSON.stringify(value ?? null, null, 2)}\n`);
    return 0;
  } catch (error) {
    return error instanceof Refusal ? fail(error.message, error.code, error.status) : fail(`Connect could not do this: ${error instanceof Error ? error.message : String(error)}.`, "cli_failed");
  }
};
