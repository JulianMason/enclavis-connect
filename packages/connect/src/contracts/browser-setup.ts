/** Where the Browser connection stands, as the Connections page shows it. */
export type BrowserStateV1 = "not_set_up" | "setting_up" | "enable" | "pairing" | "connected" | "offline" | "unavailable";
export interface BrowserStatusV1 {
  readonly schema: "BrowserSetupStatusV1";
  readonly state: BrowserStateV1;
  readonly browsers: readonly string[];
  readonly browser?: string;
  /** Setup has left something to remove, even if installation was interrupted. */
  readonly setUp: boolean;
  /** The extension reached Connect once, so Browser is a connection and no longer a setup step. */
  readonly paired: boolean;
  /** The connection Browser is, once added. */
  readonly connectionId?: string;
  /** A check can recover this source even before the extension has paired. */
  readonly canRecheck?: true;
  /** Retry the entire removal, including cleanup after a failed disconnect. */
  readonly removing?: true;
  readonly problem?: { readonly reason: string; readonly cause: string; readonly fix: string };
}

/** The pinned OpenCode Browse program for each platform, so a page can tell the Browser connection from its source. */
export const BROWSE_BINARY_SHA256S = {
  "darwin-arm64": "d6b1cde684316702d3e256c48254350b06fcdbac84a4604e4e5d849adaab777b",
  "darwin-x64": "efe1fff3513662d51fa8cda5f51f528c347091498008c9a2bfbd500c44089bd3",
  "linux-x64": "1414795706290b81453e8a02e5ecc3113c7e437e665d0a0db929e3ed3671da4c",
  "linux-arm64": "45c356df1695cbb577a4dc579c5b61a92a85b70a46e1affe9683a7c36e21d4c4",
} as const;
