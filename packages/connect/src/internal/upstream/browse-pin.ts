import { isAbsolute, resolve, sep } from "node:path";
import { BROWSE_BINARY_SHA256S } from "../../contracts/browser-setup.js";
import { environmentOf, parseStdioSource } from "./stdio-source.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/browse/files/${sha256}/opencode-browse-${target}-0.5.1.tgz`, sha256, binarySha256: BROWSE_BINARY_SHA256S[target as keyof typeof BROWSE_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "510e1d7d482449b806d17fb4340ce02db1c8964fc1bdb9dca70f57598096345e"),
  "darwin-x64": file("darwin-x64", "3f71c7bbe2547a0305d479a003f82c6fd7f353ae58e87911457260a9d4d26176"),
  "linux-x64": file("linux-x64", "d76643b59d07174939417155d450b0f3c74e140c6fdd7dc8f1172e33eb8bfda8"),
  "linux-arm64": file("linux-arm64", "88bb50c73d80fe380b2730d3aa42b1707e8c7f85e27a7d165c5fde2cf98f5ea3"),
};

/**
 * OpenCode Browse (anomalyco/browse, MIT), pinned at commit
 * ddd0d05d5d31c0d7fb382b7f4599c63d70078fbc, release 0.5.1, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned.
 */
export const BROWSE_PIN = {
  version: "0.5.1",
  file: files[`${process.platform}-${process.arch}`] as ReturnType<typeof file> | undefined,
  binary: "package/bin/browse",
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
export const isBrowseSource = (source: string): boolean => (Object.values(BROWSE_BINARY_SHA256S) as readonly string[]).includes(parseStdioSource(source)?.sha256 ?? "");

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
  const inside = (value: unknown) => folder !== undefined && typeof value === "string" && isAbsolute(value) && resolve(value).startsWith(`${folder}${sep}`);
  if (named.every(inside)) return undefined;
  return folder === undefined
    ? "Browser has no file folder yet. Remove Browser and set it up again."
    : `Browser reads and saves files only in its own folder. Give a full path inside ${folder}.`;
};
