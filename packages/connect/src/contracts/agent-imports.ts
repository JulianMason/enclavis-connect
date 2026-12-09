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
/** Each item by the id the import was asked for, so a reader matches by id and never by label. */
export interface AgentImportNamedV1 { readonly itemId: string; readonly label: string }
export interface AgentImportResultV1 { readonly schema: "AgentImportResultV1"; readonly imported: readonly AgentImportNamedV1[]; readonly skipped: readonly AgentImportNamedV1[]; readonly failed: readonly (AgentImportNamedV1 & { readonly reason: string })[] }

/** The program a tool server runs, with its arguments, as one line of plain text cut to fit. */
export const commandLine = (item: Pick<AgentImportItemV1, "command" | "args">): string => {
  const line = [item.command ?? "", ...item.args ?? []].join(" ").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};
/* A path, alone or after `name=`, as its last part. Other words, such as a package name, stay whole. */
const baseName = (part: string): string => part.replace(/^([^=\\/]*=)?((?:~|\.{1,2}|[A-Za-z]:)?[\\/].*)$/, (_, key: string | undefined, path: string) => `${key ?? ""}${path.split(/[\\/]/).filter(Boolean).pop() ?? path}`);
/* Programs that start the one named after them, the verb some take first, and their flags that take a value. */
const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "uvx", "pipx", "node", "bun", "deno", "python", "python3", "uv", "npm", "pnpm", "yarn", "docker", "podman"]);
const VERBS = new Set(["run", "dlx", "exec", "x", "tool"]);
const VALUED = new Set(["-e", "--env", "--env-file", "-v", "--volume", "--mount", "--name", "--network", "-p", "--publish", "-w", "--workdir", "-u", "--user", "--with", "--from", "--python", "--platform", "--entrypoint"]);
/** What a tool server runs, as one name: the program, or what a launcher such as npx, uvx, python or docker starts. */
export const shortCommandLine = (item: Pick<AgentImportItemV1, "command" | "args">): string => {
  const words = [item.command ?? "", ...item.args ?? []];
  let at = 0;
  if (LAUNCHERS.has(baseName(words[0]!))) for (at = 1; at < words.length; at += 1) {
    if (words[at] === "-m") { at += 1; break; }
    if (VALUED.has(words[at]!)) at += 1;
    else if (!words[at]!.startsWith("-") && !(at === 1 && VERBS.has(words[at]!))) break;
  }
  const word = words[at] ?? words[0]!;
  const short = baseName(word);
  if (short !== word) return commandLine({ command: short });
  // A package or image keeps its scope when both fit the tile, else its own name: `playwright/mcp`, `server-filesystem`.
  // ponytail: 18 characters stands in for the tile's painted width; measure again if the tile or its type changes.
  const parts = word.replace(/^@/, "").replace(/(.)[@:][^/]*$/, "$1").split("/");
  const both = parts.slice(-2).join("/");
  return commandLine({ command: both.length <= 18 ? both : parts.at(-1)! });
};
/** Where an address points, as host and port, or nothing when it is not an address. */
export const hostOf = (url: string | undefined): string | undefined => { try { return new URL(url ?? "").host || undefined; } catch { return undefined; } };
