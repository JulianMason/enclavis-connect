import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { roomWakeLimitsV1 } from "@enclavis/connect-sdk/contracts";

export const chunks = (text: string): string[] => {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + roomWakeLimitsV1.chunk);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    parts.push(text.slice(start, end)); start = end;
  }
  return parts;
};
// A path in prose ends at one of these, unless it is quoted or the longer path is on disk.
const pathEnd = "\\s'\"`<>()\\[\\]{},;";
const quotes = "'\"`";
const piece = new RegExp(`^ +[^${pathEnd}]+`);
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
/** Keeps local paths out of room text: a Project folder becomes its name, a path under it becomes relative, and any other path under the home folder becomes its last part. */
export const roomPaths = (folders: readonly (readonly [folder: string, name: string])[]) => {
  const projects = new Map(folders.flatMap(([folder, name]) => [[real(folder), name], [folder, name]] as const));
  const roots = [...new Set([...projects.keys(), real(homedir()), homedir()])].sort((left, right) => right.length - left.length);
  const literal = roots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // A folder ends at a slash, at an end mark, or at a full stop that ends the sentence.
  const pattern = new RegExp(`(${literal})(?=[/${pathEnd}]|[.:!?](?:[${pathEnd}]|$)|$)(/[^${pathEnd}]*)?`, "g");
  // A quoted path runs to its closing quote. A bare one takes the words after a space while the longer path, or a folder in it, is on disk.
  const find = (text: string): { start: number; end: number; root: string }[] => {
    const found: { start: number; end: number; root: string }[] = [];
    for (const match of text.matchAll(pattern)) {
      const start = match.index; let end = start + match[0].length;
      if (start < (found.at(-1)?.end ?? 0)) continue;
      const quote = text[start - 1] ?? "";
      // A quote not yet closed on its line runs to the end, so a streamed path waits for the rest.
      if (quote !== "" && quotes.includes(quote)) {
        const close = text.indexOf(quote, end); const line = text.indexOf("\n", end);
        if (close >= 0 && (line < 0 || close < line)) end = close; else if (close < 0 && line < 0) end = text.length;
      } else for (let reach = end, step = 0; step < 8; step += 1) {
        const next = piece.exec(text.slice(reach)); if (next === null) break;
        reach += next[0].length;
        const candidate = text.slice(start, reach).replace(/[.:!?]+$/, ""); const slash = candidate.lastIndexOf("/");
        if (existsSync(candidate) || slash > end - start && existsSync(candidate.slice(0, slash))) end = start + candidate.length;
      }
      found.push({ start, end, root: match[1]! });
    }
    return found;
  };
  const named = (root: string, rest: string): string => {
    const under = rest.slice(1);
    const name = projects.get(root);
    if (name !== undefined) return under.length > 0 ? under : name;
    return under.split("/").filter(Boolean).at(-1) ?? "the home folder";
  };
  // A path cut short is local too: one after an ellipsis, or one that starts inside a known folder. A repo path such as src/index.ts is neither.
  // ponytail: a repo path whose first two parts also appear inside a linked folder's path reads as cut short; match on more parts if that bites.
  const cut = (token: string): string => {
    const bare = token.replace(/[.:!?]+$/, ""); const ellipsis = /^(?:…|\.\.\.)/.exec(bare)?.[0] ?? "";
    const parts = bare.slice(ellipsis.length).replace(/^\/+/, "").split("/");
    if (ellipsis === "" && (bare.startsWith("/") || parts.length < 2 || !roots.some((root) => `${root}/`.includes(`${parts[0]}/${parts[1]}/`)))) return token;
    for (let size = parts.length; size > 0; size -= 1) {
      const root = roots.find((candidate) => projects.has(candidate) && candidate.endsWith(parts.slice(0, size).join("/")));
      if (root !== undefined) return named(root, `/${parts.slice(size).join("/")}`) + token.slice(bare.length);
    }
    return (parts.filter(Boolean).at(-1) ?? "the work folder") + token.slice(bare.length);
  };
  const token = new RegExp(`(?<![^${pathEnd}])[^${pathEnd}]*/[^${pathEnd}]*`, "g");
  return {
    scrub: (text: string): string => {
      let out = ""; let at = 0;
      for (const { start, end, root } of find(text)) { out += text.slice(at, start) + named(root, text.slice(start + root.length, end)); at = end; }
      return (out + text.slice(at)).replace(token, cut);
    },
    // A path can arrive split across outputs, so a tail that starts one, or a path not yet ended, waits for more text.
    held: (text: string): number => {
      let keep = 0;
      for (const root of roots) for (let size = Math.min(root.length, text.length); size > keep; size -= 1) if (root.startsWith(text.slice(-size))) { keep = size; break; }
      for (const { start, end } of find(text)) if (end === text.length) keep = Math.max(keep, end - start);
      const last = text.split(new RegExp(`[${pathEnd}]`)).at(-1) ?? "";
      if (/[/…]|\.\.$/.test(last)) keep = Math.max(keep, last.length);
      return keep;
    },
  };
};
