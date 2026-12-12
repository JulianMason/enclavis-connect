import { request } from "node:http";
import { controlEndpoint, controlSocketPath } from "../control/control-client.js";

/*
 * `connectd hook --harness <id>`: what each harness's hook runs. It hands the hook's JSON to Connect
 * over the owner's socket and prints Connect's answer. It always ends with exit 0 and quickly when
 * Connect is not running, so a harness works the same with or without Connect.
 */

const MOST_BYTES = 1_048_576;

const readInput = async (): Promise<string> => {
  let body = "";
  for await (const chunk of process.stdin) body += String(chunk);
  if (Buffer.byteLength(body) <= MOST_BYTES) return body;
  // A very large answer is only a preview in Activity, so it is left out rather than the call.
  try { const { tool_response: _response, ...rest } = JSON.parse(body) as Record<string, unknown>; return JSON.stringify({ ...rest, tool_response: "(too large to keep)" }); } catch { return ""; }
};

/** One hook call to Connect. Empty when Connect gives no decision, is not running, or takes longer than timeoutMs. 0 waits as long as Connect does. */
export const sendHarnessHook = (harness: string, socketPath: string, body: string, timeoutMs: number): Promise<string> => new Promise((resolve) => {
  const req = request({ agent: false, socketPath: controlEndpoint(socketPath), path: `/v1/control/harness-hook?harness=${encodeURIComponent(harness)}`, method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
    let answer = ""; res.setEncoding("utf8");
    res.on("data", (chunk: string) => { answer += chunk; });
    res.on("end", () => resolve(res.statusCode === 200 ? answer : ""));
    res.on("error", () => resolve(""));
  });
  req.setTimeout(timeoutMs, () => { req.destroy(); resolve(""); });
  req.on("error", () => resolve(""));
  req.end(body);
});

export const runHarnessHook = async (args: readonly string[]): Promise<void> => {
  const harnessAt = args.indexOf("--harness");
  const socketAt = args.indexOf("--socket");
  const harness = harnessAt < 0 ? undefined : args[harnessAt + 1];
  const body = await readInput();
  if (harness !== undefined && body.length > 0) {
    // A harness's own ask may wait for the person; every other hook only records, so it never slows the call.
    const asks = /"hook_event_name"\s*:\s*"PermissionRequest"/.test(body);
    const answer = await sendHarnessHook(harness, socketAt < 0 ? controlSocketPath() : args[socketAt + 1] ?? controlSocketPath(), body, asks ? 55_000 : 5_000);
    if (answer.length > 0) process.stdout.write(answer);
  }
  process.exitCode = 0;
};
