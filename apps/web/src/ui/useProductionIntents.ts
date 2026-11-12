import type { Option } from "../flows/types";
import type { Place } from "../data/places";
import type { Service } from "../data/catalogue";
import type { Thing, World } from "../data/types";
import type { AccessControl } from "../data/types";
import type { ProductIntent } from "../product-control";
import { inApp } from "../product-control/plain";

export function useProductionIntents({ world, readOnly, desktop, onProductIntent }: { world: World; readOnly: boolean; desktop: boolean; onProductIntent?: (intent: ProductIntent) => void }) {
  const modelIntent = (option: Option): ProductIntent => {
    const place = option as Option & Pick<Place, "address" | "wire" | "signIn" | "plan" | "unavailable">;
    return {
      kind: "add_model", provider: option.name, label: option.name,
      ...(place.address ? { endpoint: place.address } : {}),
      ...(place.wire ? { wireProfile: place.wire } : {}),
      ...(place.signIn && place.plan ? { signIn: { profile: place.signIn, plan: place.plan } } : {}),
      ...(place.unavailable ? { unavailableReason: `${place.unavailable} Choose another provider to add.` } : {}),
    };
  };
  const toolIntent = (option: Option): ProductIntent => {
    if (option.manual === true) return { kind: "add_tool_source" };
    /* A registry row carries the door Connect knows for it on `known`, so the
       row and the service it stands for are read as one. */
    const known = (option as Option & { known?: Pick<Service, "kind" | "address"> }).known;
    const kind = option.kind ?? known?.kind;
    const address = option.address ?? known?.address;
    const protocol = kind === "MCP over HTTP" ? "mcp" : kind === "OpenAPI 3.0" || kind === "OpenAPI 3.1" ? "openapi" : kind === "GraphQL" ? "graphql" : kind === "Google Discovery" ? "discovery" : undefined;
    return protocol ? { kind: "add_tool_source", protocol, ...(typeof address === "string" ? { source: address } : {}), label: option.name } : { kind: "add_tool_source", label: option.name, unavailableReason: kind === "Command line" ? "Connect cannot add a command line tool from this list yet. Add it to one of your agents first, then bring it in with Import from your agents." : `Connect does not have an address for ${option.name}, so it cannot add it from this list. If you know its address, use Add it manually at the end of the list.` };
  };
  const connectionControl = readOnly && onProductIntent ? (kind: "reauthorize" | "disconnect", thing: Thing, keeps?: string) => { if (thing.control) onProductIntent({ kind, authorityId: thing.control.authorityId, connectionId: thing.control.connectionId, label: thing.name, ...(kind === "disconnect" && keeps ? { keeps } : {}) }); } : undefined;
  const agentIntent = (thing: Thing, requested?: "attach" | "detach" | "update"): ProductIntent => {
    const control = thing.agentControl;
    if (!control) return { kind: "agent_action", command: "attach", agentId: "", label: thing.name, unavailableReason: `Connect does not know how to set up ${thing.name} yet, so it cannot attach it. Check for a Connect update, then try again.` };
    if (!control.supported) return { kind: "agent_action", command: "attach", agentId: control.agentId, label: thing.name, unavailableReason: `This version of ${thing.name} does not work with Connect. Update ${thing.name} to its newest version, then try again.` };
    const requestedCommand = control.needsRepair && requested !== "detach" && requested !== "update" ? "repair" : requested ?? (!control.attached ? "attach" : control.updateAvailable ? "update" : "detach");
    const command = requestedCommand === "attach" && !control.attached && control.modelCapable && (world.models.rows ?? []).some((model) => model.modelControl?.enabled === true) && (!control.toolsCapable || world.connections.marks.length === 0)
      ? "attach_model"
      : requestedCommand;
    return (command === "attach" || command === "attach_model") && !control.installed ? { kind: "agent_action", command, agentId: control.agentId, label: thing.name, unavailableReason: `Install ${thing.name} on this Mac first. Then Connect can attach it.` } : { kind: "agent_action", command, agentId: control.agentId, label: thing.name };
  };
  const agentControl = readOnly && onProductIntent ? (thing: Thing, command?: "attach" | "detach" | "update") => onProductIntent(agentIntent(thing, command)) : undefined;
  const accessIntent = readOnly && onProductIntent ? (access: AccessControl) => onProductIntent({ kind: "access_change", access }) : undefined;
  const openWorkbench = (selected?: Thing) => {
    if (!onProductIntent) return;
    const candidates = (selected ? [selected] : world.agents.marks).flatMap((thing) => thing.agentControl?.attached && thing.agentControl.workbenchEligible ? [{ agentId: thing.agentControl.agentId, label: thing.name }] : []);
    onProductIntent(!desktop ? { kind: "workbench_open", unavailableReason: inApp("This page cannot open a Workbench, because the Workbench opens in its own window on this Mac.") } : candidates.length ? { kind: "workbench_open", candidates } : { kind: "workbench_open", unavailableReason: "None of your attached agents can open in the Workbench. Attach an agent that can, then try again." });
  };
  return { modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench };
}
