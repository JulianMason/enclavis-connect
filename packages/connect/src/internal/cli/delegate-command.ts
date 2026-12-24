import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, statSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ModelDelegationV1, ModelDelegationsV1 } from "../../contracts/built-tool-types.js";
import { requestControl } from "../control/control-client.js";
import { said } from "./headless-command.js";
import { askWindow, type WindowSaysV1 } from "./window-ask.js";

const USAGE = "Usage: enclavis-connect delegate <label> --to-file <path> [--hours <n> | --no-end] [--models <a,b>] [--confirm] | delegate list [--json] | delegate revoke <label>";
const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
const POSIX = process.platform !== "win32";
type Issued = { readonly token: string; readonly delegation: ModelDelegationV1 };

const ANSWERS = (again: string): Readonly<Record<string, WindowSaysV1>> => ({
  declined: { said: "You declined, so Connect gave nothing.", fix: `Run ${again} to ask once more.` },
  expired: { said: "Nobody answered in time, so Connect gave nothing.", fix: `Run ${again} to ask once more.` },
  ended: { said: "The ask ended before you answered, so Connect gave nothing.", fix: `Run ${again} to ask again.` },
  stopped: { said: "Connect stopped while it made the delegation.", fix: "Run enclavis-connect delegate list to see whether it is there." },
  app_closed: { said: "Connect asks for your yes in its window before it lets anything use your models.", fix: `Open the Connect app on ${HERE}, then run ${again}.` },
  ask_open: { said: "Another program already waits for your yes.", fix: `Answer it first, then run ${again}.` },
});

/* The credential goes only into a plain file only you can read. A new file is made 0600; an existing one must already be that, and yours. */
const fileRefused = (path: string): string | undefined => {
  let found;
  try { found = lstatSync(path); } catch {
    try { return statSync(dirname(path)).isDirectory() ? undefined : `${dirname(path)} is not a folder.`; } catch { return `The folder ${dirname(path)} does not exist.`; }
  }
  if (found.isSymbolicLink()) return `${path} is a symbolic link. Connect writes the credential only to a plain file.`;
  if (!found.isFile()) return `${path} is not a plain file.`;
  if (POSIX && ((found.mode & 0o777) !== 0o600 || found.uid !== process.getuid?.())) return `${path} already exists, and it is not yours alone (mode 0600). Pick a new path, or remove that file first.`;
  return undefined;
};

const keepIn = (path: string, token: string): void => {
  const existed = (() => { try { lstatSync(path); return true; } catch { return false; } })();
  const descriptor = openSync(path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (existed ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
  try {
    if (!existed && POSIX) fchmodSync(descriptor, 0o600);
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || POSIX && ((opened.mode & 0o777) !== 0o600 || opened.uid !== process.getuid?.())) throw new Error(`${path} changed while Connect asked. The credential was not written; revoke it with enclavis-connect delegate revoke.`);
    ftruncateSync(descriptor, 0);
    writeSync(descriptor, `${token}\n`);
  } finally { closeSync(descriptor); }
};

const flag = (args: readonly string[], name: string): string | undefined => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const ends = (iso: string | null): string => iso === null ? "you revoke it" : new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const modelsOf = (delegation: ModelDelegationV1): string => delegation.models === null ? "any model" : delegation.models.join(", ");

const list = async (json: boolean): Promise<number> => {
  const read = await requestControl("tokens.read", "query", { agentId: "delegation" }) as ModelDelegationsV1;
  if (json) { process.stdout.write(`${JSON.stringify(read.delegations, null, 2)}\n`); return 0; }
  if (read.delegations.length === 0) { process.stdout.write("No live delegations.\n"); return 0; }
  process.stdout.write(read.delegations.map((one) => `${one.label}: ${modelsOf(one)}, ${one.expiresAt === null ? "until you revoke it" : `ends ${ends(one.expiresAt)}`}, ${one.calls} ${one.calls === 1 ? "call" : "calls"}\n`).join(""));
  return 0;
};

const revoke = async (label: string): Promise<number> => {
  const answer = await requestControl("tokens.change", "commit", { op: "revoke", agentId: "delegation", tokenId: label }) as { revoked?: unknown };
  if (answer.revoked !== true) { console.error(`No live delegation is labelled "${label}".`); return 1; }
  process.stdout.write(`Revoked "${label}". Anything that uses it stops now.\n`);
  return 0;
};

/*
 * enclavis-connect delegate: lets another program use this Connect's models for a while, or until revoked with --no-end, and nothing else.
 * Where Connect has a window, one Approve there gives it; on a headless Connect, --confirm does.
 * The credential is written only to the file, never shown.
 */
export const runDelegateCommand = async (args: readonly string[]): Promise<number> => {
  const [first, ...rest] = args;
  try {
    if (first === "list" && rest.every((arg) => arg === "--json")) return await list(rest.includes("--json"));
    if (first === "revoke" && rest.length === 1) return await revoke(rest[0]!);
    const label = first?.trim() ?? "";
    const file = flag(rest, "--to-file");
    const hours = flag(rest, "--hours");
    const models = flag(rest, "--models")?.split(",").map((model) => model.trim()).filter(Boolean);
    const known = rest.every((arg, index) => ["--to-file", "--hours", "--models"].includes(rest[index - 1] ?? "") || ["--to-file", "--hours", "--models", "--confirm", "--no-end"].includes(arg));
    const noEnd = rest.includes("--no-end");
    const lifetimeMs = noEnd ? null : hours === undefined ? undefined : Math.round(Number(hours) * 3_600_000);
    if (label === "" || label.startsWith("--") || file === undefined || !known || noEnd && hours !== undefined || typeof lifetimeMs === "number" && !(lifetimeMs > 0) || models !== undefined && models.length === 0) { console.error(USAGE); return 2; }
    const path = resolve(file);
    const refused = fileRefused(path);
    if (refused !== undefined) { console.error(refused); return 1; }
    const delegation = { label, ...lifetimeMs === undefined ? {} : { lifetimeMs }, ...models === undefined ? {} : { models } };
    let issued: Issued;
    try { issued = await requestControl("tokens.change", "commit", { op: "delegate", agentId: "delegation", name: label, ...lifetimeMs === undefined ? {} : { lifetimeMs }, ...models === undefined ? {} : { models } }, undefined, undefined, rest.includes("--confirm")) as Issued; }
    catch (error) {
      if (!(error instanceof Error && error.message.includes("connect_window_required"))) throw error;
      const again = ["enclavis-connect delegate", ...args.map((arg) => /^[\w./,:=-]+$/.test(arg) ? arg : `"${arg}"`)].join(" ");
      const asked = await askWindow<Issued>({ delegation }, ANSWERS(again));
      if (asked === undefined) throw error;
      if (!("token" in asked)) { console.error(`${asked.said}\n${asked.fix}`); return 1; }
      issued = asked;
    }
    keepIn(path, issued.token);
    process.stdout.write(`Saved the delegation "${issued.delegation.label}" to ${path}. It may use ${modelsOf(issued.delegation)} on this Connect, and nothing else, until ${ends(issued.delegation.expiresAt)}.\nRevoke it with: enclavis-connect delegate revoke "${issued.delegation.label}"\n`);
    return 0;
  } catch (error) {
    console.error(said(error));
    return 1;
  }
};
