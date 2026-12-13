/*
 * The session files a harness keeps one folder down from a root, each a JSON lines transcript, as
 * Claude Code and Pi keep them. A file is read again only when its size or time changed, so a phone
 * that lists sessions often does not read every transcript each time. A transcript can grow to
 * gigabytes, so a file is only ever read at its ends, never whole.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

type Row = Record<string, any>;

const parse = (text: string): Row[] => text.split("\n").flatMap((line) => {
  if (line === "") return [];
  try { const row: unknown = JSON.parse(line); return typeof row === "object" && row !== null ? [row as Row] : []; } catch { return []; }
});

/**
 * The whole lines in the first `head` and the last `tail` bytes of a JSON lines file, oldest first.
 * A file no bigger than both together is read whole. A line cut at either edge is left out.
 */
export const readEnds = async (file: string, head: number, tail: number): Promise<Row[] | undefined> => {
  const handle = await open(file, "r").catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const { size } = await handle.stat();
    const slice = async (start: number, length: number): Promise<string> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.toString("utf8", 0, bytesRead);
    };
    if (size <= head + tail) return parse(await slice(0, size));
    const first = head === 0 ? "" : await slice(0, head);
    const last = tail === 0 ? "" : await slice(size - tail, tail);
    return [...parse(first.slice(0, first.lastIndexOf("\n") + 1)), ...parse(last.slice(last.indexOf("\n") + 1))];
  } catch { return undefined; } finally { await handle.close(); }
};

export const createTranscriptScan = <T>(readOne: (file: string) => Promise<T | undefined>): (root: string) => Promise<T[]> => {
  const read = new Map<string, { readonly mark: string; readonly value: T | undefined }>();
  const whole = async (root: string): Promise<T[]> => {
    const folders = await readdir(root).catch(() => [] as string[]);
    const files = (await Promise.all(folders.map(async (folder) => (await readdir(join(root, folder)).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl")).map((name) => join(root, folder, name))))).flat();
    const found: (T | undefined)[] = [];
    // One file at a time, so a scan holds one file's ends at most.
    for (const file of files) {
      const facts = await stat(file).catch(() => undefined);
      const mark = `${facts?.size}:${facts?.mtimeMs}`;
      const before = read.get(file);
      if (before?.mark === mark) { found.push(before.value); continue; }
      const value = await readOne(file);
      read.set(file, { mark, value });
      found.push(value);
    }
    const present = new Set(files);
    for (const file of read.keys()) if (!present.has(file)) read.delete(file);
    return found.filter((each) => each !== undefined) as T[];
  };
  // A phone asks for its list, projects and asks at once: they share the one scan running.
  const running = new Map<string, Promise<T[]>>();
  return (root) => {
    const now = running.get(root) ?? whole(root).finally(() => running.delete(root));
    running.set(root, now);
    return now;
  };
};
