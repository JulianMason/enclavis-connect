import { isAbsolute, resolve, sep } from "node:path";
import { BROWSE_BINARY_SHA256S } from "../../contracts/browser-setup.js";
import { environmentOf, parseStdioSource } from "./stdio-source.js";

const file = (target: string, sha256: string) => ({ url: `https://anoma.ly/release/browse/files/${sha256}/opencode-browse-${target}-0.5.5.tgz`, sha256, binarySha256: BROWSE_BINARY_SHA256S[target as keyof typeof BROWSE_BINARY_SHA256S] });
const files: Readonly<Record<string, ReturnType<typeof file>>> = {
  "darwin-arm64": file("darwin-arm64", "871f88f879638547643cf4b59bf9bf49fe5edfa9f30b3722c2247edbf68f8a86"),
  "darwin-x64": file("darwin-x64", "587155bfc1c95798e9883e47c4dacf22d0a9cc33eddb0256824c30cb8a6a74be"),
  "linux-x64": file("linux-x64", "398a38457c38f824e7f07e9b01ff56737b57757d1014c1556e79f9dc6fe99adc"),
  "linux-arm64": file("linux-arm64", "5df6024b006afc5a51d99f35a2c04ce0317e5e71754e9aca197d9b108928716c"),
};

/**
 * OpenCode Browse (anomalyco/browse, MIT), pinned at commit
 * 977b4cd478b91cafe30892a388c3619f545667ee, release 0.5.5, as in
 * sources/upstream-pins.json. Connect fetches the one file for this machine at
 * setup and runs only the program whose digest is pinned for it. `file` is
 * undefined where no build is pinned.
 */
export const BROWSE_PIN = {
  version: "0.5.5",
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
