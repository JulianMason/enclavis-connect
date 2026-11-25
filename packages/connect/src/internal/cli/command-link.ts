import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CommandLineV1 } from "../../contracts/built-tool-types.js";

/**
 * The connect and enclavis-connect commands ship inside the app. One click puts
 * links to them in ~/.local/bin, a folder in the person's own home, so a shell
 * finds them with no sudo and no system dialog. The links point into the
 * installed app, so an update that replaces the app keeps them working.
 */
export type CommandLinkV1 = CommandLineV1["state"];

const names = ["connect", "enclavis-connect"] as const;
const shown = "~/.local/bin";
const folder = (): string => join(homedir(), ".local", "bin");
const inApp = (name: string): string => join("Contents", "Resources", "bin", name);
const target = (name: string): string | undefined => {
  const app = process.env.ENCLAVIS_CONNECT_INSTALL_PATH;
  return app === undefined || app === "" ? undefined : join(app, inApp(name));
};
const linkOf = (path: string): string | undefined | null => {
  try { return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null; } catch { return undefined; }
};
/* A link into any copy of Connect is Connect's own; any other file or link is the person's. */
const ours = (name: string, now: string | undefined | null): boolean => typeof now === "string" && now.endsWith(inApp(name));

export const commandLink = (): CommandLinkV1 => {
  if (target(names[0]) === undefined) return "no_app";
  return names.every((name) => linkOf(join(folder(), name)) === target(name)) ? "linked" : "not_linked";
};

/* The shell reads these at start. A mention of .local/bin in one of them is taken as the folder being on PATH. */
const startupFiles = [".zshenv", ".zprofile", ".zshrc", ".zlogin", ".bash_profile", ".bashrc", ".profile", join(".config", "fish", "config.fish")];
const mentions = (name: string): boolean => {
  try { return readFileSync(join(homedir(), name), "utf8").includes(".local/bin"); } catch { return false; }
};

export const commandLine = (): CommandLineV1 => {
  const shell = basename(process.env.SHELL ?? "zsh");
  const onPath = (process.env.PATH ?? "").split(":").includes(folder()) || startupFiles.some(mentions);
  const [profile, line] = shell === "fish" ? ["~/.config/fish/config.fish", "fish_add_path ~/.local/bin"]
    : shell === "bash" ? ["~/.bash_profile", 'export PATH="$HOME/.local/bin:$PATH"'] : ["~/.zshrc", 'export PATH="$HOME/.local/bin:$PATH"'];
  return { schema: "CommandLineV1", state: commandLink(), onPath, profile, line };
};

/** Links both commands, or says why it did not in a sentence that names the fix. */
export const linkCommand = (): { readonly path: string } | { readonly refused: string } => {
  if (target(names[0]) === undefined) return { refused: "This Connect runs outside its app, so there is no command to link. Open Connect from Applications, then try again." };
  if (names.some((name) => linkOf(target(name)!) === undefined)) return { refused: "This copy of Connect has no command line tool. Update Connect, then try again." };
  const foreign = names.find((name) => { const now = linkOf(join(folder(), name)); return now !== undefined && !ours(name, now); });
  if (foreign !== undefined) return { refused: `${shown}/${foreign} is a file Connect did not make. Move it away, then try again.` };
  try {
    mkdirSync(folder(), { recursive: true });
    for (const name of names) {
      const path = join(folder(), name);
      if (linkOf(path) !== undefined) unlinkSync(path);
      symlinkSync(target(name)!, path);
    }
  } catch (error) {
    return { refused: `Connect could not write ${shown}: ${error instanceof Error ? error.message : String(error)}. Check that the folder is yours, then try again.` };
  }
  return { path: shown };
};

/** Takes away the links Connect made. A file of the same name that Connect did not make stays. */
export const unlinkCommand = (): { readonly removed: number } | { readonly refused: string } => {
  let removed = 0;
  try {
    for (const name of names) {
      const path = join(folder(), name);
      if (ours(name, linkOf(path))) { unlinkSync(path); removed += 1; }
    }
  } catch (error) {
    return { refused: `Connect could not change ${shown}: ${error instanceof Error ? error.message : String(error)}. Check that the folder is yours, then try again.` };
  }
  return { removed };
};
