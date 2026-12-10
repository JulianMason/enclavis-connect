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
  "darwin-arm64": "b2ca2a87752423622d6aa5b120fe0f3da5b4d0893589d3a5c9ea45c2b1d66a47",
  "darwin-x64": "52f0b702e41e2937eced38366f177ecdc34173ba2c66d8adfcedb2b25a41e9ba",
  "linux-x64": "0d87e9ed523e97c1d3b6a9153376ca63878ca2b31c75e8be5e5ee31a5d775b75",
  "linux-arm64": "b1a7afae447872be4ead52391f5fb1d515d9e1051f11acb536c57e03dc9f359a",
} as const;
