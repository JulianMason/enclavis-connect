/** One package in the Enclavis community catalogue. mine is set on a package this Mac published. */
export interface CommunityPackageV1 {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly description: string;
  readonly class: "read" | "write";
  readonly publisherName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly publishedAt: string;
  readonly mine?: true;
}
export interface CommunityReadV1 { readonly schema: "CommunityReadV1"; readonly packages: readonly CommunityPackageV1[]; readonly nextOffset: number | null; readonly signedIn: boolean }
export type CommunityReportReasonV1 = "malware" | "secret" | "broken" | "spam" | "other";
/** Install brings a package in for one harness and it waits for review. Publish shares one version of a built tool. */
export type CommunityChangeV1 =
  | { readonly op: "install"; readonly id: string; readonly sha256: string; readonly agentId: string; readonly publisherName?: string }
  | { readonly op: "publish"; readonly name: string; readonly version: number }
  | { readonly op: "unpublish"; readonly id: string }
  | { readonly op: "report"; readonly id: string; readonly reason: CommunityReportReasonV1; readonly note?: string };
export type FeedbackCategoryV1 = "problem" | "idea" | "question" | "other";
/** A note to Enclavis. diagnostics is the object the preview showed, sent as shown. */
export interface FeedbackNoteV1 { readonly text: string; readonly category?: FeedbackCategoryV1; readonly diagnostics?: Readonly<Record<string, unknown>> }
/** text is the note as it is sent, redacted, when the preview was asked with one. */
export interface FeedbackPreviewV1 { readonly schema: "FeedbackPreviewV1"; readonly diagnostics: Readonly<Record<string, unknown>>; readonly signedIn: boolean; readonly text?: string }
