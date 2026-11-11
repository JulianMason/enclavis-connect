import type { Option } from "../flows/types";
import type { Thing, World } from "../data/types";
import type { AccessControl } from "../data/types";
import type { ProductIntent } from "../product-control";

export function useProductionIntents({ world, readOnly, desktop, onProductIntent }: { world: World; readOnly: boolean; desktop: boolean; onProductIntent?: (intent: ProductIntent) => void }) {
  const productionAdd = (key: "models" | "connections") => {
    if (!readOnly || !onProductIntent) return false;
    onProductIntent(key === "models" ? { kind: "add_model" } : { kind: "add_tool_source" }); return true;
  };
  const modelIntent = (option: Option): ProductIntent => ({ kind: "add_model", provider: option.name, ...(typeof option.address === "string" ? { endpoint: option.address } : {}), label: option.name });
  const toolIntent = (option: Option): ProductIntent => {
    if (option.manual === true) return { kind: "add_tool_source" };
    const protocol = option.kind === "MCP over HTTP" ? "mcp" : option.kind === "OpenAPI 3.0" || option.kind === "OpenAPI 3.1" ? "openapi" : option.kind === "GraphQL" ? "graphql" : option.kind === "Google Discovery" ? "discovery" : undefined;
    return protocol ? { kind: "add_tool_source", protocol, ...(typeof option.address === "string" ? { source: option.address } : {}), label: option.name } : { kind: "add_tool_source", label: option.name, unavailableReason: option.kind === "Command line" ? "Command line sources are not supported by the current Product Control command." : "This catalogue entry does not carry a Product Control protocol mapping." };
  };
  const connectionControl = readOnly && onProductIntent ? (kind: "reauthorize" | "disconnect", thing: Thing) => { if (thing.control) onProductIntent({ kind, ...thing.control, label: thing.name }); } : undefined;
  const agentIntent = (thing: Thing, requested?: "attach" | "detach" | "update"): ProductIntent => {
    const control = thing.agentControl;
    if (!control) return { kind: "agent_action", command: "attach", agentId: "", label: thing.name, unavailableReason: "Connect did not report an owner identity for this agent." };
    if (!control.supported) return { kind: "agent_action", command: "attach", agentId: control.agentId, label: thing.name, unavailableReason: "This detected agent is not supported by the current Connect owner." };
    const requestedCommand = requested ?? (control.updateAvailable ? "update" : control.attached ? "detach" : "attach");
    const command = requestedCommand === "attach" && !control.attached && control.modelCapable && (world.models.rows ?? []).some((model) => model.modelControl?.selected === true) && (!control.toolsCapable || world.connections.marks.length === 0)
      ? "attach_model"
      : requestedCommand;
    return (command === "attach" || command === "attach_model") && !control.installed ? { kind: "agent_action", command, agentId: control.agentId, label: thing.name, unavailableReason: "Connect can only attach an agent after its owner reports it installed." } : { kind: "agent_action", command, agentId: control.agentId, label: thing.name };
  };
  const agentControl = readOnly && onProductIntent ? (thing: Thing, command?: "attach" | "detach" | "update") => onProductIntent(agentIntent(thing, command)) : undefined;
  const accessIntent = readOnly && onProductIntent ? (access: AccessControl) => onProductIntent({ kind: "access_change", access }) : undefined;
  const openWorkbench = (selected?: Thing) => {
    if (!onProductIntent) return;
    const candidates = (selected ? [selected] : world.agents.marks).flatMap((thing) => thing.agentControl?.attached && thing.agentControl.workbenchEligible ? [{ agentId: thing.agentControl.agentId, label: thing.name }] : []);
    onProductIntent(!desktop ? { kind: "workbench_open", unavailableReason: "Opening a Workbench needs Connect Desktop." } : candidates.length ? { kind: "workbench_open", candidates } : { kind: "workbench_open", unavailableReason: "No attached agent is currently compatible with the local Workbench." });
  };
  return { productionAdd, modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench };
}
