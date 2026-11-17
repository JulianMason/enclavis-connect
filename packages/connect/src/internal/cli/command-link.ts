import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The connect command ships inside the app. One click puts a link to it in
 * ~/.local/bin, a folder in the person's own home, so a shell finds it with
 * no sudo and no system dialog. The link points into the installed app, so an
 * update that replaces the app keeps it working.
 */
export type CommandLinkV1 = "linked" | "not_linked" | "no_app";

const shown = "~/.local/bin/connect";
const place = (): string => join(homedir(), ".local", "bin", "connect");
const target = (): string | undefined => {
  const app = process.env.ENCLAVIS_CONNECT_INSTALL_PATH;
  return app === undefined || app === "" ? undefined : join(app, "Contents", "Resources", "bin", "connect");
};
const linkOf = (path: string): string | undefined | null => {
  try { return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null; } catch { return undefined; }
};

export const commandLink = (): CommandLinkV1 => {
  const command = target();
  if (command === undefined) return "no_app";
  return linkOf(place()) === command ? "linked" : "not_linked";
};

/** Links the command, or says why it did not in a sentence that names the fix. */
export const linkCommand = (): { readonly path: string } | { readonly refused: string } => {
  const command = target();
  if (command === undefined) return { refused: "This Connect runs outside its app, so there is no connect command to link. Open Connect from Applications, then try again." };
  if (linkOf(command) === undefined) return { refused: "This copy of Connect has no connect command. Update Connect, then try again." };
  const path = place();
  const now = linkOf(path);
  // A link into another copy of Connect is moved to this one; any other file or link is the person's own.
  if (now === null || (now !== undefined && !now.endsWith(join("Contents", "Resources", "bin", "connect")))) return { refused: `${shown} is a file Connect did not make. Move it away, then try again.` };
  try {
    mkdirSync(join(homedir(), ".local", "bin"), { recursive: true });
    if (now !== undefined) unlinkSync(path);
    symlinkSync(command, path);
  } catch (error) {
    return { refused: `Connect could not write ${shown}: ${error instanceof Error ? error.message : String(error)}. Check that the folder is yours, then try again.` };
  }
  return { path: shown };
};
