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
  /** What an import added, by kind. Only in the answer to Import. */
  readonly imported?: { readonly logins: number; readonly cards: number; readonly total: number };
}

/** The pinned Deadbolt program for each platform, so a page can tell the Logins connection from its source. */
export const DEADBOLT_BINARY_SHA256S = {
  "darwin-arm64": "6eec59029d9e36fc1e140ab6f3c4c9381474e2c3ccf7d87f2495746131bf84ab",
  "darwin-x64": "2256cabf8f7caca0e8d71e963fdf260a717d325f21198db82e4ce16e46c23b35",
  "linux-x64": "9a0856e4939d2614b2580d943778bcac918801ad7c7b0f77c280f723846aa5c8",
  "linux-arm64": "5889d55d70af547791a10e9da280c8d0988706ea71518692a0da5a33fd75356c",
} as const;
