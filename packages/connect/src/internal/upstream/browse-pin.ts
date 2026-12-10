import { isAbsolute, resolve, sep } from "node:path";
import { BROWSE_BINARY_SHA256S } from "../../contracts/browser-setup.js";
import { previousPrograms } from "./previous-pins.js";
import { environmentOf, parseStdioSource } from "./stdio-source.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/browse/files/${sha256}/opencode-browse-${target}-0.4.0.tgz`, sha256, binarySha256: BROWSE_BINARY_SHA256S[target as keyof typeof BROWSE_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "71cc9be37583f0a628759bdc119f7534e10e010671b47449dfbe4ac00b14cd20"),
  "darwin-x64": file("darwin-x64", "ebb86f81b1064b0082ffa65a4606ddcf86b6e9e2e52a883ba2bb2dd235b98732"),
  "linux-x64": file("linux-x64", "7f9b4266a85428114c9a405f7c53eab159f2c5930c816fbfdbbf5a8f9d521986"),
  "linux-arm64": file("linux-arm64", "095652f9325b69011441b0d61b330462ba75ef48ca343742234636fddc386192"),
};

/**
 * OpenCode Browse (anomalyco/browse, MIT), pinned at commit
 * 4abe02350d509cf626765bd0a41b1cadb975347f, release 0.4.0, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned.
 */
export const BROWSE_PIN = {
  version: "0.4.0",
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

/** True when a connection source runs the pinned Browse program, or an earlier pin not yet moved to it. */
export const isBrowseSource = (source: string): boolean => [...Object.values(BROWSE_BINARY_SHA256S), ...previousPrograms("OpenCode Browse")].includes(parseStdioSource(source)?.sha256 ?? "");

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
