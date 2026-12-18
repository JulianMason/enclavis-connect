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
  "darwin-arm64": "dea35f814bdec319860efdfe02e6ca687a069fbdbb212c3ccef1a129c95db8a0",
  "darwin-x64": "a0ac691e91dd145ff5dbd1021a5bdf3800f4071d154efd569e9b9072a88c2d10",
  "linux-x64": "1b0e53d9a000a50b100eb8e64637ef961975a39bf09c13ee38279747fab64e05",
  "linux-arm64": "5c65df325e77def21e6a803202196973d385b97708f84155cd0c2d338e0c0882",
} as const;
