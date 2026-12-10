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
  "darwin-arm64": "4cde5769010248ae6be380f10c98782f671f97291cad217a4405d932ab495c7e",
  "darwin-x64": "f6cec19aa722e28a64f0cb60f06d8b50d3e79830955b37d299554aa82cd286ce",
  "linux-x64": "999917561bed6c7e30a59d8a0eccd0c3e1f91812afe7f840909bc877ffd01a7b",
  "linux-arm64": "98e253d54e7c3dc12ecb9eb3c3549dcac3f4912bf540ef85088794dbb480b4a6",
} as const;
