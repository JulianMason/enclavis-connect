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
  /** Why a new item that runs code or gets prompts is offered unticked and never set up without the person's pick. */
  readonly heldBack?: string;
}
export interface AgentImportPreviewV1 { readonly schema: "AgentImportPreviewV1"; readonly items: readonly AgentImportItemV1[]; readonly notCovered: readonly { readonly agent: string; readonly reason: string }[] }
export interface AgentImportResultV1 { readonly schema: "AgentImportResultV1"; readonly imported: readonly string[]; readonly skipped: readonly string[]; readonly failed: readonly { readonly label: string; readonly reason: string }[] }

/** The program a tool server runs, with its arguments, as one line of plain text cut to fit. */
export const commandLine = (item: Pick<AgentImportItemV1, "command" | "args">): string => {
  const line = [item.command ?? "", ...item.args ?? []].join(" ").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};
/* A path, alone or after `name=`, as its last part. Other words, such as a package name, stay whole. */
const baseName = (part: string): string => part.replace(/^([^=\\/]*=)?((?:~|\.{1,2}|[A-Za-z]:)?[\\/].*)$/, (_, key: string | undefined, path: string) => `${key ?? ""}${path.split(/[\\/]/).filter(Boolean).pop() ?? path}`);
/** The same line with each path cut to its last part, so the program and what it opens read first. */
export const shortCommandLine = (item: Pick<AgentImportItemV1, "command" | "args">): string => commandLine({ command: baseName(item.command ?? ""), args: (item.args ?? []).map(baseName) });
/** Where an address points, as host and port, or nothing when it is not an address. */
export const hostOf = (url: string | undefined): string | undefined => { try { return new URL(url ?? "").host || undefined; } catch { return undefined; } };
