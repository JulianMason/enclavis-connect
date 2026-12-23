/** Where Logins stands, as the Connections page and the command line show it. */
export type LoginsStateV1 = "unavailable" | "not_set_up" | "setting_up" | "locked" | "unlocked";

export interface LoginsStatusV1 {
  readonly schema: "LoginsStatusV1";
  readonly state: LoginsStateV1;
  /** Seconds until the vault locks itself, while it is unlocked. */
  readonly locksInSeconds?: number;
  /** Every harness may use every login without asking. */
  readonly allowAll: boolean;
  /** What Allow all means, in words the page shows as they are. */
  readonly allowAllHelp: string;
  /** The saved logins, while the vault is unlocked. `id` names the item for Always allow and Ask each time. */
  readonly logins?: readonly { readonly id: string; readonly title: string; readonly site?: string; readonly always: boolean }[];
  /** What Logins does on the network, in words the page shows as they are. */
  readonly network: string;
  /** How unlock works on this computer, in words the page shows as they are. */
  readonly unlock: string;
  readonly problem?: { readonly reason: string; readonly cause: string; readonly fix: string };
  /** The 24 words that open the vault on a new computer. Only in the answer to Create, once. */
  readonly recoveryKit?: string;
  /** What an import added, by kind, and how many were already in Logins. Only in the answer to an import. */
  readonly imported?: { readonly logins: number; readonly cards: number; readonly total: number; readonly duplicates?: number; readonly passkeys?: number };
  /** The browser profiles Connect found or imported. Find fills the counts; imported ones stay listed. */
  readonly sources?: readonly LoginsSourceV1[];
  /** Why a chosen profile was not imported. `primaryPassword` asks for the Firefox primary password. */
  readonly sourceProblems?: readonly { readonly label: string; readonly reason: string; readonly primaryPassword?: true }[];
  /** A guided export Connect waits for, with the steps the page shows. */
  readonly exportWait?: { readonly app: "passwords" | "chrome"; readonly since: string; readonly steps: string };
  /** What the last guided export added. The export file is deleted after it. */
  readonly exported?: { readonly app: "passwords" | "chrome"; readonly logins: number; readonly duplicates: number; readonly at: string };
  /** What moves from Apple Passwords and what does not, in words the page shows as they are. */
  readonly appleNote: string;
}

/** One browser profile that keeps saved logins. `id` names it for Import and Keep in sync. */
export interface LoginsSourceV1 {
  readonly id: string;
  readonly label: string;
  readonly browser: string;
  readonly count: number;
  readonly imported: boolean;
  /** Connect applies each change the browser makes. On from the first import. */
  readonly sync: boolean;
  readonly syncedAt?: string;
  readonly problem?: string;
}

/** The pinned Deadbolt program for each platform, so a page can tell the Logins connection from its source. */
export const DEADBOLT_BINARY_SHA256S = {
  "darwin-arm64": "2cf3ba7273d526177f789ea016d63462f9ccdbaa0b4c21b7a913873a47c46b1e",
  "darwin-x64": "8aa21e634e43a44e8a4fe3a044d44793f9d932031cddb7197367e1fbee8f88bb",
  "linux-x64": "5ee62a011beb75708c9a04ef999d0bb41b6b5d13e41661494dfd709e8bae7f1e",
  "linux-arm64": "c50caf9bec80a73033770636bbc577d4438cfd6f6865bece5c3742cc92a2f5a3",
} as const;
