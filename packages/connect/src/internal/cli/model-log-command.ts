import type { ModelDebugLogV1 } from "../agents/model-debug-log.js";
import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect model-log <connection> [--on <1 to 1440 minutes>|--off] [--json]";

/** Turns a model connection's raw request log on for a while, or off, and prints what it holds. */
export const runModelLogCommand = async (args: readonly string[]): Promise<number> => {
  const connectionId = args[0];
  let minutes: number | undefined;
  let json = false;
  if (connectionId === undefined || connectionId.startsWith("--")) { console.error(usage); return 2; }
  for (let index = 1; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--json") json = true;
    else if (flag === "--off") minutes = 0;
    else if (flag === "--on" && /^[0-9]{1,4}$/.test(args[index + 1] ?? "") && Number(args[index + 1]) >= 1 && Number(args[index + 1]) <= 1440) { minutes = Number(args[index + 1]); index += 1; }
    else { console.error(usage); return 2; }
  }
  const log = await requestControl("connections.debug_log", minutes === undefined ? "query" : "commit", { connectionId, ...(minutes === undefined ? {} : { minutes }) }) as ModelDebugLogV1;
  if (json) { process.stdout.write(`${JSON.stringify(log, null, 2)}\n`); return 0; }
  const state = log.onUntil === undefined ? "The request log is off." : `The request log is on until ${log.onUntil.replace("T", " ").slice(0, 19)}.`;
  const lines = log.records.map((record) => [
    `${record.at.replace("T", " ").slice(0, 19)}  ${record.method} ${record.url}  ${record.status ?? "no answer"}${record.failure === undefined ? "" : `  ${record.failure}`}`,
    `  sent ${record.requestBytes} bytes: ${record.requestBody}`,
    ...(record.responseBody === undefined ? [] : [`  got ${record.responseBytes ?? 0} bytes: ${record.responseBody}`]),
  ].join("\n"));
  process.stdout.write(`${state}\n${lines.length === 0 ? "No requests kept." : `${lines.join("\n")}\nShowing ${lines.length} requests, newest first.`}\n`);
  return 0;
};
