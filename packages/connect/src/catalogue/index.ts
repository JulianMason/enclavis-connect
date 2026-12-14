import type {
  ConductorRunRequestV1,
  InvocationRequestV1,
  InvocationOutcomeV1,
  InvocationContinuationUnsupportedV1,
  InvocationInspectRequestV1,
  InvocationInspectionV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
  ToolProtocolV1,
} from "../contracts/types.js";
import type { BuiltToolProposalRequestV1, BuiltToolProposalV1, BuiltToolStagedV1 } from "../contracts/built-tool-types.js";
import type { PolicyExplanationQueryV1, PolicyExplanationV1 } from "./policy-explanation.js";
import type { LocatedToolV1 } from "./tool-path.js";
import type { EventsAnswer, EventsAsk } from "./event-subscriptions.js";
import type { LibrarySkillV1 } from "../packages/skill-library.js";

export interface Catalogue {
  search(query: SearchQueryV1): Promise<SearchPageV1>;
  describe(address: ResourceAddressV1, revision: number, attachmentId?: string): Promise<ResourceDescriptionV1>;
  /** Read-only human explanation of one attached agent's current policy decision. */
  explainPolicy(query: PolicyExplanationQueryV1): Promise<PolicyExplanationV1>;
  /** `budgetMs` is what is left of the caller's pass, when the caller holds one. */
  invoke(request: InvocationRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1>;
  /** Runs bounded code through the same durable invocation ledger as tool calls. */
  execute(request: ConductorRunRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1>;
  /** Saves a tool the caller built for itself; it waits for the owner and is not callable until made live. */
  propose?(request: BuiltToolProposalRequestV1): Promise<BuiltToolProposalV1>;
  /** One version of a built tool as its folder: main.js, modules, data and skills. */
  sessions?(attachmentId: string, name: string, input: Record<string, unknown>, runId?: string, signal?: AbortSignal): Promise<{ error?: string; data?: object }>;
  toolFiles?(attachmentId: string, input: unknown): Promise<Readonly<Record<string, unknown>>>;
  /** The skills of the live built tools this harness may call; the text of the one named, or of all with `withText`. */
  toolSkills?(attachmentId: string, name?: string, withText?: boolean): Promise<readonly { readonly name: string; readonly tool: string; readonly version: number; readonly guidance?: string }[]>;
  /** The person's live library skills: read-only guidance served to every attached harness. */
  librarySkills?(): Promise<readonly LibrarySkillV1[]>;
  /** The live built tools this harness may call that have a screen, each with its ui/ files when named. */
  toolScreens?(attachmentId: string, name?: string): Promise<readonly { readonly name: string; readonly connectionId: string; readonly path: string; readonly files?: Readonly<Record<string, string>> }[]>;
  /** A tool's screen in a harness's host reading that tool's own data: { sql, params } gives { rows }, { key } gives { value }; or why not. */
  screenData?(attachmentId: string, name: string, ask: { readonly sql?: unknown; readonly params?: unknown; readonly key?: unknown; readonly events?: unknown }): Promise<{ readonly value: unknown } | string>;
  /** Saves a change to a built tool's folder as its next version; Review decides if it is live at once. */
  saveTool?(attachmentId: string, input: unknown): Promise<BuiltToolProposalV1 | BuiltToolStagedV1>;
  /** Saves a schedule for a built tool; it waits for the owner and does not run until they turn it on. */
  proposeSchedule?(attachmentId: string, request: unknown): Promise<{ readonly status: "saved" | "refused"; readonly message: string }>;
  /** Finds a tool by its path from search, or an address without a revision, at the current catalogue revision. */
  locate?(target: string | ResourceAddressV1, attachmentId: string): Promise<LocatedToolV1>;
  /** Local only: stage options in the answer transaction; publish memory state on commit. */
  resume(request: ResumeRequestV1, onAnswer?: () => () => void): Promise<InvocationOutcomeV1>;
  inspect(request: InvocationInspectRequestV1): Promise<InvocationInspectionV1>;
  /** Cancels only work that is still pending approval; dispatched work remains settled or reconcilable. */
  cancel(request: InvocationInspectRequestV1): Promise<InvocationOutcomeV1 | InvocationContinuationUnsupportedV1>;
  retry(request: InvocationInspectRequestV1): Promise<InvocationOutcomeV1 | InvocationContinuationUnsupportedV1>;
  result(invocationId: string, continuationId: string | undefined, attachmentId: string): Promise<InvocationOutcomeV1>;
  /** A harness's event subscriptions: list, subscribe or unsubscribe, as the MCP events extension has them. */
  events?(attachmentId: string, ask: EventsAsk): Promise<EventsAnswer>;
  /** This harness's approval requests nobody has answered yet; each lives as long as the Trust page says, 15 minutes unless changed. */
  requests?(attachmentId: string): Promise<readonly { readonly requestId: string; readonly prompt: string; readonly expiresAt?: string }[]>;
  /**
   * The connections this harness may use now, by the rule search applies. `standing` also keeps the
   * ones it was given but cannot use for now: turned off, paused, held or idle too long.
   */
  reach?(attachmentId: string, standing?: boolean): Promise<readonly ReachV1[]>;
  /** The same catalogue as a caller started in this project sees it: items kept to other projects are absent and refused. */
  forProject?(projectId: string): Catalogue;
  /** Whether one skill, connection or built tool is available to this view's caller. */
  availableHere?(kind: "skill" | "connection" | "built_tool", itemId: string): boolean;
  /** Whether this caller is a paired device the owner keeps to read tools: it may not write, propose or subscribe. */
  readsOnly?(attachmentId: string): boolean;
}

/** A caller with a project sees only that project's view; a catalogue that cannot narrow is refused, never widened. */
export const inProject = (catalogue: Catalogue, projectId: string | undefined): Catalogue => {
  if (projectId === undefined) return catalogue;
  if (catalogue.forProject === undefined) throw new Error("This catalogue cannot keep to a project");
  return catalogue.forProject(projectId);
};

/** One connection a harness may use. `browser` is the pinned Browse program, which is an MCP source underneath. */
export interface ReachV1 { readonly connectionId: string; readonly label: string; readonly kind: ToolProtocolV1 | "browser" }

export type { SearchPageV1 } from "../contracts/types.js";
export type { CatalogueSearchQueryV1 } from "./search-query.js";
export type { PolicyExplanationQueryV1, PolicyExplanationMatchedRuleV1, PolicyExplanationAvailableV1, PolicyExplanationFailureReasonV1, PolicyExplanationFailedV1, PolicyExplanationV1 } from "./policy-explanation.js";
