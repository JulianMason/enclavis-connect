// Loopback stand ins the journeys set up as preconditions. They are not Connect and not a real model.
// model: an OpenAI compatible chat server. It answers Connect's own attach checks the way a working
//   model would, and otherwise echoes what it was sent, so a resumed session shows its history.
//   Set model.skipToolCheck and it answers the tool check without calling the tool, so that check fails.
//   Asked to "Run the shell command `x`", it calls the harness's own shell tool once with x.
// notes: a small OpenAPI tool service that counts every call it serves.
import { createServer } from "node:http";

const json = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
const text = (message) => typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(" ");
const canary = /named (\S+_invoke) now with these exact JSON arguments: (\{.*\})\. Do not merely/s;

const parse = (raw) => { try { return JSON.parse(raw); } catch { return JSON.parse(JSON.parse(`"${raw}"`)); } };

const reply = (sent, model) => {
  const messages = sent.messages ?? [];
  const asked = messages.filter((message) => message.role === "user").map(text);
  const tool = canary.exec(asked.at(-1) ?? "");
  // OpenCode may hand the prompt over JSON quoted, so the arguments can arrive escaped once.
  if (tool && !model.skipToolCheck && messages.at(-1)?.role === "user") return { call: { name: tool[1], arguments: JSON.stringify(parse(tool[2])) } };
  const shell = /Run the shell command `([^`]+)`/.exec(asked.at(-1) ?? "");
  const shellTool = (sent.tools ?? []).map((each) => each.function?.name ?? each.name).find((name) => ["exec_command", "shell", "bash"].includes(name));
  if (shell && shellTool && messages.at(-1)?.role === "user") return { call: { name: shellTool, arguments: JSON.stringify(shellTool === "exec_command" ? { cmd: shell[1] } : shellTool === "shell" ? { command: ["bash", "-lc", shell[1]] } : { command: shell[1], description: shell[1] }) } };
  if (messages.at(-1)?.role === "tool" || /single word ok/.test(asked.at(-1) ?? "")) return { say: "ok" };
  return { say: `Resumed with ${messages.length} messages. Earlier asks: ${asked.slice(0, -1).map((ask) => ask.slice(0, 80)).join(" | ")}` };
};

const answer = (response, sent, model, state) => {
  const { say, call } = reply(sent, state);
  const id = `chatcmpl-${Date.now()}`;
  const toolCalls = call ? [{ index: 0, id: `call_${Date.now()}`, type: "function", function: call }] : undefined;
  const finish = call ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 };
  if (!sent.stream) return json(response, 200, { id, object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: say ?? null, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage });
  const chunk = (choices, extra = {}) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, choices, ...extra })}\n\n`;
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(chunk([{ index: 0, delta: { role: "assistant", ...(say ? { content: say } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: null }])
    + chunk([{ index: 0, delta: {}, finish_reason: finish }]) + chunk([], { usage }) + "data: [DONE]\n\n");
};

const notesApi = (origin) => ({
  openapi: "3.0.3", info: { title: "Team notes", version: "1.0.0" }, servers: [{ url: origin }],
  paths: { "/notes": { post: {
    operationId: "add_note", summary: "Add a note to the team notes",
    requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } } },
    responses: { 200: { description: "The saved note", content: { "application/json": { schema: { type: "object" } } } } },
  } } },
});

/** Starts both stand ins on loopback. model.calls and notes.saved record what each one served. */
export const startFixtures = () => new Promise((resolve) => {
  const state = { model: { calls: [] }, notes: { saved: [] } };
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const sent = raw ? JSON.parse(raw) : {};
      if (request.method === "GET" && request.url.endsWith("/models")) return json(response, 200, { object: "list", data: [{ id: "echo", object: "model", owned_by: "ual" }] });
      if (request.method === "POST" && request.url.endsWith("/chat/completions")) { state.model.calls.push(sent); return answer(response, sent, sent.model ?? "echo", state.model); }
      if (request.method === "GET" && request.url === "/openapi.json") return json(response, 200, notesApi(state.origin));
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
