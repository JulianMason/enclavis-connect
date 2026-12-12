// Shared preconditions, each done the way a headless owner does it: typed control changes.
import { fail } from "./scratch.mjs";

const applied = (change, what) => {
  if (change.result.status !== "applied") fail(`${what} was not applied: ${change.result.reason ?? change.result.status}.`, change.paths);
  return change.paths;
};

/** Adds the Team notes tool service as a Connect connection. */
export const connectNotes = async (ctx, fixtures) => applied(await ctx.change("add-notes", "connections.add", { kind: "add_tool_source", protocol: "openapi", source: `${fixtures.origin}/openapi.json`, label: "Team notes", credential: { kind: "none" } }), "Adding Team notes");

/** Adds the Team tracker tool service, 40 tools, as a Connect connection. */
export const connectTracker = async (ctx, fixtures) => applied(await ctx.change("add-tracker", "connections.add", { kind: "add_tool_source", protocol: "openapi", source: `${fixtures.origin}/tracker.json`, label: "Team tracker", credential: { kind: "none" } }), "Adding Team tracker");

/** Adds the loopback model and the Team notes tool service as Connect connections. */
export const connectModelAndNotes = async (ctx, fixtures) => [
  ...applied(await ctx.change("add-model", "connections.add", { kind: "add_model", provider: "openai-compatible", endpoint: `${fixtures.origin}/v1`, label: "UAL model", credential: { kind: "none" } }), "Adding the model"),
  ...await connectNotes(ctx, fixtures),
];

/** Attaches a harness. Connect runs its own model and tool checks before it keeps the change. */
export const attach = async (ctx, agentId) => applied(await ctx.change(`attach-${agentId}`, "agents.attach", { kind: "attach", agentId }, { timeoutMs: 300_000 }), `Attaching ${agentId}`);
