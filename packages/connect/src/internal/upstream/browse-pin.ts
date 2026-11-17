import { parseStdioSource } from "./stdio-source.js";

/**
 * OpenCode Browse (anomalyco/browse, MIT), pinned at commit
 * 49b22bc9ea306cd4329c084b7917c89e3b5f6e4b, release 0.1.1, as in
 * sources/upstream-pins.json. Connect fetches this one file at setup and runs
 * only the program whose digest is below.
 */
export const BROWSE_PIN = {
  version: "0.1.1",
  url: "https://anoma.ly/release/browse/files/1babbb54e622b96520389ffc2d18a8dcddb4ff358d000defc8984587b92a3484/opencode-browse-darwin-arm64-0.1.1.tgz",
  sha256: "1babbb54e622b96520389ffc2d18a8dcddb4ff358d000defc8984587b92a3484",
  binary: "package/bin/browse",
  binarySha256: "dea35f814bdec319860efdfe02e6ca687a069fbdbb212c3ccef1a129c95db8a0",
  extensionId: "mfnicocicmmlkpjnaffgihfjhdgjkdjg",
} as const;

/**
 * Browse declares no MCP annotations, so the rule is Connect's, stated once:
 * a tool reads only when it observes the page and changes nothing. Every other
 * tool writes, including tabs, network and console, which start captures, and
 * settings, eval and upload. No tool is marked destructive.
 */
const reads = new Set(["status", "snapshot", "screenshot", "screenshot_diff", "wait_for"]);

export const browseReads = (source: string, tool: string): boolean =>
  parseStdioSource(source)?.sha256 === BROWSE_PIN.binarySha256 && reads.has(tool);
