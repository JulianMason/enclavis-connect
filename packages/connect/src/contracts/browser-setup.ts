/** Where the Browser connection stands, as the Connections page shows it. */
export type BrowserStateV1 = "not_set_up" | "setting_up" | "enable" | "pairing" | "connected" | "offline" | "unavailable";
export interface BrowserStatusV1 {
  readonly schema: "BrowserSetupStatusV1";
  readonly state: BrowserStateV1;
  readonly browsers: readonly string[];
  readonly browser?: string;
  /** Setup finished once, so there is something to remove. */
  readonly setUp: boolean;
  /** The extension reached Connect once, so Browser is a connection and no longer a setup step. */
  readonly paired: boolean;
  /** The connection Browser is, once added. */
  readonly connectionId?: string;
  readonly problem?: { readonly reason: string; readonly cause: string; readonly fix: string };
}

/** The pinned OpenCode Browse program for each platform, so a page can tell the Browser connection from its source. */
export const BROWSE_BINARY_SHA256S = {
  "darwin-arm64": "f85bbe958c72d9e94b080a3de17f6fc4b6e0ca4a6866eecc7d12744787668786",
  "darwin-x64": "aeab793061bffe54399a8db90266eb4c39c56a1813d859985836175b23cba381",
  "linux-x64": "6d0b8e4b738ab503fa1ba7600c111bc2421dd9916c39c34b00406b72c8b1cdf9",
  "linux-arm64": "7b76fe774d8798b5aad465d01f2b43e48d8c21d6bba4cd7d56bef55070a6b442",
} as const;
