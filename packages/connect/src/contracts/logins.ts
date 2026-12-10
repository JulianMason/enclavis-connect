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
  "darwin-arm64": "18a11c8bfc2330b3212897a349782e96bfcfc8dd415d40c58201ca26cf0097f9",
  "darwin-x64": "d3d722ecbec688d919b24f52bdeca9b75fe21d533a3555829506248051bc2d3e",
  "linux-x64": "cbf5846251f562bb9148577cdbf9936d2386517fd577f353921e7dd1602a6b4f",
  "linux-arm64": "3bc9c1c60094be1375de6c3efadb096247e09b3503ed11d6d3b9b499ad447e06",
} as const;
