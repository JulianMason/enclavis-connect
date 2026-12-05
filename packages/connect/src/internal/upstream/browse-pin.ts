import { isAbsolute, resolve } from "node:path";
import { BROWSE_BINARY_SHA256 } from "../../contracts/browser-setup.js";
import { environmentOf, parseStdioSource } from "./stdio-source.js";

/**
 * OpenCode Browse (anomalyco/browse, MIT), pinned at commit
 * 49b22bc9ea306cd4329c084b7917c89e3b5f6e4b, release 0.1.1, as in
 * sources/upstream-pins.json. Connect fetches the one file for this Mac's chip
 * at setup and runs only the program whose digest is pinned for it.
 */
const releases = {
  arm64: {
    url: "https://anoma.ly/release/browse/files/1babbb54e622b96520389ffc2d18a8dcddb4ff358d000defc8984587b92a3484/opencode-browse-darwin-arm64-0.1.1.tgz",
    sha256: "1babbb54e622b96520389ffc2d18a8dcddb4ff358d000defc8984587b92a3484",
  },
  x64: {
    url: "https://anoma.ly/release/browse/files/d32293557124c49c349c2b87f3c76e1650ab424a9177a6d8c5f1bc2f69c098f0/opencode-browse-darwin-x64-0.1.1.tgz",
    sha256: "d32293557124c49c349c2b87f3c76e1650ab424a9177a6d8c5f1bc2f69c098f0",
  },
} as const;
const chip = process.arch === "x64" ? "x64" : "arm64";

export const BROWSE_PIN = {
  version: "0.1.1",
  ...releases[chip],
  binary: "package/bin/browse",
  binarySha256: BROWSE_BINARY_SHA256[chip],
  extensionId: "mfnicocicmmlkpjnaffgihfjhdgjkdjg",
} as const;

/**
 * Browse declares no MCP annotations, so the rule is Connect's, stated once:
 * a tool reads only when it observes the page and changes nothing. Every other
 * tool writes, including tabs, network and console, which start captures, and
 * settings, eval and upload. No tool is marked destructive.
 */
const reads = new Set(["status", "snapshot", "screenshot", "screenshot_diff", "wait_for"]);

/** True when a connection source runs the pinned Browse program. */
export const isBrowseSource = (source: string): boolean => {
  const digest = parseStdioSource(source)?.sha256;
  return Object.values(BROWSE_BINARY_SHA256).some((pinned) => pinned === digest);
};

export const browseReads = (source: string, tool: string): boolean => isBrowseSource(source) && reads.has(tool);

// Every Browse argument that names a file on this Mac. Browse itself also allows the shared temp folders.
const paths: Record<string, readonly string[]> = {
  screenshot: ["path"], screenshot_diff: ["baseline", "diffPath", "currentPath"], recording: ["path"], upload: ["files"],
};

/**
 * Why Connect will not pass this Browse call on, or nothing. A file Browse
 * reads or writes must sit in the one folder Connect made for it.
 */
export const browsePathRefusal = (source: string, secret: string | undefined, tool: string, input: Readonly<Record<string, unknown>>): string | undefined => {
  if (!isBrowseSource(source)) return undefined;
  const folder = environmentOf(secret).OPENCODE_BROWSER_FILE_ROOTS;
  const named = (paths[tool] ?? []).flatMap((key) => [input[key]].flat()).filter((value) => value !== undefined);
  const inside = (value: unknown) => folder !== undefined && typeof value === "string" && isAbsolute(value) && resolve(value).startsWith(`${folder}/`);
  if (named.every(inside)) return undefined;
  return folder === undefined
    ? "Browser has no file folder yet. Remove Browser and set it up again."
    : `Browser reads and saves files only in its own folder. Give a full path inside ${folder}.`;
};
