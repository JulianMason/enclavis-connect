import { createHash } from "node:crypto";
import type { BuiltToolFilesV1, BuiltToolNeedV1, BuiltToolSummaryV1, BuiltToolV1 } from "../../contracts/built-tool-types.js";
import { toolActions } from "../persistence/built-tool-store.js";

/* The Connect window takes an answer of at most 1 MiB. Each answer here stays under that with room for its envelope. */
const ANSWER = 960_000;
const VERSIONS = 640 * 1024;
const LIST = 384 * 1024;
const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");
const digestOf = (text: string, length = 64): string => createHash("sha256").update(text).digest("hex").slice(0, length);
const folderOf = (tool: BuiltToolV1): Record<string, string> => ({ "main.js": tool.source, ...tool.files });

/** One version without its file text or input schema: their sizes and digests stand in. */
export const summaryOf = ({ source, files, inputSchema, ...rest }: BuiltToolV1): BuiltToolSummaryV1 => {
  const texts = [source, ...Object.values(files)];
  return { ...rest, inputSha256: digestOf(inputSchema), fileCount: texts.length, folderBytes: texts.reduce((sum, text) => sum + bytesOf(text), 0) };
};

const PAGE_TOOLS = 100;
/**
 * One page of tools, whole tools in name order: from start, while their live and waiting versions fit one
 * answer, and at most PAGE_TOOLS. Every tool is on some page; show picks the page that holds that tool.
 */
export const toolPage = (versions: readonly BuiltToolV1[], start = 0, show?: string): { readonly names: readonly string[]; readonly start: number; readonly next?: number; readonly total: number } => {
  const names = [...new Set(versions.map((tool) => tool.name))];
  const head = new Map<string, number>();
  for (const tool of versions) if (tool.status === "live" || tool.status === "proposed") head.set(tool.name, (head.get(tool.name) ?? 0) + bytesOf(JSON.stringify(summaryOf(tool))) + 512);
  const endFrom = (from: number): number => {
    let used = 0;
    let end = from;
    for (; end < names.length && end - from < PAGE_TOOLS; end += 1) {
      const size = (head.get(names[end]!) ?? 0) + 512;
      if (end > from && used + size > VERSIONS) break;
      used += size;
    }
    return end;
  };
  let from = Math.min(start, names.length);
  const wanted = show === undefined ? -1 : names.indexOf(show);
  if (wanted >= 0) for (from = 0; endFrom(from) <= wanted;) from = endFrom(from);
  const end = endFrom(from);
  return { names: names.slice(from, end), start: from, ...(end < names.length ? { next: end } : {}), total: names.length };
};

/** The versions that fit one answer: live and waiting ones first, then the newest. The rest are counted per tool. */
export const fitVersions = <T extends BuiltToolSummaryV1>(versions: readonly T[]): { readonly tools: T[]; readonly older: Record<string, number> } => {
  const first = (tool: T): number => Number(tool.status !== "live" && tool.status !== "proposed");
  const kept = new Set<T>();
  const older: Record<string, number> = {};
  let used = 0;
  for (const tool of [...versions].sort((a, b) => first(a) - first(b) || b.version - a.version)) {
    const size = bytesOf(JSON.stringify(tool)) + 1;
    if (used + size > VERSIONS) { older[tool.name] = (older[tool.name] ?? 0) + 1; continue; }
    used += size;
    kept.add(tool);
  }
  return { tools: versions.filter((tool) => kept.has(tool)), older };
};

/** One version's folder: its input, every file's size and digest, and the text of the files asked for, while they fit one answer. */
export const toolFiles = (tool: BuiltToolV1, asked: "all" | "skills" | readonly string[] | undefined, other?: BuiltToolV1, needs?: readonly BuiltToolNeedV1[]): BuiltToolFilesV1 => {
  const folder = folderOf(tool);
  const theirs = other === undefined ? undefined : folderOf(other);
  const files: [string, number, string][] = [];
  let listed = 0;
  let unlisted = 0;
  for (const [path, text] of Object.entries(folder)) {
    const entry: [string, number, string] = [path, bytesOf(text), digestOf(text, 12)];
    const size = bytesOf(JSON.stringify(entry)) + 1;
    if (listed + size > LIST) { unlisted += 1; continue; }
    listed += size;
    files.push(entry);
  }
  // Against another version, the files that differ; else the ones named, every skill, or the whole folder.
  const wanted = theirs !== undefined ? Object.keys(folder).filter((path) => folder[path] !== theirs[path])
    : asked === "all" ? Object.keys(folder) : asked === "skills" ? Object.keys(folder).filter((path) => /^skills\/[^/]+\.md$/.test(path)) : asked ?? [];
  const actions = toolActions(tool.files);
  const named = { ...(typeof actions === "object" ? { actions } : {}), ...(needs === undefined ? {} : { needs }) };
  let room = ANSWER - listed - bytesOf(JSON.stringify(tool.inputSchema)) - bytesOf(JSON.stringify(named)) - 1024;
  const texts: Record<string, string> = {};
  let left = 0;
  for (const path of wanted) {
    const text = folder[path];
    if (text === undefined) continue;
    const size = bytesOf(JSON.stringify(text)) + bytesOf(JSON.stringify(path)) + 2;
    if (size > room) { left += 1; continue; }
    room -= size;
    texts[path] = text;
  }
  return { schema: "BuiltToolFilesV1", name: tool.name, version: tool.version, inputSchema: tool.inputSchema, ...named, files, unlisted, texts, left };
};
