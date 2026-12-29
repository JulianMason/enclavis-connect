import type { AgentCommandV1, ConnectionCommandV1, PackageCommandV1, ToolkitCommandV1 } from "../../contracts/types.js";
import type { UsageQueryV1 } from "../../contracts/usage-types.js";
import type { BuiltToolSourceChangeV1, EventHookChangeV1, ScheduleChangeV1 } from "../../contracts/built-tool-types.js";
import type { TrustChangeV1 } from "../../contracts/trust-types.js";
import type { MemoryChangeV1 } from "../../contracts/memory-types.js";
import type { SkillChangeV1, SkillReadQueryV1 } from "../../contracts/package-types.js";
import type { ChannelBindingCommandV1 } from "../../channels/index.js";
import type { PackageSourceSearchV1 } from "../../packages/index.js";
import type { PolicyExplanationQueryV1 } from "../../catalogue/policy-explanation.js";
import type { RoomWakeChangeV1 } from "../adapters/enclavis/room-wake-project.js";
import type { WorkspaceOpenInput } from "../host/herdr-workspaces.js";
import type { HeldRemovalRequestV1 } from "./held-removals.js";
import type { ProjectChangeV1 } from "./project-commands.js";
import type { ControlApiChangeV1 } from "./control-api-port.js";
import type { LanDashboardChangeV1 } from "./lan-dashboard.js";
import type { ProductControlActionV1 } from "./product-control.js";
import type { CommunityChangeV1, FeedbackNoteV1 } from "../../contracts/hosted-types.js";
import type { PlanId } from "../../contracts/model-providers.js";

type Fields<Kind extends ProductControlActionV1["kind"]> = Omit<Extract<ProductControlActionV1, { readonly kind: Kind }>, "kind">;
type Without<Type, Key extends PropertyKey> = Type extends unknown ? Omit<Type, Key> : never;
type BuiltToolAdd = Fields<"built_tools_add">;
type AddModel = Extract<ConnectionCommandV1, { readonly kind: "add_model" }>;
/** A model added through a plan by its id: Connect fills the provider, address and sign in from its own table. */
type AddModelByPlan = Omit<AddModel, "provider" | "endpoint" | "credential"> & Partial<Pick<AddModel, "provider" | "endpoint">> & { readonly credential: { readonly kind: "plan"; readonly profile: Exclude<PlanId, "claude_subscription"> } };
type ConnectionInput = ConnectionCommandV1 | AddModelByPlan;

/*
 * The input of each action the control document does not spell out by hand,
 * named by the types the input parser returns. scripts/generate-control-inputs.mjs
 * reads them and writes control-input-schemas.ts, so a changed type changes the document.
 */
export type ControlInputTypesV1 = {
  "invocations.usage query": UsageQueryV1;
  "catalogue.explain_policy query": PolicyExplanationQueryV1;
  "built_tools.files query": Fields<"built_tools_files">;
  "built_tools.add commit": NonNullable<BuiltToolAdd["copy"]> | NonNullable<BuiltToolAdd["file"]>;
  "built_tools.source commit": BuiltToolSourceChangeV1;
  "trust.preview query": TrustChangeV1;
  "trust.change commit": TrustChangeV1;
  "memory.read query": Fields<"memory_read">;
  "memory.change commit": MemoryChangeV1;
  "projects.change commit": ProjectChangeV1;
  "skills.read query": SkillReadQueryV1;
  "skills.change commit": SkillChangeV1;
  "events.change commit": EventHookChangeV1;
  "tokens.change commit": Fields<"tokens_change">["change"];
  "schedules.change commit": ScheduleChangeV1;
  "enclavis.room_wake commit": RoomWakeChangeV1;
  "enclavis.finish_sign_in commit": Fields<"enclavis_finish_sign_in">;
  "community.read query": Fields<"community_read">;
  "community.change commit": CommunityChangeV1;
  "feedback.preview query": Fields<"feedback_preview">;
  "feedback.send commit": FeedbackNoteV1;
  "channels.configure prepare": ChannelBindingCommandV1;
  "product_state.patch commit": Fields<"product_state_patch">;
  "connections.add prepare": ConnectionInput;
  "connections.reauthorize prepare": ConnectionInput;
  "connections.edit prepare": ConnectionInput;
  "connections.add_tool_source prepare": ConnectionInput;
  "connections.add_agentcard prepare": ConnectionInput;
  "connections.disconnect prepare": ConnectionInput;
  "connections.select_model prepare": ConnectionInput;
  "connections.configure_model_route prepare": ConnectionInput;
  "agents.attach prepare": AgentCommandV1;
  "agents.progress query": Fields<"repair_progress">;
  "agents.update prepare": Without<Extract<AgentCommandV1, { readonly kind: "update" }>, "kind">;
  "toolkits.configure prepare": ToolkitCommandV1;
  "packages.install prepare": PackageCommandV1;
  "packages.sources query": PackageSourceSearchV1;
  "packages.recipe prepare": Fields<"package_recipe">;
  "mcp_apps.open present": Fields<"mcp_app_open">;
  "mcp_apps.read query": Fields<"mcp_app_read">;
  "removals.hold commit": HeldRemovalRequestV1;
  "connections.tool_scope commit": Fields<"tool_scope">;
  "product.network commit": Fields<"network_port_set"> | Fields<"network_proxy_set">;
  "product.api commit": ControlApiChangeV1;
  "product.lan commit": LanDashboardChangeV1;
  "product.telemetry commit": Fields<"telemetry_set"> | { readonly test: true };
  "workspaces.open commit": Without<WorkspaceOpenInput, "kind">;
};
