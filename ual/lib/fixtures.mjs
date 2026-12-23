// Loopback stand ins the journeys set up as preconditions. They are not Connect and not a real model.
// model: an OpenAI compatible chat and Responses server. It answers Connect's own attach checks the way a working
//   model would, and otherwise echoes what it was sent, so a resumed session shows its history.
//   Set model.skipToolCheck and it answers the tool check without calling the tool, so that check fails.
//   Set model.reply to a function of the request; a text it returns is the answer, as a scripted model would say it,
//   and { call: { name, arguments } } is the one tool call it makes.
//   Asked to "Run the shell command `x`", it calls the harness's own shell tool once with x; "outside the sandbox" makes Codex ask first.
//   With "tell me what it printed", it then says the last line the command printed.
//   Asked to "Create the file `x` that says `y`", it calls Droid's Create tool once.
//   Asked to "Ask me which plan, `a` or `b`", it calls Droid's AskUser tool once, then says what came back.
//   Asked to "Use the read tool to read `x`", it calls the read tool with x, then streams the file's lines back.
//   Asked to "Write a N word story about x", it streams about N words, one at a time, until stopped.
// notes: a small OpenAPI tool service that counts every call it serves.
// tracker: a larger OpenAPI service of 40 tools, the size of a real issue tracker, that answers every call the same.
import { createServer } from "node:http";

const json = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
const text = (message) => typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(" ");
// Each harness words Connect's tool check its own way. Some name the tool, Hermes does not.
const canary = / with (?:these exact JSON arguments|exactly th(?:is|ese) JSON(?: arguments)?|this exact JSON): (\{.*\})\. Do not/s;
const named = /named (\S+) (?:now )?with/;
// The plain words ask the harness journeys type.
const noteAsk = /add a note to our Team notes that says: (.+?)\. Then tell me/;

const parse = (raw) => { try { return JSON.parse(raw); } catch { return JSON.parse(JSON.parse(`"${raw}"`)); } };
// Codex may group a tool server's tools under a namespace; the prompt names the tool alone.
const direct = (sent) => (sent.tools ?? []).flatMap((each) => each.type === "namespace" ? (each.tools ?? []).map((inner) => ({ ...inner, namespace: each.name })) : [each.function ?? each]);
// Hermes 1.0 keeps MCP tools out of the list, names them in its tool_search bridge, and calls them through tool_call.
const bridged = (sent) => {
  const tools = direct(sent);
  const listing = tools.find((tool) => tool.name === "tool_search")?.description ?? "";
  return tools.some((tool) => tool.name === "tool_call") ? [...new Set(listing.match(/\bmcp__\w+/g) ?? [])].map((name) => ({ name, via: "tool_call" })) : [];
};
// Droid 1.33 keeps MCP tools out of the list until ToolSearch loads them by the names in its Deferred tools reminder.
const deferred = (sent) => {
  const tools = direct(sent);
  const listing = /Deferred tools:\n((?:[\w-]+\n?)+)/.exec((sent.messages ?? []).map(text).join("\n"))?.[1] ?? "";
  return tools.some((tool) => tool.name === "ToolSearch") ? listing.split("\n").filter((name) => name && !tools.some((tool) => tool.name === name)).map((name) => ({ name, via: "ToolSearch" })) : [];
};
const offered = (sent) => [...direct(sent), ...bridged(sent), ...deferred(sent)];
const calledName = (call) => call.function?.name === "tool_call" ? parse(call.function.arguments ?? "{}").name ?? "" : call.function?.name ?? "";
const throughBridge = (sent, answer) => {
  const bridge = answer.call && [...bridged(sent), ...deferred(sent)].find((tool) => tool.name === answer.call.name);
  if (bridge?.via === "ToolSearch") return { call: { name: "ToolSearch", arguments: JSON.stringify({ query: `select:${bridge.name}` }) } };
  return bridge ? { call: { name: bridge.via, arguments: JSON.stringify({ name: bridge.name, arguments: JSON.parse(answer.call.arguments) }) } } : answer;
};
// Connect's own tool of this kind, as this harness names it: enclavis-connect_search, mcp__enclavis-connect__search and so on.
const fullName = (tool) => `${tool.namespace ?? ""}${tool.name}`;
// A call to an offered tool, in the namespace Codex grouped it under.
const callOf = (tool, input) => ({ name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(input) });
const own = (sent, kind) => offered(sent).find((tool) => new RegExp(`connect.*${kind}$`).test(fullName(tool)));
// The first tool in a search result, read from whatever text the harness wrapped it in.
const found = (value, revision) => {
  if (typeof value === "string") { const start = value.indexOf("{"); try { return start < 0 ? undefined : found(JSON.parse(value.slice(start, value.lastIndexOf("}") + 1)), revision); } catch { return undefined; } }
  if (Array.isArray(value)) { for (const each of value) { const hit = found(each, revision); if (hit) return hit; } return undefined; }
  if (typeof value !== "object" || value === null) return undefined;
  const held = value.catalogueRevision ?? value.authorityRevision ?? revision;
  if (typeof value.path === "string" && typeof value.address === "object") return { path: value.path, address: value.address, catalogueRevision: held };
  return found(Object.values(value), held);
};
/** The file's own lines from a read tool's result, without its line numbers and wrapping tags. */
const fileLines = (result) => result.split("\n").map((line) => line.replace(/<\/?[a-z]+>/g, "").replace(/^\s*\d+[|:]\s?/, "").trim())
  .filter((line) => line && !line.startsWith("(") && !line.startsWith("/") && line !== "file").join(" ");
/** A story of about that many words, the same every time. */
const tell = (words, about) => Array.from({ length: Math.ceil(words / 12) }, (_, index) => `Night ${index + 1}: ${about} climbed to the light and watched the sea.`).join(" ");

// The person's own words: a harness may add a user message that holds only its own reminder.
const asks = (message) => message.role === "user" && !/^\s*<system-reminder>/.test(text(message));

// The plain words ask: search Connect, invoke the tool it found, then say what came back.
// On Connect's code surface invoke is refused or not offered, so the call goes in one execute program.
const noteSteps = (sent, note) => {
  const messages = sent.messages ?? [];
  const since = messages.slice(messages.findLastIndex(asks) + 1);
  const called = since.flatMap((message) => message.tool_calls ?? []).map(calledName);
  const last = text(messages.at(-1));
  const search = own(sent, "search"); const invoke = own(sent, "invoke");
  const program = offered(sent).find((tool) => /(?:connect.*execute|conductor_run)$/.test(fullName(tool)));
  if (!search || (!invoke && !program)) return { say: `No Enclavis Connect tools were offered. Offered: ${offered(sent).map((tool) => tool.name).join(", ")}` };
  const refused = /not offered here/.test(last);
  if (called.includes(program?.name) || (called.includes(invoke?.name) && !refused)) return { say: /saved\W{0,8}true/.test(last) ? "The note was saved." : `The note was not saved: ${last.slice(0, 300)}` };
  if (!called.includes(search.name)) return { call: callOf(search, { text: "note", resourceKind: "tool" }) };
  const tool = since.filter((message) => message.role === "tool").map((message) => found(text(message))).find(Boolean);
  if (!tool) return { say: `Search found no tool: ${last.slice(0, 300)}` };
  if (invoke && !refused) {
    const target = invoke.parameters?.properties?.path ? { path: tool.path } : { address: tool.address, catalogueRevision: tool.catalogueRevision };
    return { call: callOf(invoke, { ...target, input: { body: { text: note } } }) };
  }
  if (!program) return { say: `The note was not saved: ${last.slice(0, 300)}` };
  return { call: callOf(program, { code: `return await catalogue.invoke({ path: ${JSON.stringify(tool.path)}, input: { body: { text: ${JSON.stringify(note)} } } });` }) };
};

const reply = (sent, model) => throughBridge(sent, replyDirect(sent, model));
const replyDirect = (sent, model) => {
  const scripted = model.reply?.(sent);
  if (scripted) return scripted.call ? scripted : { say: scripted };
  const messages = sent.messages ?? [];
  const asked = messages.filter(asks).map(text);
  const note = noteAsk.exec(asked.at(-1) ?? "");
  if (note) return noteSteps(sent, note[1]);
  const tools = offered(sent);
  const tool = canary.exec(asked.at(-1) ?? "");
  const name = named.exec(asked.at(-1) ?? "")?.[1];
  const invoke = tools.find((each) => each.name === name || each.name?.endsWith(`_${name}`)) ?? own(sent, "invoke") ?? (name && { name });
  // OpenCode may hand the prompt over JSON quoted, so the arguments can arrive escaped once.
  // A tool ToolSearch has just loaded is called next, as the ask still stands.
  const loaded = messages.at(-1)?.role === "tool" && messages.at(-2)?.tool_calls?.some((call) => call.function?.name === "ToolSearch");
  if (tool && invoke && !model.skipToolCheck && (messages.at(-1)?.role === "user" || loaded)) return { call: callOf(invoke, parse(tool[1])) };
  const shell = /Run the shell command `([^`]+)`/.exec(asked.at(-1) ?? "");
  const shellTool = tools.map((each) => each.name).find((each) => ["exec_command", "shell", "bash", "Execute"].includes(each));
  // Codex's shell takes the command as words, OpenCode 2's as one string: its schema says which.
  const shellWords = (tools.find((each) => each.name === shellTool)?.parameters?.properties?.command?.type ?? "array") === "array";
  // Asked to run it "outside the sandbox", Codex's shell asks the person first.
  const outside = /outside the sandbox/.test(asked.at(-1) ?? "") ? { sandbox_permissions: "require_escalated", justification: `Run ${shell?.[1]} outside the sandbox?` } : {};
  // Droid's Execute refuses a call with no riskLevel.
  const shellInput = (command) => shellTool === "exec_command" ? { cmd: command, ...outside } : shellTool === "shell" && shellWords ? { command: ["bash", "-lc", command] } : shellTool === "Execute" ? { command, riskLevel: "low", summary: "Run the command asked for" } : { command, description: command };
  if (shell && shellTool && messages.at(-1)?.role === "user") return { call: { name: shellTool, arguments: JSON.stringify(shellInput(shell[1])) } };
  const create = /Create the file `([^`]+)` that says `([^`]+)`/.exec(asked.at(-1) ?? "");
  if (create && tools.some((each) => each.name === "Create") && messages.at(-1)?.role === "user") return { call: { name: "Create", arguments: JSON.stringify({ file_path: create[1], content: create[2] }) } };
  const choice = /Ask me which plan, `([^`]+)` or `([^`]+)`/.exec(asked.at(-1) ?? "");
  if (choice && tools.some((each) => each.name === "AskUser") && messages.at(-1)?.role === "user") return { call: { name: "AskUser", arguments: JSON.stringify({ questions: [{ question: "Which plan should new users start on?", header: "Plan", options: [{ label: choice[1], description: `Start on ${choice[1]}` }, { label: choice[2], description: `Start on ${choice[2]}` }], multiSelect: false }] }) } };
  if (choice && messages.at(-1)?.role === "tool") return { say: `You answered: ${text(messages.at(-1)).replace(/\s+/g, " ").trim().slice(0, 300)}` };
  const read = /Use the read tool to read `([^`]+)`/.exec(asked.at(-1) ?? "");
  const readTool = (sent.tools ?? []).find((each) => (each.function?.name ?? each.name) === "read");
  if (read && readTool && messages.at(-1)?.role === "user") {
    const key = (readTool.function?.parameters ?? readTool.parameters)?.required?.[0] ?? "filePath";
    const folder = /Working directory: (\S+)/.exec(messages.filter((message) => message.role === "system").map(text).join("\n"))?.[1];
    return { call: { name: "read", arguments: JSON.stringify({ [key]: folder ? `${folder}/${read[1]}` : read[1] }) } };
  }
  if (read && messages.at(-1)?.role === "tool") return { say: `${read[1]} says: ${fileLines(text(messages.at(-1)))}`, everyMs: 300 };
  const story = /Write a (\d+) word story about ([^."]+)/.exec(asked.at(-1) ?? "");
  if (story && tools.length > 0 && messages.at(-1)?.role === "user") return { say: tell(Number(story[1]), story[2]), everyMs: 150 };
  if (messages.at(-1)?.role === "tool" && /tell me what it printed/.test(asked.at(-1) ?? "")) return { say: `It printed ${text(messages.at(-1)).trim().split("\n").at(-1)}` };
  if (messages.at(-1)?.role === "tool" || /single word ok/.test(asked.at(-1) ?? "")) return { say: "ok" };
  return { say: `Resumed with ${messages.length} messages. Earlier asks: ${asked.slice(0, -1).map((ask) => ask.slice(0, 80)).join(" | ")}` };
};

const answer = (response, sent, model, state) => {
  const { say, call, everyMs } = reply(sent, state);
  const id = `chatcmpl-${Date.now()}`;
  const toolCalls = call ? [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: call.name, arguments: call.arguments } }] : undefined;
  const finish = call ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
  if (!sent.stream) return json(response, 200, { id, object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: say ?? null, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage });
  const chunk = (choices, extra = {}) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, choices, ...extra })}\n\n`;
  const end = chunk([{ index: 0, delta: {}, finish_reason: finish }]) + chunk([], { usage }) + "data: [DONE]\n\n";
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (!everyMs) return response.end(chunk([{ index: 0, delta: { role: "assistant", ...(say ? { content: say } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: null }]) + end);
  // A slow reply streams one word at a time, as a model does, until it is done or the harness stops it.
  const words = say.split(" ");
  const timer = setInterval(() => {
    if (words.length === 0) { clearInterval(timer); return response.end(end); }
    response.write(chunk([{ index: 0, delta: { role: "assistant", content: `${words.shift()} ` }, finish_reason: null }]));
  }, everyMs);
  response.on("close", () => clearInterval(timer));
};

// The Responses API, as Pi and Codex speak it: the same replies, read from and written as Responses items.
const asChat = (sent) => ({ ...sent, messages: [...(sent.instructions ? [{ role: "system", content: sent.instructions }] : []), ...(typeof sent.input === "string" ? [{ role: "user", content: sent.input }] : sent.input ?? []).map((item) =>
  item.type === "function_call_output" ? { role: "tool", content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "") }
  : item.type === "function_call" ? { role: "assistant", content: "", tool_calls: [{ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } }] }
  : { role: item.role === "developer" ? "system" : item.role, content: typeof item.content === "string" ? item.content : (item.content ?? []).map((part) => ({ text: part.text ?? "" })) })] });
const answerResponses = (response, sent, model, state) => {
  const { say, call, everyMs } = reply(asChat(sent), state);
  const id = `resp_${Date.now()}`;
  const item = call ? { type: "function_call", id: `fc_${Date.now()}`, call_id: `call_${Date.now()}`, name: call.name, ...(call.namespace ? { namespace: call.namespace } : {}), arguments: call.arguments, status: "completed" }
    : { type: "message", id: `msg_${Date.now()}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: say, annotations: [] }] };
  const done = { id, object: "response", created_at: 0, status: "completed", model, output: [item], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } };
  if (!sent.stream) return json(response, 200, done);
  const event = (type, body) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
  response.writeHead(200, { "content-type": "text/event-stream" });
  const opening = event("response.created", { response: { ...done, status: "in_progress", output: [] } })
    + event("response.output_item.added", { output_index: 0, item: call ? { ...item, arguments: "" } : { ...item, content: [] } });
  const closing = event("response.output_item.done", { output_index: 0, item }) + event("response.completed", { response: done });
  if (everyMs && !call) {
    // A slow reply streams one word at a time, as a model does, until it is done or the harness stops it.
    response.write(opening);
    const words = say.split(" ");
    const timer = setInterval(() => {
      if (words.length === 0) { clearInterval(timer); return response.end(event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text: say }) + closing); }
      response.write(event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: `${words.shift()}${words.length > 0 ? " " : ""}` }));
    }, everyMs);
    return response.on("close", () => clearInterval(timer));
  }
  response.end(opening
    + (call ? event("response.function_call_arguments.delta", { output_index: 0, item_id: item.id, delta: call.arguments }) + event("response.function_call_arguments.done", { output_index: 0, item_id: item.id, arguments: call.arguments })
      : event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: say }) + event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text: say }))
    + closing);
};

const notesApi = (origin) => ({
  openapi: "3.0.3", info: { title: "Team notes", version: "1.0.0" }, servers: [{ url: origin }],
  paths: { "/notes": {
    post: {
      operationId: "add_note", summary: "Add a note to the team notes",
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } } },
      responses: { 200: { description: "The saved note", content: { "application/json": { schema: { type: "object" } } } } },
    },
    get: {
      operationId: "list_notes", summary: "List the team notes",
      responses: { 200: { description: "Every note", content: { "application/json": { schema: { type: "object" } } } } },
    },
  } },
});

const things = ["issue", "project", "cycle", "label", "comment", "member", "team", "milestone"];
const fields = { type: "object", properties: { title: { type: "string", description: "A short title" }, body: { type: "string", description: "The full text" }, owner: { type: "string", description: "Who owns it" }, due: { type: "string", description: "When it is due, as a date" } } };
const ok = { 200: { description: "Done", content: { "application/json": { schema: { type: "object" } } } } };
const id = [{ name: "id", in: "path", required: true, schema: { type: "string" }, description: "Its id" }];
const trackerApi = (origin) => ({
  openapi: "3.0.3", info: { title: "Team tracker", version: "1.0.0" }, servers: [{ url: origin }],
  paths: Object.fromEntries(things.flatMap((thing) => [
    [`/tracker/${thing}s`, {
      get: { operationId: `list_${thing}s`, summary: `List every ${thing} in the tracker, newest first`, parameters: [{ name: "query", in: "query", schema: { type: "string" }, description: "Words to match" }], responses: ok },
      post: { operationId: `create_${thing}`, summary: `Create a ${thing} in the tracker`, requestBody: { required: true, content: { "application/json": { schema: { ...fields, required: ["title"] } } } }, responses: ok },
    }],
    [`/tracker/${thing}s/{id}`, {
      get: { operationId: `get_${thing}`, summary: `Read one ${thing} from the tracker`, parameters: id, responses: ok },
      patch: { operationId: `update_${thing}`, summary: `Change a ${thing} in the tracker`, parameters: id, requestBody: { required: true, content: { "application/json": { schema: fields } } }, responses: ok },
      delete: { operationId: `delete_${thing}`, summary: `Delete a ${thing} from the tracker`, parameters: id, responses: ok },
    }],
  ])),
});

/** Starts both stand ins on loopback. model.calls and notes.saved record what each one served. */
export const startFixtures = () => new Promise((resolve) => {
  const state = { model: { calls: [] }, notes: { saved: [], listed: 0 } };
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const sent = raw ? JSON.parse(raw) : {};
      if (request.method === "GET" && request.url.endsWith("/models")) return json(response, 200, { object: "list", data: [...new Set(["echo", ...(state.model.ids ?? [])])].map((id) => ({ id, object: "model", owned_by: "ual" })) });
      if (request.method === "POST" && request.url.endsWith("/chat/completions")) { state.model.calls.push(sent); return answer(response, sent, sent.model ?? "echo", state.model); }
      if (request.method === "POST" && request.url.endsWith("/responses")) { state.model.calls.push(sent); return answerResponses(response, sent, sent.model ?? "echo", state.model); }
      if (request.method === "GET" && request.url === "/openapi.json") return json(response, 200, notesApi(state.origin));
      if (request.method === "GET" && request.url === "/tracker.json") return json(response, 200, trackerApi(state.origin));
      if (request.url.startsWith("/tracker/")) return json(response, 200, { done: true });
      if (request.method === "GET" && request.url === "/notes") { state.notes.listed += 1; return json(response, 200, { notes: state.notes.saved.map((note, index) => ({ id: index + 1, text: note.text })) }); }
      if (request.method === "POST" && request.url === "/notes") { state.notes.saved.push(sent); return json(response, 200, { saved: true, id: state.notes.saved.length, text: sent.text }); }
      return json(response, 404, { error: { message: "not found" } });
    });
  });
  server.listen(0, "127.0.0.1", () => {
    state.origin = `http://127.0.0.1:${server.address().port}`;
    state.stop = () => new Promise((done) => server.close(done));
    resolve(state);
  });
});
