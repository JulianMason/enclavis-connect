/*
 * The session files a harness keeps one folder down from a root, each a JSON lines transcript, as
 * Claude Code and Pi keep them. A file is read again only when its size or time changed, so a phone
 * that lists sessions often does not read every transcript each time.
 */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export const createTranscriptScan = <T>(readOne: (file: string) => Promise<T | undefined>): (root: string) => Promise<T[]> => {
  const read = new Map<string, { readonly mark: string; readonly value: T | undefined }>();
  return async (root) => {
    const folders = await readdir(root).catch(() => [] as string[]);
    const files = (await Promise.all(folders.map(async (folder) => (await readdir(join(root, folder)).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl")).map((name) => join(root, folder, name))))).flat();
    const found = await Promise.all(files.map(async (file): Promise<T | undefined> => {
      const facts = await stat(file).catch(() => undefined);
      const mark = `${facts?.size}:${facts?.mtimeMs}`;
      const before = read.get(file);
      if (before?.mark === mark) return before.value;
      const value = await readOne(file);
      read.set(file, { mark, value });
      return value;
    }));
    const present = new Set(files);
    for (const file of read.keys()) if (!present.has(file)) read.delete(file);
    return found.filter((each) => each !== undefined) as T[];
  };
};
