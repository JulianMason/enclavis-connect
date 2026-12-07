/** What the owner's agents already use, as Connect offers to import it. Setting values never appear here. */
export interface AgentImportItemV1 {
  readonly itemId: string;
  readonly kind: "server" | "skill" | "plugin" | "model";
  readonly label: string;
  readonly transport?: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  /** The agents that define it, by display name. */
  readonly agents: readonly string[];
  /** Setting names only. Their values never leave this module. */
  readonly settingNames: readonly string[];
  readonly status: "new" | "imported" | "unsupported";
  readonly reason?: string;
  /** A plain caution for an item that can still be imported. */
  readonly note?: string;
  /** A model source: the models a running local server lists. */
  readonly models?: readonly string[];
  /** A provider key found in Connect's environment, by name in settingNames. It is offered unticked. */
  readonly askFirst?: true;
}
export interface AgentImportPreviewV1 { readonly schema: "AgentImportPreviewV1"; readonly items: readonly AgentImportItemV1[]; readonly notCovered: readonly { readonly agent: string; readonly reason: string }[] }
export interface AgentImportResultV1 { readonly schema: "AgentImportResultV1"; readonly imported: readonly string[]; readonly skipped: readonly string[]; readonly failed: readonly { readonly label: string; readonly reason: string }[] }
