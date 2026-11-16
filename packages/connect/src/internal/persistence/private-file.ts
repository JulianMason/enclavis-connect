import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Writes a file of Connect's own into a folder of its data directory. A
 * harness runs as the owner and can write there, so a link left at the name
 * must not send these bytes, or a mode, to the file it points at. The bytes go
 * to a new file of a name nobody can guess, made with its mode and only if it
 * is not there, and that file is renamed over the name. A rename replaces a
 * link and never follows it. A folder that is a link, or not a folder, is
 * refused.
 */
export const writePrivateFile = (folder: string, name: string, bytes: string, mode: number): string => {
  const stat = lstatSync(folder);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("connectd writes only into a real folder of its own");
  const target = join(folder, name);
  const temporary = join(folder, `.${name}.${randomBytes(12).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, bytes, { mode, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return target;
};
