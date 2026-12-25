/** How Brain treats one harness: on gives notes and learns, learn_only learns without giving notes, private does neither. */
export type MemoryModeV1 = "on" | "learn_only" | "private";

/** One thing Brain remembers. */
export interface MemoryItemV1 {
  readonly id: number;
  /** The itemId brain.changes sends for it: the cloud's own id for an item the cloud sent, else mac-<deviceId>:<id>. */
  readonly syncItemId: string;
  /** The turns it was learned from, each with its locator turn://<sessionId>/<turnId>; empty when there are none. */
  readonly sources: readonly { readonly turnId: string; readonly sessionId: string; readonly locator: string }[];
  readonly text: string;
  readonly topic: string;
  readonly priority: "high" | "medium" | "low";
  /** The project it belongs to, or null when it holds everywhere: a repository address, a shared git folder or a folder path. */
  readonly project: string | null;
  /** The registered project's own name, else the repository's or folder's name, for the screen; null when it holds everywhere. */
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
  /**
   * The models Brain uses now, the ones the person chose (null keeps Connect's default: their plan
   * model, else the cheapest priced model that passes), and every model Connect can serve now.
   */
  readonly learning: {
    readonly observer: string | null; readonly reflector: string | null;
    readonly chosen: { readonly observer: string | null; readonly reflector: string | null };
    readonly models: readonly string[];
    readonly pausedUntil: string | null; readonly problem: string | null;
  };
  readonly backfill: MemoryBackfillV1;
  /** When the Enclavis team cloud, a paired device, last pulled Brain's changes. Null while none is paired or none has pulled. */
  readonly cloudSyncedAt: string | null;
  /** Sync Brain with Enclavis: while off, the cloud gets no changes and cannot send any. */
  readonly cloudSync: boolean;
  /** A saved permission without a current folder can only be revoked. */
  readonly sessionReading: readonly { readonly project: string; readonly label: string; readonly enabled: boolean; readonly folder?: string }[];
  /** Each connected service Brain may learn from. */
  readonly sources: readonly MemorySourceV1[];
}

/** Which Gmail labels and which calendars a source reads. Absent reads all mail, and the main calendar. */
export interface MemorySourceFiltersV1 { readonly labels?: readonly string[]; readonly calendars?: readonly string[] }

/** One account the Enclavis team cloud offered, as a source Brain learns from. Its items sync with Brain while Sync Brain with Enclavis is on. */
export interface MemorySourceV1 {
  readonly connectionId: string;
  readonly service: string;
  readonly label: string;
  readonly enabled: boolean;
  /** Days read back the first time, before following new items. */
  readonly back: 0 | 7 | 30 | 90;
  readonly filters: MemorySourceFiltersV1;
  /** Items it gave Brain so far. */
  readonly items: number;
  /** Cents spent learning from it; null until Connect counts spend per source. */
  readonly spend: number | null;
}

/** memory.sources: how far Brain got with each source, from counts it keeps, without reading Brain's notes. */
export interface MemorySourcesV1 {
  readonly schema: "MemorySourcesV1";
  /** The same values memory.read gives. */
  readonly learning: { readonly problem: string | null; readonly pausedUntil: string | null };
  readonly sources: readonly MemorySourceProgressV1[];
}

export interface MemorySourceProgressV1 {
  readonly connectionId: string;
  readonly service: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly back: MemorySourceV1["back"];
  readonly state: "reading" | "learning" | "following" | "paused" | "failed";
  /** Ids the provider listed since this read began that are or will be items. A read from the start sets it to 0. */
  readonly found: number;
  /** Items kept. */
  readonly read: number;
  /** Items Brain's observer has read. */
  readonly observed: number;
  /** Items whose turn still waits in Brain's queue. */
  readonly waiting: number;
  /** Active notes that cite a turn of this source. */
  readonly notes: number;
  /** The end of the last run that read with no error. */
  readonly lastReadAt: string | null;
  readonly lastError: "needs_sign_in" | "no_model" | "spend_paused" | "brain_off" | "provider_error" | null;
  /** When a provider error is tried again. */
  readonly retryAt: string | null;
  /** The first read listed its last page: found no longer grows from it. */
  readonly foundDone: boolean;
  /** The first read ended, and the source follows what changes. */
  readonly firstReadDone: boolean;
  readonly newestNote: { readonly text: string; readonly learnedAt: string } | null;
}

/** What the owner picked to learn from past history. Nothing outside these lists is read. */
export interface MemoryBackfillChoicesV1 {
  /** Project keys as the preview lists them; null picks the notes that hold everywhere. */
  readonly projects: readonly (string | null)[];
  readonly agents: readonly string[];
  /** ISO times. A session or notes file is picked by its last message or change. */
  readonly from: string | null;
  readonly to: string | null;
}

/** Past history found for one project and one agent: counts, times and names only, never any text. */
export interface MemoryBackfillGroupV1 {
  readonly project: string | null;
  readonly projectLabel: string | null;
  /** The project's folder is no longer on this Mac, so it is named by its old path. */
  readonly folderGone: boolean;
  readonly agentId: string;
  readonly agentLabel: string;
  /** Sessions and files still waiting to be read. */
  readonly sessions: number;
  readonly files: number;
  /** Sessions and files Brain already read to the end. */
  readonly readSessions: number;
  readonly readFiles: number;
  readonly from: string;
  readonly to: string;
  /** Rough tokens still waiting to be read. */
  readonly tokens: number;
  /** Rough cents for the observer to read what is still waiting, or null when no model price is known. */
  readonly estimatedCents: number | null;
}

/** Totals for one set of choices. */
export interface MemoryBackfillTotalsV1 { readonly sessions: number; readonly files: number; readonly tokens: number; readonly estimatedCents: number | null }

/** Learning from past history: found, previewed, then read in the background once the owner starts it. */
export interface MemoryBackfillV1 {
  readonly state: "none" | "scanning" | "ready" | "running" | "paused" | "done";
  readonly scannedAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  /** The model whose price the estimates use. */
  readonly priceModel: string | null;
  readonly groups: readonly MemoryBackfillGroupV1[];
  /** Sessions left out whole: the person marked them [private] or [no memory], or Brain already learned them live. */
  readonly skipped: { readonly marked: number; readonly live: number };
  readonly choices: MemoryBackfillChoicesV1 | null;
  /** Totals for the choices asked about in the read, else for the current choices. */
  readonly selected: MemoryBackfillTotalsV1 | null;
  /** For the current choices: what is read so far and what it cost. */
  readonly progress: { readonly sessions: number; readonly sessionsDone: number; readonly files: number; readonly filesDone: number; readonly tokens: number; readonly tokensDone: number; readonly spentCents: number } | null;
}

/** Read what Brain knows; search keeps the items whose text or topic holds these words. Backfill asks for totals of choices not yet made. turnId reads one kept turn instead. */
export interface MemoryReadQueryV1 { readonly search?: string; readonly backfill?: MemoryBackfillChoicesV1; readonly turnId?: string }

/** One turn Brain kept, as it was said on this Mac: the person's words and the answer. locator is turn://sessionId/turnId. */
export interface MemoryTurnV1 {
  readonly schema: "MemoryTurnV1";
  readonly turnId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly at: string;
  readonly project: string | null;
  /** The registered project's folder, which maps the turn to a project on another computer; null for Personal. */
  readonly projectFolder: string | null;
  readonly user: string;
  readonly assistant: string;
  readonly locator: string;
}

/** Forget one item, forget everything, set one harness's mode, set the daily spend limit in cents, or work the backfill. */
export type MemoryChangeV1 =
  | { readonly op: "shared_link"; readonly project: string; readonly folder: string; readonly agent: string; readonly session: string; readonly conversationId?: string }
  | { readonly op: "shared_read"; readonly project: string; readonly folder: string; readonly conversationId: string; readonly after: number; readonly member?: { readonly agent: string; readonly session: string } }
  | { readonly op: "shared_unlink"; readonly project: string; readonly folder: string; readonly conversationId: string }
  | { readonly op: "sessions"; readonly project: string; readonly enabled: boolean }
  /** Copy one past session from a project with session reading on into another harness. */
  | { readonly op: "import"; readonly from: "claude-code" | "codex" | "opencode"; readonly session: string; readonly to: "claude-code" | "codex" | "opencode" | "pi"; readonly project: string }
  | { readonly op: "forget"; readonly itemId: number }
  | { readonly op: "forget_all" }
  | { readonly op: "mode"; readonly agentId: string; readonly mode: MemoryModeV1 }
  | { readonly op: "spend"; readonly cents: number }
  /** Sync Brain with Enclavis on or off. Off keeps the cursor, so on again sends what changed meanwhile. */
  | { readonly op: "cloud_sync"; readonly enabled: boolean }
  /** Choose Brain's observer and reflector models; null goes back to Connect's default. */
  | { readonly op: "model"; readonly observer: string | null; readonly reflector: string | null }
  | { readonly op: "backfill_scan" | "backfill_pause" | "backfill_resume" | "backfill_cancel" }
  /** Turn a connected service on or off for Brain, or change how far back and what it reads. */
  | { readonly op: "source"; readonly connectionId: string; readonly enabled?: boolean; readonly back?: 0 | 7 | 30 | 90; readonly filters?: MemorySourceFiltersV1 }
  | ({ readonly op: "backfill_start" } & MemoryBackfillChoicesV1);
