/** How Brain treats one harness: on gives notes and learns, learn_only learns without giving notes, private does neither. */
export type MemoryModeV1 = "on" | "learn_only" | "private";

/** One thing Brain remembers. */
export interface MemoryItemV1 {
  readonly id: number;
  readonly text: string;
  readonly topic: string;
  readonly priority: "high" | "medium" | "low";
  /** The project it belongs to, or null when it holds everywhere: a repository address, a shared git folder or a folder path. */
  readonly project: string | null;
  /** The repository's or folder's name, for the screen; null when it holds everywhere. */
  readonly projectLabel: string | null;
  /** When it happened and when Brain learned it, as ISO times. */
  readonly happenedAt: string;
  readonly learnedAt: string;
  /** The local day it happened, as 2026-12-04, for the day view. */
  readonly day: string;
  readonly agents: readonly { readonly agentId: string; readonly label: string }[];
  /** Brain read it from a chat, or wrote it when it made its notes shorter. */
  readonly origin: "observer" | "reflector";
}

/** What Brain knows, newest first, with the counts the three views need. */
export interface MemoryReadV1 {
  readonly schema: "MemoryReadV1";
  readonly items: readonly MemoryItemV1[];
  readonly days: readonly { readonly day: string; readonly count: number }[];
  readonly topics: readonly { readonly topic: string; readonly count: number }[];
  /** Every harness, its mode and how many of the items it added. */
  readonly agents: readonly { readonly agentId: string; readonly label: string; readonly mode: MemoryModeV1; readonly added: number }[];
  /** Cents per day Brain may spend on its own model calls, and what it spent since local midnight. */
  readonly spend: { readonly limitCents: number | null; readonly spentTodayCents: number };
  readonly learning: { readonly observer: string | null; readonly reflector: string | null; readonly pausedUntil: string | null; readonly problem: string | null };
}

/** Read what Brain knows; search keeps the items whose text or topic holds these words. */
export interface MemoryReadQueryV1 { readonly search?: string }

/** Forget one item, forget everything, set one harness's mode, or set the daily spend limit in cents. */
export type MemoryChangeV1 =
  | { readonly op: "forget"; readonly itemId: number }
  | { readonly op: "forget_all" }
  | { readonly op: "mode"; readonly agentId: string; readonly mode: MemoryModeV1 }
  | { readonly op: "spend"; readonly cents: number };
