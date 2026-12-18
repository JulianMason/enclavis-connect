import { spawn } from "node:child_process";
import { scheduledTurn, type ScheduledTurn } from "../agents/scheduled-turn.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { controlSocketPath } from "../control/control-client.js";
import { sendHarnessHook } from "./harness-hook-command.js";

/*
 * `enclavis-connect run droid`, and a room wake of Droid, host Droid in its documented stream-jsonrpc
 * mode, so Connect answers each ask Droid makes before it runs a command or changes a file. Droid runs
 * with its own autonomy off: every such call asks. Connect's gate answers yes at once when the owner's
 * trust setting allows that kind of call, and otherwise holds it for the person in Connect, on the Mac
 * or on the phone. Droid's own questions for the person wait in Connect the same way.
 * The host only carries Droid's messages to that gate and back; it decides nothing itself.
 * Pinned against Droid 1.33.0, protocol 1.462.0: droid.request_permission names each call with its
 * toolUse and a confirmationType, and the answer is one of the options it offers. droid.ask_user names
 * its questions with an index, a topic, the options and their descriptions; the answer gives one text
 * for each question, or cancelled to decline.
 */

const ownServer = "enclavis-connect";
const valueFlags = new Set(["-s", "--session-id", "--fork", "--fork-at", "--spec-model", "--spec-reasoning-effort", "--only-tools", "--add-tools", "--remove-tools", "--settings", "--worktree-dir", "--tag", "--log-group-id", "--worker-model", "--worker-reasoning-effort", "--validator-model", "--validator-reasoning-effort", "--append-system-prompt", "--append-system-prompt-file"]);
/** Flags the host sets itself, or that would let Droid skip its asks: never passed on. */
const hostFlags = new Set(["-o", "--output-format", "--input-format", "--auto"]);

type Json = Record<string, unknown>;
const record = (value: unknown): Json => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;

interface Plan { readonly binary: string; readonly passed: readonly string[]; readonly modelId?: string; readonly reasoningEffort?: string; readonly cwd: string; readonly prompt?: string; readonly dropped: readonly string[] }

/** Splits the launch line into what the host sends in its session request and what Droid still reads as flags. */
const planOf = (argv: readonly string[], cwd: string): Plan => {
  const [binary, , ...rest] = argv;
  const passed: string[] = []; const words: string[] = []; const dropped: string[] = [];
  let modelId: string | undefined; let reasoningEffort: string | undefined; let at = cwd; let file: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const [flag, inline] = rest[index]!.startsWith("--") && rest[index]!.includes("=") ? [rest[index]!.slice(0, rest[index]!.indexOf("=")), rest[index]!.slice(rest[index]!.indexOf("=") + 1)] : [rest[index]!, undefined];
    const value = (): string | undefined => inline ?? rest[++index];
    if (flag === "-m" || flag === "--model") modelId = value();
    else if (flag === "-r" || flag === "--reasoning-effort") reasoningEffort = value();
    else if (flag === "-f" || flag === "--file") file = value();
    else if (flag === "--cwd") { const folder = value(); if (folder !== undefined) at = resolve(cwd, folder); }
    else if (hostFlags.has(flag)) { const skipped = value(); if (flag === "--auto") dropped.push(`--auto ${skipped ?? ""}`.trim()); }
    else if (flag === "--skip-permissions-unsafe") dropped.push(flag);
    else if (valueFlags.has(flag)) { const held = value(); passed.push(flag, ...held === undefined ? [] : [held]); }
    else if (flag.startsWith("-")) passed.push(rest[index]!);
    else words.push(rest[index]!);
  }
  const prompt = file === undefined ? words.join(" ") : readFileSync(resolve(cwd, file), "utf8");
  return { binary: binary!, passed, ...modelId === undefined ? {} : { modelId }, ...reasoningEffort === undefined ? {} : { reasoningEffort }, cwd: at, ...prompt.trim().length === 0 ? {} : { prompt }, dropped };
};

const readStdin = async (): Promise<string> => { let body = ""; for await (const chunk of process.stdin) body += String(chunk); return body; };

/** Where the host sends what Droid says, and how it reaches Connect's gate. */
export interface DroidHostIo {
  /** Droid's own words for the person. */
  readonly say: (text: string) => void;
  /** Connect's notes about the run. */
  readonly tell: (text: string) => void;
  /** One hook call to Connect's gate. Empty when Connect gives no decision. 0 waits as long as Connect does. */
  readonly hook: (body: string, timeoutMs: number) => Promise<string>;
  /** Ends the run. */
  readonly signal: AbortSignal;
  /** A scheduled launch owns a private process group, including any commands Droid starts. */
  readonly turn?: ScheduledTurn;
  /** True while an ask or a question waits for the person, false once it is answered. */
  readonly holding?: (waiting: boolean) => void;
  /** Reads the prompt from stdin when the launch line has none. */
  readonly stdin?: true;
}

/** The files a change ask names: one for an edit or a new file, each file of a patch. */
const pathsOf = (details: Json): string[] => [text(details.filePath), ...(Array.isArray(details.files) ? details.files.map((file) => text(record(file).filePath) ?? text(record(file).path)) : [])].filter((path): path is string => path !== undefined);

/** Runs Droid hosted by Connect and resolves with the exit code its run ends with. */
export const hostDroid = async (argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string, io: DroidHostIo): Promise<number> => {
  const plan = planOf(argv, cwd);
  const prompt = plan.prompt ?? (io.stdin !== true || process.stdin.isTTY ? undefined : (await readStdin()).trim() || undefined);
  if (prompt === undefined) { io.tell("Tell Droid what to do: enclavis-connect run droid \"what to do\""); return 2; }
  if (plan.dropped.length > 0) io.tell(`Connect answers Droid's asks itself, so ${plan.dropped.join(" and ")} is not used.`);
  if (io.signal.aborted) return 1;
  const args = ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc", ...plan.passed];
  const turn = io.turn && scheduledTurn({ ...io.turn, signal: io.signal }, plan.binary, args, plan.cwd, env, true);
  const child = turn?.child ?? spawn(plan.binary, args, { cwd: plan.cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const stdin = child.stdin!;
  stdin.on("error", () => { /* An interrupted turn can close the pipe while an answer is being written. */ });
  let protocol = "1.0.0"; let session = "none"; let code = 1; let pending = ""; let saidNo = false;
  const write = (value: Json): void => { if (!io.signal.aborted && stdin.writable) stdin.write(`${JSON.stringify({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: protocol, ...value })}\n`); };
  // Hook calls go one at a time, in the order Droid sent them, so an ask finds the row its call began.
  let queue: Promise<unknown> = Promise.resolve();
  const hook = (body: Json, timeoutMs: number): Promise<string> => {
    const sent = queue.then(() => io.signal.aborted ? "" : io.hook(JSON.stringify({ session_id: session, cwd: plan.cwd, ...body }), timeoutMs));
    queue = sent;
    return sent;
  };
  const calls = new Map<string, { readonly tool: string; readonly input: Json }>();
  /** The caller's clock stops while the person has an ask or a question to answer. */
  const held = async (waiting: Promise<string>): Promise<string> => { io.holding?.(true); try { return await waiting; } finally { io.holding?.(false); } };
  const refused = new Set<string>();

  const askOne = async (use: Json): Promise<boolean> => {
    const toolUse = record(use.toolUse); const details = record(use.details);
    const tool = text(toolUse.name) ?? "unknown"; const callId = text(toolUse.id);
    // Connect's own tool server holds its calls for the owner itself.
    if (details.type === "mcp_tool" && details.serverName === ownServer) return true;
    const waiting = setTimeout(() => io.tell(`Droid asks to use its ${tool} tool. Answer in Connect.`), 1_500);
    const answer = await held(hook({ hook_event_name: "PermissionRequest", tool_name: tool, tool_input: record(toolUse.input), ...callId === undefined ? {} : { tool_use_id: callId }, ask_type: text(use.confirmationType) ?? "unknown", ask_paths: pathsOf(details) }, 0));
    clearTimeout(waiting);
    let behavior: unknown;
    try { behavior = record(record(record(JSON.parse(answer) as unknown).hookSpecificOutput).decision).behavior; } catch { behavior = undefined; }
    if (behavior !== "allow" && callId !== undefined) refused.add(callId);
    return behavior === "allow";
  };

  const permission = async (id: string, params: Json): Promise<void> => {
    const uses = Array.isArray(params.toolUses) ? params.toolUses.map(record) : [];
    const offered = Array.isArray(params.options) && params.options.some((option) => record(option).value === "proceed_once");
    let yes = uses.length > 0 && offered;
    for (const use of uses) if (yes) yes = await askOne(use); else { const callId = text(record(use.toolUse).id); if (callId !== undefined) refused.add(callId); }
    if (!yes) saidNo = true;
    write({ type: "response", id, result: { selectedOption: yes ? "proceed_once" : "cancel" } });
  };

  /** Droid's own questions go to the person in Connect, and the answers come back in Droid's shape. */
  const question = async (id: string, params: Json): Promise<void> => {
    const asked = (Array.isArray(params.questions) ? params.questions : []).map(record);
    const shown = asked.map((each) => {
      const options = Array.isArray(each.options) ? each.options : []; const about = Array.isArray(each.optionDescriptions) ? each.optionDescriptions : [];
      return { ...text(each.topic) === undefined ? {} : { topic: text(each.topic) }, question: text(each.question) ?? "", options: options.flatMap((label, at) => text(label) === undefined ? [] : [{ label: text(label)!, ...text(about[at]) === undefined ? {} : { description: text(about[at])! } }]) };
    });
    const waiting = setTimeout(() => io.tell("Droid asks you a question. Answer in Connect."), 1_500);
    const answer = await held(hook({ hook_event_name: "AskUser", tool_name: "AskUser", tool_input: { questions: shown }, ...text(params.toolCallId) === undefined ? {} : { tool_use_id: text(params.toolCallId) } }, 0));
    clearTimeout(waiting);
    let answers: unknown;
    try { answers = record(JSON.parse(answer) as unknown).answers; } catch { answers = undefined; }
    const given = Array.isArray(answers) && answers.length === asked.length && answers.every((each) => typeof each === "string") ? answers as string[] : undefined;
    write({ type: "response", id, result: given === undefined ? { cancelled: true, answers: [] } : { answers: asked.map((each, at) => ({ index: typeof each.index === "number" ? each.index : at + 1, question: text(each.question) ?? "", answer: given[at]! })) } });
  };

  const notified = (note: Json): void => {
    const type = note.type;
    if (type === "tool_call") {
      const toolUse = record(note.toolUse); const id = text(toolUse.id); const input = record(toolUse.input); const tool = text(toolUse.name);
      // Droid sends a call first with no input yet, then again once its input is whole.
      if (id === undefined || tool === undefined || calls.has(id) || Object.keys(input).length === 0) return;
      calls.set(id, { tool, input });
      void hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id }, 5_000);
    } else if (type === "tool_result") {
      const id = text(note.toolUseId); const call = id === undefined ? undefined : calls.get(id);
      if (id === undefined || call === undefined || refused.has(id)) return;
      const shown = typeof note.content === "string" ? note.content.slice(0, 16_000) : note.content;
      void hook({ hook_event_name: note.isError === true ? "PostToolUseFailure" : "PostToolUse", tool_name: call.tool, tool_input: call.input, tool_use_id: id, ...note.isError === true ? { error: shown } : { tool_response: shown } }, 5_000);
    } else if (type === "create_message") {
      const message = record(note.message);
      if (message.role !== "assistant") return;
      const said = (Array.isArray(message.content) ? message.content : []).map(record).filter((part) => part.type === "text").map((part) => text(part.text) ?? "").join("");
      if (said.length > 0) io.say(said);
    } else if (type === "error") io.tell(text(note.message) ?? text(record(note.error).message) ?? "Droid reported an error.");
    else if (type === "agent_turn_completed") {
      code = note.reason === "completed" ? 0 : 1;
      if (saidNo) io.tell("Droid stopped, as the answer in Connect was no.");
      void queue.then(() => { stdin.end(); setTimeout(() => turn ? turn.stop() : child.kill("SIGTERM"), 2_000).unref(); });
    }
  };

  const line = (raw: string): void => {
    let message: Json;
    try { message = record(JSON.parse(raw) as unknown); } catch { return; }
    if (typeof message.factoryProtocolVersion === "string") protocol = message.factoryProtocolVersion;
    const error = record(message.error);
    if ((message.id === "initialize" || message.id === "message") && text(error.message) !== undefined) { io.tell(`Droid did not start: ${text(error.message)!}`); stdin.end(); return; }
    if (message.id === "initialize" && message.result !== undefined) {
      session = text(record(message.result).sessionId) ?? session;
      write({ type: "request", id: "message", method: "droid.add_user_message", params: { text: prompt } });
      return;
    }
    if (message.type === "request" && typeof message.id === "string") {
      if (message.method === "droid.request_permission") void permission(message.id, record(message.params));
      else if (message.method === "droid.ask_user") void question(message.id, record(message.params));
      else write({ type: "response", id: message.id, error: { code: -32601, message: "Enclavis Connect does not answer this request." } });
      return;
    }
    if (message.method === "droid.session_notification") notified(record(record(message.params).notification));
  };

  return await new Promise<number>((done) => {
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) { const raw = pending.slice(0, at); pending = pending.slice(at + 1); line(raw); }
    });
    const stop = (): void => { if (turn) turn.stop(); else child.kill("SIGTERM"); };
    if (!turn) io.signal.addEventListener("abort", stop, { once: true });
    child.on("error", () => { io.tell("Connect could not start Droid."); });
    child.on("close", () => { io.signal.removeEventListener("abort", stop); void queue.then(() => done(code), () => done(1)); });
    if (io.signal.aborted) stop();
    write({ type: "request", id: "initialize", method: "droid.initialize_session", params: { machineId: "enclavis-connect", cwd: plan.cwd, autonomyLevel: "off", ...plan.modelId === undefined ? {} : { modelId: plan.modelId }, ...plan.reasoningEffort === undefined ? {} : { reasoningEffort: plan.reasoningEffort } } });
  });
};

/** `enclavis-connect run droid`: Droid's words on stdout, Connect's notes on stderr, the hooks over the owner's socket, and Ctrl-C ends it. */
export const runDroidHosted = async (argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string, socketPath = controlSocketPath()): Promise<number> => {
  const ending = new AbortController();
  const stop = (): void => ending.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try {
    return await hostDroid(argv, env, cwd, { say: (said) => process.stdout.write(`${said}\n`), tell: (note) => console.error(note), hook: (body, timeoutMs) => sendHarnessHook("droid", socketPath, body, timeoutMs), signal: ending.signal, stdin: true });
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
};
