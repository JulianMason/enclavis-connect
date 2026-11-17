import type { ResourceAddressV1, ResourceSummaryV1 } from "../contracts/types.js";

/** A tool found by its path, at the catalogue revision current when it was looked up. */
export type LocatedToolV1 =
  | { readonly status: "found"; readonly address: ResourceAddressV1; readonly catalogueRevision: number }
  | { readonly status: "missing"; readonly message: string; readonly matches: readonly string[] };

/** The short name a harness calls a tool by: its connection's label and its key, as "scratch_notes.create_note". */
export const toolPath = (item: { readonly sourceLabel?: string; readonly address: Pick<ResourceAddressV1, "operationKey"> }): string =>
  `${(item.sourceLabel ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "tools"}.${item.address.operationKey}`;

/** Levenshtein distance, as Executor's suggestions use. */
const distance = (left: string, right: string): number => {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1));
    previous = current;
  }
  return previous[right.length]!;
};

/** The three paths fewest edits from the one asked for. */
export const closestPaths = (wanted: string, paths: readonly string[]): readonly string[] =>
  paths.map((path, index) => ({ path, index, edits: distance(wanted, path) })).sort((left, right) => left.edits - right.edits || left.index - right.index).slice(0, 3).map(({ path }) => path);

const sameTool = (left: ResourceAddressV1, right: ResourceAddressV1): boolean =>
  left.authorityId === right.authorityId && left.connectionId === right.connectionId && left.connectionGeneration === right.connectionGeneration && left.operationKey === right.operationKey;

/** Resolves a path, or a local address without a revision, against the catalogue now. Closest matches come only from what the harness can see. */
export const locateTool = (target: string | ResourceAddressV1, catalogueRevision: number, all: readonly ResourceSummaryV1[], visible: readonly ResourceSummaryV1[]): LocatedToolV1 => {
  const wanted = typeof target === "string" ? target : toolPath({ address: target });
  const hits = all.filter((item) => typeof target === "string" ? toolPath(item) === target : sameTool(item.address, target));
  if (hits.length === 1) return { status: "found", address: hits[0]!.address, catalogueRevision };
  return {
    status: "missing",
    message: hits.length > 1 ? `Two tools share the path ${wanted}. Call it by its address from search.` : typeof target === "string" ? `No tool at ${wanted}. Use search to find exact paths.` : "That tool is no longer in the catalogue. Use search to find exact paths.",
    matches: closestPaths(wanted, visible.map(toolPath)),
  };
};

/** The sentence a harness reads for a tool it named that is not there. */
export const missingText = (missing: Extract<LocatedToolV1, { status: "missing" }>): string =>
  missing.matches.length === 0 ? missing.message : `${missing.message} Closest: ${missing.matches.join(", ")}.`;
