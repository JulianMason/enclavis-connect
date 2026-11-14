import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const windowsDeviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const nonPortableCharacter = /[<>:"\\|?*]/;
const hasControlCharacter = (value: string): boolean => [...value].some((character) => character.charCodeAt(0) < 0x20);

/** A refusal whose message is a plain sentence the owner can act on. */
export class BoundedFileRefusal extends Error {}

/** True when one path segment names the same file on macOS, Linux and Windows. */
export const isPortableSegment = (segment: string): boolean =>
  segment.length > 0 && segment !== "." && segment !== ".." && !nonPortableCharacter.test(segment) && !hasControlCharacter(segment) && !segment.endsWith(".") && !segment.endsWith(" ") && !windowsDeviceName.test(segment.split(".")[0]);

/** A relative, forward-slash path whose every segment is portable. */
export const portableRelativePath = (value: string): string => {
  if (value.startsWith("/") || !value.split("/").every(isPortableSegment)) throw new BoundedFileRefusal(`The path ${JSON.stringify(value)} is not portable. Connect refuses empty or dot segments, a backslash, a colon, the characters < > " | ? *, a name that ends in a dot or a space, and Windows device names. Rename the file, then try again.`);
  return value;
};

/** One size contract for every local folder Connect copies. */
export const treeLimits = Object.freeze({
  maximumFiles: 256,
  maximumFileBytes: 2 * 1024 * 1024,
  maximumTotalBytes: 16 * 1024 * 1024,
  maximumDepth: 16,
  maximumDirectories: 256,
  /** A root file Connect writes itself. Older builds wrote large ones. */
  maximumOwnedFileBytes: 64 * 1024 * 1024,
});

export interface BoundedTreeFileV1 {
  readonly path: string;
  readonly bytes: Buffer;
  readonly executable: boolean;
}

const mebibytes = (bytes: number): string => `${bytes / (1024 * 1024)} MiB`;

/**
 * Read a folder with every bound checked from lstat before any byte is read.
 * `ownedFile` names one root file that Connect writes; it is outside the
 * content bounds so an older, larger copy still reads and can be replaced.
 */
export const readBoundedTree = (root: string, ownedFile?: string): readonly BoundedTreeFileV1[] => {
  if (!existsSync(root)) return [];
  const files: BoundedTreeFileV1[] = [];
  let contentFiles = 0;
  let totalBytes = 0;
  let directories = 0;
  const visit = (current: string, depth: number): void => {
    const path = relative(root, current).split(sep).join("/");
    const entry = lstatSync(current);
    if (entry.isSymbolicLink()) throw new BoundedFileRefusal(`The folder has a link at ${path}. Connect does not copy symlinks. Replace the link with the real file, then try again.`);
    if (entry.isDirectory()) {
      if (depth > treeLimits.maximumDepth) throw new BoundedFileRefusal(`The folder is nested more than ${treeLimits.maximumDepth} levels deep. Connect stops there. Move the files nearer the top, then try again.`);
      directories += 1;
      if (directories > treeLimits.maximumDirectories) throw new BoundedFileRefusal(`The folder has more than ${treeLimits.maximumDirectories} folders inside it. Connect stops there. Remove folders you do not need, then try again.`);
      for (const child of readdirSync(current).sort()) visit(join(current, child), depth + 1);
      return;
    }
    if (!entry.isFile()) throw new BoundedFileRefusal(`The folder has an item at ${path} that is not a file. Connect copies real files only. Remove the item, then try again.`);
    if (ownedFile !== undefined && path === ownedFile) {
      if (entry.size > treeLimits.maximumOwnedFileBytes) throw new BoundedFileRefusal(`The Connect record at ${path} is larger than ${mebibytes(treeLimits.maximumOwnedFileBytes)}. Connect cannot read it. Remove the folder, then turn the skill on again.`);
    } else {
      contentFiles += 1;
      if (contentFiles > treeLimits.maximumFiles) throw new BoundedFileRefusal(`The folder has more than ${treeLimits.maximumFiles} files. Connect copies up to ${treeLimits.maximumFiles}. Remove files you do not need, then try again.`);
      if (entry.size > treeLimits.maximumFileBytes) throw new BoundedFileRefusal(`The file ${path} is larger than ${mebibytes(treeLimits.maximumFileBytes)}. Connect copies files up to that size. Make the file smaller, then try again.`);
      totalBytes += entry.size;
      if (totalBytes > treeLimits.maximumTotalBytes) throw new BoundedFileRefusal(`The folder is larger than ${mebibytes(treeLimits.maximumTotalBytes)}. Connect copies folders up to that size. Remove large files, then try again.`);
    }
    const bytes = readFileSync(current);
    if (bytes.byteLength !== entry.size) throw new BoundedFileRefusal(`The file ${path} changed while Connect read it. Wait until it stops changing, then try again.`);
    files.push({ path, bytes, executable: (entry.mode & 0o111) !== 0 });
  };
  visit(root, 0);
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
};

/**
 * Resolve a manifest path to a regular file strictly inside `root`. Both the
 * root and the file's parent are resolved through the filesystem, so a linked
 * folder or a `..` spelling cannot name a file outside the source.
 */
export const containedFilePath = (root: string, relativePath: string): string => {
  const realRoot = realpathSync(root);
  const candidate = resolve(realRoot, relativePath);
  const realParent = realpathSync(dirname(candidate));
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) throw new BoundedFileRefusal(`The file ${relativePath} is outside the source folder. Connect copies files inside it only. Move the file into the folder, then try again.`);
  const path = join(realParent, basename(candidate));
  const entry = lstatSync(path);
  if (entry.isSymbolicLink() || !entry.isFile()) throw new BoundedFileRefusal(`The item ${relativePath} is not a regular file. Connect does not copy symlinks or special files. Replace it with the real file, then try again.`);
  return path;
};
