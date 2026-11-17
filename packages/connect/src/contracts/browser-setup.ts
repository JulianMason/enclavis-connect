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

/** The pinned OpenCode Browse program, so a page can tell the Browser connection from its source. */
export const BROWSE_BINARY_SHA256 = "dea35f814bdec319860efdfe02e6ca687a069fbdbb212c3ccef1a129c95db8a0";
