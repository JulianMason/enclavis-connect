/** Where a built tool may put a connection's sealed key: a header, a query value or a top level JSON body field. */
export interface BuiltToolPlacementV1 { readonly in: "header" | "query" | "body"; readonly name: string }
/** A connection whose key a built tool gets, the alias its program names it by, and where the key may go. */
export interface BuiltToolConnectionV1 { readonly alias: string; readonly connectionId: string; readonly placement: BuiltToolPlacementV1 }

/**
 * One version of a tool a harness built for itself. Nothing runs until the
 * owner makes a version live, and only one version of a name is live.
 */
export interface BuiltToolV1 {
  readonly name: string;
  readonly version: number;
  readonly description: string;
  /** The JSON input schema, as text. */
  readonly inputSchema: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly hosts: readonly string[];
  readonly connections: readonly BuiltToolConnectionV1[];
  readonly class: "read" | "write";
  readonly proposerAgent: string;
  readonly status: "proposed" | "live" | "declined" | "retired";
  readonly proposedAt: string;
  readonly decidedAt?: string;
}

export type BuiltToolDecisionV1 = "make_live" | "decline" | "rollback" | "retire";
export type BuiltToolEventKindV1 = "proposed" | "made_live" | "declined" | "rolled_back" | "retired" | "ran" | "allow_ended";

/** Every version with its source, for the review view. Labels name the proposer and each connection, keyed by its alias. */
export interface BuiltToolsReadV1 {
  readonly schema: "BuiltToolsReadV1";
  readonly tools: readonly (BuiltToolV1 & { readonly proposerLabel: string; readonly connectionLabels: Readonly<Record<string, string>> })[];
}

/** What a harness gets back when it proposes a tool. */
export type BuiltToolProposalV1 =
  | { readonly schema: "BuiltToolProposalV1"; readonly status: "saved"; readonly name: string; readonly version: number; readonly message: string }
  | { readonly schema: "BuiltToolProposalV1"; readonly status: "refused"; readonly message: string };

/** What a harness sends to propose a tool. `attachmentId` is set by Connect from the caller, never by the harness. */
export interface BuiltToolProposalRequestV1 {
  readonly attachmentId: string;
  readonly name: unknown;
  readonly description: unknown;
  readonly inputSchema: unknown;
  readonly source: unknown;
  readonly hosts: unknown;
  readonly connections: unknown;
  readonly class: unknown;
}
