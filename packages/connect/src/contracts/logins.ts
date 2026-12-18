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
  "darwin-arm64": "a6a4db0f866e968bd25bcdf0b7cecceb446a8cae4f1482d68390975c11278c06",
  "darwin-x64": "3428a4a39040d7ebdfd737b0592740affbb52567db74e84c379b96ddcdb7b48d",
  "linux-x64": "e4b54810799a0de2c6e48e7a5eab8f8bc07247124e0a7f5487244982021e5303",
  "linux-arm64": "92ce9a852d1e7b3ad1d14ab5bb38dbc9ca82a88755ef02f96748044198ccd099",
} as const;
