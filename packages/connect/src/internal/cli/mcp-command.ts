import { request, type IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import { AGENT_METADATA } from "../agents/agent-adapter.js";
import { requestGrant, type AgentGrantV1 } from "../control/control-client.js";

const write = (message: unknown): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const idOf = (message: unknown): unknown => typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id : undefined;
const methodOf = (message: unknown): unknown => typeof message === "object" && message !== null ? (message as { method?: unknown }).method : undefined;

/**
 * `enclavis-connect mcp <harness>`: Connect's tools over stdio for a harness that cannot speak
 * HTTP MCP. Each line on standard input goes to Connect's local MCP address with that harness's
 * pass, and every answer, streamed or not, comes back as one line. It runs until input ends.
 */
export const runMcpCommand = async (args: readonly string[]): Promise<number> => {
  const agentId = args[0];
  if (args.length !== 1 || AGENT_METADATA.every(([id]) => id !== agentId)) {
    console.error(`Usage: enclavis-connect mcp <harness>\nHarnesses Connect can serve: ${AGENT_METADATA.map(([id]) => id).join(", ")}`);
    return 2;
  }
  // One pass is kept while it lasts, so a cancellation reaches Connect as the same caller as the call it names.
  let grant: AgentGrantV1 | undefined;
  const pass = async (): Promise<AgentGrantV1> => {
    if (grant === undefined || Date.parse(grant.expires_at) - Date.now() < 30_000) grant = await requestGrant(agentId!);
    return grant;
  };
  let protocolVersion: string | undefined;
  // The session id from initialize goes back on every later message, so Connect tells this session's calls from another's.
  let session: string | undefined;
  const forward = async (message: unknown): Promise<void> => {
    const id = idOf(message);
    try {
      const { model_origin: origin, token } = await pass();
      // The core client, not fetch: the app's connectd runs without a JIT, and fetch needs WebAssembly.
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const sent = request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...(protocolVersion === undefined ? {} : { "mcp-protocol-version": protocolVersion }), ...(session === undefined ? {} : { "mcp-session-id": session }) } }, resolve);
        sent.once("error", reject).end(JSON.stringify(message));
      });
      response.setEncoding("utf8");
      if (methodOf(message) === "initialize") session = response.headers["mcp-session-id"]?.toString();
      if (response.statusCode === 202) { response.resume(); return; }
      if (!(response.headers["content-type"] ?? "").includes("text/event-stream")) {
        let text = "";
        for await (const chunk of response) text += chunk as string;
        const answer = JSON.parse(text) as { id?: unknown; result?: { protocolVersion?: unknown } };
        // An answer Connect gave before it could read the message names no id; it answers this request.
        if (answer.id === null && id !== undefined) answer.id = id;
        if (methodOf(message) === "initialize" && typeof answer.result?.protocolVersion === "string") protocolVersion = answer.result.protocolVersion;
        write(answer);
        return;
      }
      let buffered = "";
      for await (const chunk of response) {
        buffered += chunk as string;
        let end: number;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const data = buffered.slice(0, end).split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          buffered = buffered.slice(end + 2);
          if (data.length > 0) write(JSON.parse(data));
        }
      }
    } catch (error) {
      const text = error instanceof Error && error.message.length > 0 ? error.message : "Connect did not answer.";
      if (id === undefined) console.error(`enclavis-connect mcp: ${text}`);
      else write({ jsonrpc: "2.0", id, error: { code: -32603, message: `Connect did not answer this request. Check that Connect is running and this harness is attached. ${text}` } });
    }
  };
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const open = new Set<Promise<void>>();
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    let message: unknown;
    try { message = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Connect could not read that message." } }); continue; }
    // Requests run side by side, so a cancellation or an elicitation answer is not stuck behind the call it belongs to.
    const sent = forward(message).finally(() => open.delete(sent));
    open.add(sent);
  }
  await Promise.all(open);
  return 0;
};
