/**
 * Writing one file that belongs to somebody else.
 *
 * Every adapter changes a file the owner keeps, so every adapter has to do the
 * same careful things: follow a link rather than replace it, refuse a link
 * pointing at nothing, read the file again as late as possible, write every
 * byte, flush before renaming. Written once here so no adapter has to remember
 * the list, and so a fix reaches all of them.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";

/** A path as the owner reads it, with the home folder written as ~. */
export const shownPath = (path: string): string => {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

/** The plan line that names the files an attachment changes and says how to undo it. */
export const whereAndUndo = (agent: string, ...paths: readonly string[]): string => `Connect makes these changes in ${paths.map(shownPath).join(" and ")}. To undo them, detach ${agent}. Connect then takes out only what it added.`;

/** The bytes at this path now, or nothing when there is no file. */
export const readOwnedFile = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, "utf8") : undefined);

/**
 * Puts these bytes at this path, or takes the file away when there are none.
 *
 * `expected` is what the file held when the caller last looked. The owner may
 * have saved it in the moment since, and their work is not Connect's to
 * discard, so this raises rather than writing over it.
 *
 * What this promises is about bytes and nothing else. Bytes that already match
 * are left alone, so nothing is written, no time is stamped and no permission
 * is normalised; a change to the file that leaves its bytes alone is a change
 * this cannot see; and a caller wanting one file fenced while it changes
 * another must fence it itself, because the one reading here is a reading, not
 * a hold.
 */
export const replaceOwnedFile = (path: string, bytes: string | undefined, expected: string | undefined): void => {
  // Many owners keep their dotfiles somewhere else and link to them. Renaming
  // over the link would replace the link with a plain file and quietly take the
  // file out of the set they keep, so the real file is what is written.
  //
  // A link whose file is not there points into a set this machine cannot see at
  // the moment. Connect writes nothing rather than turning the owner's link
  // into a plain file of its own and losing where it pointed.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true && !existsSync(path)) {
    throw new Error("the configuration file is a link to something that is not there");
  }
  const target = existsSync(path) ? realpathSync(path) : path;
  // Where the file lives can be changed as well as what is in it. Both are read
  // again as late as they can be, so a link the owner points somewhere else
  // while Connect is writing is a conflict, not a file overwritten in the wrong
  // place.
  const stillTheSource = (): boolean => (existsSync(path) ? realpathSync(path) : path) === target;
  const read = (): string | undefined => readOwnedFile(target);
  if (read() !== expected) throw new Error("the file changed underneath this write");
  // The file already holds what the caller wants it to hold. Writing it again
  // would change it: a file is replaced by a new one of the same name, so the
  // owner would lose the times, the links and whatever else they had set on the
  // old one, in return for the same bytes back.
  if (bytes === expected) return;
  if (bytes === undefined) {
    if (read() !== expected) throw new Error("the file changed underneath this write");
    // Taking a file away is as final as writing one, so where it lives is read
    // again here too. A link moved in the moment before this must not cost the
    // owner a file Connect never managed.
    if (!stillTheSource()) throw new Error("the file moved underneath this write");
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  // The owner's own permissions, so a file Connect writes back is still as open
  // or as closed as they left it. A file Connect makes is theirs alone.
  const existing = existsSync(target);
  const mode = existing ? statSync(target).mode & 0o777 : 0o600;
  // Written beside the target and renamed over it, so an interrupted write
  // leaves the old file whole rather than half of a new one. The bytes are
  // flushed first: a rename that arrives before its contents would leave an
  // empty configuration behind a power cut.
  //
  // The name cannot be guessed and the file must not already be there. Another
  // program on this machine can write in this folder, and a name it can work
  // out ahead of time is a name it can leave a link under. Connect would then
  // follow that link and write the owner's settings wherever it pointed.
  const beside = `${target}.enclavis-connect.${randomBytes(8).toString("hex")}.tmp`;
  const handle = openSync(beside, "wx", mode);
  try {
    const whole = Buffer.from(bytes, "utf8");
    let written = 0;
    // A filesystem with little room left can take part of a write and say so by
    // the count it returns rather than by failing. A part of a configuration
    // renamed into place is a broken configuration, so every byte is accounted
    // for before anything is put back.
    while (written < whole.byteLength) {
      const wrote = writeSync(handle, whole, written, whole.byteLength - written);
      if (wrote <= 0) throw new Error("this file could not be written whole");
      written += wrote;
    }
    // The umask can take bits off the mode given to open, so an existing
    // file's permissions are set again on the descriptor itself.
    if (existing && process.platform !== "win32") fchmodSync(handle, mode);
    fsyncSync(handle);
  } catch (error) {
    closeSync(handle);
    rmSync(beside, { force: true });
    throw error;
  }
  closeSync(handle);
  // Read once more, as late as this can be read. The owner may have saved their
  // file while Connect was writing its own, and the moment between this and the
  // rename is the whole of the remaining window.
  try {
    if (read() !== expected) throw new Error("the file changed underneath this write");
    if (!stillTheSource()) throw new Error("the file moved underneath this write");
  } catch (error) { rmSync(beside, { force: true }); throw error; }
  try { renameSync(beside, target); }
  catch (error) { rmSync(beside, { force: true }); throw error; }
  // The rename itself is flushed as well. Without this the new name can be lost
  // to a power cut while its contents survive, and the owner comes back to the
  // old file and a stray temporary one beside it.
  try {
    const folder = openSync(dirname(target), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } catch { /* A folder that cannot be flushed is not a write that failed. */ }
};
