import { createConnectClient } from "../../client.js";
import type { AgentSummaryV1, ControlStatusV1 } from "../../contracts/types.js";
import { AGENT_METADATA } from "../agents/agent-adapter.js";
import { serviceCommand } from "../lifecycle/connect-environment.js";

const agentState = (agent: AgentSummaryV1 | undefined): string =>
  agent === undefined || agent.detecting === true ? "Connect is still looking for it"
  : agent.attached ? "attached"
  : !agent.installed ? "not installed on this computer"
  : agent.supported === false ? `version ${agent.binaryVersion ?? "found"} is not one Connect can set up yet`
  : "installed, not attached";

const attachLine = (name: string, agent: AgentSummaryV1 | undefined): string => {
  const next = agent?.attached === true ? ` Start it with enclavis-connect run "${name}".`
    : agent?.installed === true && agent.supported !== false && agent.detecting !== true ? ` Attach it in Connect, then start it with enclavis-connect run "${name}".`
    : "";
  return `  ${name}: ${agentState(agent)}.${next}`;
};

/** Prints how an agent on this computer reaches Connect, and how to attach each agent Connect supports. */
export const runDocsCommand = async (args: readonly string[]): Promise<number> => {
  if (args.length > 0) { console.error("Usage: enclavis-connect docs"); return 2; }
  let status: ControlStatusV1 | undefined;
  try { status = await createConnectClient().status(); } catch { status = undefined; }
  const origin = status?.agent.modelOrigin;
  const agents = new Map((status?.product.agentAccess.agents ?? []).map((agent) => [agent.agentId, agent]));
  const lines = origin === undefined || origin.length === 0
    ? [`Connect is not running, so it has no local address yet. Start it with ${serviceCommand("start")}, then run enclavis-connect docs again.`]
    : [
      `Connect serves harnesses on this computer at ${origin}. Nothing outside this computer can reach it.`,
      "",
      "Models",
      `  OpenAI Chat Completions and Responses: ${origin}/v1`,
      `  Anthropic Messages: ${origin}/v1/messages`,
      `  Gemini: ${origin}/v1beta`,
      `  Model list: ${origin}/v1/models`,
      "Tools",
      `  MCP over streamable HTTP: ${origin}/mcp, one address for each Toolkit. Connect shows the full address when you attach a client.`,
      "",
      "Every request needs the pass Connect issues to that harness. A request without one is refused.",
      "Each answer's usage carries usage.enclavis: what Connect charged for the answer in cost_usd, or null and a reason when Connect has no price for the model. A Gemini answer carries it in usageMetadata.",
      "An enclavis/ model runs on your Enclavis account, which sets its cost, so Connect adds no usage.enclavis to its answers.",
    ];
  lines.push(
    "",
    "Attach a harness",
    "  Open Connect with enclavis-connect open, choose Harnesses, then Attach. Connect writes the harness's settings and checks that a model call and a tool call work before it reports the harness as attached.",
    ...AGENT_METADATA.map(([agentId, name]) => attachLine(name, agents.get(agentId))),
    "  Any other MCP app: choose Other MCP app in Connect and pick a Toolkit. Connect shows the address and the pass once.",
    "",
    "Other commands",
    "  enclavis-connect token <harness> prints a pass for a harness that asks for its key by running a command.",
    "  enclavis-connect run <harness> starts an attached harness with its pass in its environment. The pass ends when the harness ends.",
    "  enclavis-connect doctor says whether Connect is running and whether it starts at login.",
    "  enclavis-connect log shows recent tool calls.",
  );
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
};
