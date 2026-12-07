import type { Option } from "../flows/types";
import type { Place } from "../data/places";
import type { Service } from "../data/catalogue";
import type { Row } from "../data/registry";
import type { Thing, World } from "../data/types";
import type { AccessControl } from "../data/types";
import type { ProductIntent } from "../product-control";
import { inApp } from "../product-control/plain";
import { catalogueAddress } from "../data/catalogue-address";
import { KEY_PAGES } from "../data/key-pages";
import { THIS_MAC } from "../data/platform";

/* A registry row carries the door Connect knows for it on `known`, so the row
   and the service it stands for are read as one. No protocol means Connect
   cannot add the row from the list as it stands. Only the exact kinds below
   map to a protocol, so "OpenAPI 2.0" or any other OpenAPI is refused, and an
   address from the list passes the catalogue rule again here, at use. */
export const toolDoorOf = (option: Option) => {
  const known = (option as Option & { known?: Pick<Service, "kind" | "address"> }).known;
  const kind = option.kind ?? known?.kind;
  const listed = option.address ?? known?.address;
  const address = catalogueAddress(typeof listed === "string" ? listed : undefined);
  const protocol = kind === "MCP over HTTP" ? "mcp" as const : kind === "OpenAPI 3.0" || kind === "OpenAPI 3.1" ? "openapi" as const : kind === "GraphQL" ? "graphql" as const : kind === "Google Discovery" ? "discovery" as const : undefined;
  return { kind, address, protocol };
};

export function useProductionIntents({ world, readOnly, desktop, onProductIntent }: { world: World; readOnly: boolean; desktop: boolean; onProductIntent?: (intent: ProductIntent) => void }) {
  const modelIntent = (option: Option): ProductIntent => {
    const place = option as Option & Pick<Place, "address" | "wire" | "signIn" | "plan" | "unavailable" | "local" | "noKey" | "serviceAccount">;
    return {
      kind: "add_model", provider: option.name, label: option.name,
      ...(place.address ? { endpoint: place.address } : {}),
      ...(place.wire ? { wireProfile: place.wire } : {}),
      ...(place.address && !place.local && !place.noKey ? { needsKey: true as const } : {}),
      ...(KEY_PAGES[option.name] ? { keyUrl: KEY_PAGES[option.name] } : {}),
      ...(place.signIn && place.plan ? { signIn: { profile: place.signIn, plan: place.plan } } : {}),
      ...(place.serviceAccount ? { serviceAccount: true as const } : {}),
      ...(place.unavailable ? { unavailableReason: `${place.unavailable} Choose another provider to add.` } : {}),
    };
  };
  const toolIntent = (option: Option): ProductIntent => {
    if (option.manual === true) return { kind: "add_tool_source", ...(typeof option.address === "string" ? { source: option.address } : {}) };
    const { kind, address, protocol } = toolDoorOf(option);
    const { dom: domain, reaches } = option as Option & Pick<Row, "dom" | "reaches">;
    /* A listed service with its address connects as Add is pressed; its sheet opens only if Connect then needs a key, a sign in or a choice. */
    /* A service known to need a key opens its sheet at the key, since a try without one only fails. */
    const keyUrl = KEY_PAGES[option.name];
    if (protocol) return { kind: "add_tool_source", protocol, ...(address ? { source: address, ...(keyUrl ? {} : { inPlace: true as const }), ...(domain ? { domain } : {}) } : {}), label: reaches ?? option.name, ...(keyUrl ? { keyUrl } : {}) };
    /* With no address on record the row is added by hand, its name already filled in. */
    if (kind !== "Command line") return { kind: "add_tool_source", label: option.name };
    return { kind: "add_tool_source", label: option.name, unavailableReason: "Connect cannot add a command line tool from this list yet. Add it to one of your harnesses first, then bring it in with Import from harnesses." };
  };
  const connectionControl = readOnly && onProductIntent ? (kind: "reauthorize" | "disconnect" | "edit", thing: Thing, keeps?: string) => { if (thing.control?.edits && kind === "edit") onProductIntent({ kind: "edit_connection", authorityId: thing.control.authorityId, connectionId: thing.control.connectionId, label: thing.typed ?? thing.name, ...thing.control.edits }); else if (thing.control && kind !== "edit") onProductIntent({ kind, authorityId: thing.control.authorityId, connectionId: thing.control.connectionId, label: thing.typed ?? thing.name, ...(kind === "disconnect" && keeps ? { keeps } : {}) }); } : undefined;
  const agentIntent = (thing: Thing, requested?: "attach" | "detach" | "update" | "new_pass"): ProductIntent => {
    const control = thing.agentControl;
    if (!control) return { kind: "agent_action", command: "attach", agentId: "", label: thing.name, unavailableReason: `Connect does not know how to set up ${thing.name} yet, so it cannot attach it. Check for a Connect update, then try again.` };
    if (!control.supported) return { kind: "agent_action", command: "attach", agentId: control.agentId, label: thing.name, unavailableReason: `This version of ${thing.name} does not work with Connect. Update ${thing.name} to its newest version, then try again.` };
    if (requested === "new_pass") return { kind: "agent_action", command: "repair", agentId: control.agentId, label: thing.name, newPass: true };
    /* Connect refuses every change but Detach while an unfinished one is open. */
    const requestedCommand = control.needsDetach ? "detach" : control.needsRepair && requested !== "detach" && requested !== "update" ? "repair" : requested ?? (!control.attached ? "attach" : control.updateAvailable ? "update" : "detach");
    const command = requestedCommand === "attach" && !control.attached && control.modelCapable && (world.models.rows ?? []).some((model) => model.modelControl?.enabled === true) && (!control.toolsCapable || world.connections.marks.length === 0)
      ? "attach_model"
      : requestedCommand;
    return (command === "attach" || command === "attach_model") && !control.installed ? { kind: "agent_action", command, agentId: control.agentId, label: thing.name, unavailableReason: `Install ${thing.name} on ${THIS_MAC} first. Then Connect can attach it.` } : { kind: "agent_action", command, agentId: control.agentId, label: thing.name, ...(command === "repair" && control.repair ? { repairWhy: `${control.repair.cause} ${control.repair.fix}` } : {}) };
  };
  /* An attach pressed on a row runs in place; the sheet opens only when it has something to ask. */
  const agentControl = readOnly && onProductIntent ? (thing: Thing, command?: "attach" | "detach" | "update" | "new_pass", inPlace?: true) => {
    const intent = agentIntent(thing, command);
    onProductIntent(inPlace && intent.kind === "agent_action" && (intent.command === "attach" || intent.command === "attach_model") ? { ...intent, inPlace } : intent);
  } : undefined;
  const accessIntent = readOnly && onProductIntent ? (access: AccessControl) => onProductIntent({ kind: "access_change", access }) : undefined;
  const openWorkbench = (selected?: Thing) => {
    if (!onProductIntent) return;
    const attached = (selected ? [selected] : world.agents.marks).filter((thing) => thing.agentControl?.attached);
    const candidates = attached.flatMap((thing) => thing.agentControl?.workbenchEligible ? [{ agentId: thing.agentControl.agentId, label: thing.name }] : []);
    /* Each harness that cannot open says which one and why, from its own refusal. */
    const refusals = attached.flatMap((thing) => thing.agentControl?.paneRefusal ? [`${thing.name} cannot open in the Harness Orchestration Pane. ${thing.agentControl.paneRefusal.cause} ${thing.agentControl.paneRefusal.fix}`.trim()] : []);
    const why = attached.length === 0 ? "Attach a harness first. Then it can open in the Harness Orchestration Pane." : refusals.length ? refusals.join(" ") : selected ? `${selected.name} cannot open in the Harness Orchestration Pane yet. Check for a Connect update, then try again.` : "None of your attached harnesses can open in the Harness Orchestration Pane. Attach a harness that can, then try again.";
    /* One harness to choose from is already chosen. */
    onProductIntent(!desktop ? { kind: "workbench_open", unavailableReason: inApp(`This page cannot open the Harness Orchestration Pane, because it opens in its own window on ${THIS_MAC}.`) } : candidates.length ? { kind: "workbench_open", candidates, ...(candidates.length === 1 ? { agentId: candidates[0]!.agentId } : {}) } : { kind: "workbench_open", unavailableReason: why });
  };
  /* A workspace lists every harness Connect knows, so a saved one can name a
     harness that was detached since and offer to attach it again. */
  const openWorkspace = (view: "new" | "all" | "resume", workspaceId?: string) => {
    if (!onProductIntent) return;
    if (!desktop) { onProductIntent({ kind: "workspace", view, harnesses: [], unavailableReason: inApp(`This page cannot open a workspace, because the Harness Orchestration Pane opens in its own window on ${THIS_MAC}.`) }); return; }
    const harnesses = (world.agents.rows ?? world.agents.marks).flatMap((thing) => {
      const control = thing.agentControl;
      if (!control) return [];
      /* A harness that needs repair cannot open until it is repaired, so it is listed with the refused ones, in Connect's own words. */
      const mending = control.needsRepair && control.workbenchEligible;
      const refusal = mending ? { cause: `${thing.name} needs repair.`, fix: `Repair ${thing.name} in Connect, then try again.` } : control.attached && !control.workbenchEligible ? control.paneRefusal ?? { cause: "This harness cannot open in the Harness Orchestration Pane yet.", fix: "Check for a Connect update, then try again." } : undefined;
      return [{ agentId: control.agentId, label: thing.name, thing, attached: control.attached, ...(mending ? { needsRepair: true as const } : {}), ...(refusal ? { refusal } : {}), attach: agentIntent(thing, "attach") }];
    });
    onProductIntent({ kind: "workspace", view, ...(workspaceId ? { workspaceId } : {}), harnesses });
  };
  return { modelIntent, toolIntent, connectionControl, agentControl, accessIntent, openWorkbench, openWorkspace };
}
