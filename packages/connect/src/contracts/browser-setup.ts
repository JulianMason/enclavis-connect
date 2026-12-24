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
  "darwin-arm64": "a5af474aafd31ba5042ea5a00072486f588dae304c39c9f62150a7771e7cd54a",
  "darwin-x64": "bb8a35337b6245ade73707c5de5bdc73fe2c8e4408bd8cb2494cc38d30e271de",
  "linux-x64": "60d8770b8e37a3442494fa5b61f41ca5ccce879650bb8f49be0a4204bfebbf57",
  "linux-arm64": "3d4b992253c603fd33fed572b105f5e3dd6271a7e92ac945a10b8e6a2d4606b9",
} as const;
