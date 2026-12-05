import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname } from "node:path";

/**
 * What the file holding the served address had to say.
 *
 * A missing record and an unreadable one are not the same answer. Nothing was
 * ever written means no agent can be holding an address from this daemon. A
 * record this daemon cannot read means an agent may well be holding one, and
 * this daemon cannot say it is the address it is now serving on.
 */
export type AddressRecord =
  | { readonly kind: "none" }
  | { readonly kind: "lost" }
  | { readonly kind: "port"; readonly port: number };

/** A record is a port number in a line of text. Anything larger is not one. */
const addressRecordLimit = 4096;

/** The port this daemon served on last, when one was written and is usable. */
export const rememberedPort = (file: string | undefined): AddressRecord => {
  if (file === undefined) return { kind: "none" };
  let handle: number;
  try {
    // Opened without following a link and without waiting. The only file this
    // daemon reads here is the file it wrote itself. A link put in its place
    // names somewhere else, and a pipe put there would hold this start open for
    // as long as nobody writes to it, which is to say for as long as it is left.
    // ponytail: Windows has no O_NOFOLLOW, so the link is looked for first; the data folder admits only this user, so nobody can swap it in between.
    if (process.platform === "win32" && lstatSync(file).isSymbolicLink()) return { kind: "lost" };
    handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // Not there at all is the one case where nothing was kept, so nothing was
    // lost. Every other refusal is a record this daemon cannot read.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "lost" };
  }
  try {
    const held = fstatSync(handle);
    // Read only after it is known to be a plain file of a few bytes, so a pipe
    // that never ends or a large file cannot be read into memory here.
    if (!held.isFile() || held.size > addressRecordLimit) return { kind: "lost" };
    const port = (JSON.parse(readFileSync(handle, "utf8")) as { readonly port?: unknown }).port;
    // Below 1024 needs privilege this daemon does not have and must never ask
    // for, so such a number is not a record this daemon can have written.
    return typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65_535
      ? { kind: "port", port }
      : { kind: "lost" };
  } catch { return { kind: "lost" }; }
  finally { closeSync(handle); }
};

/**
 * Writes the served address whole or not at all.
 *
 * A half written file would read back as a lost address, which would send the
 * next start to a new port and break every attached agent. The rename is the
 * commit. A failure is thrown, never swallowed: the caller decides what to do
 * about an address it cannot write down, and it does not carry on serving on
 * one no later start will ask for.
 */
export const rememberPort = (file: string | undefined, port: number): void => {
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A name nobody else can guess, made only if it is not already there, so a
  // file laid in the way beforehand is neither written through nor followed.
  const beside = `${file}.tmp-${randomBytes(12).toString("hex")}`;
  try {
    // Flushed before the rename, so a machine that stops right after it does
    // not come back to a name that points at nothing.
    writeFileSync(beside, `${JSON.stringify({ port })}\n`, { mode: 0o600, flag: "wx", flush: true });
    renameSync(beside, file);
    // The new name is flushed as well. Without this a machine that stops right
    // after the rename can come back to the contents but not the name, which
    // reads as a lost address and sends the next start to a new port. That is
    // the very outcome this file exists to prevent.
    //
    // A flush that fails is raised, not swallowed. Reporting a name written
    // down when it may not be is the failure this whole function is here to
    // avoid, and the caller gives the socket back rather than serve on an
    // address no later start may ask for. This is ordinary filesystem crash
    // consistency: it does not promise anything about a drive's own cache.
    // Windows cannot open a folder to flush it (EPERM); NTFS journals the rename itself.
    if (process.platform !== "win32") {
      const folder = openSync(dirname(file), "r");
      try { fsyncSync(folder); } finally { closeSync(folder); }
    }
  } catch (error) {
    // Sweeping up may itself be refused, in the very case that brought us here.
    // The failure to report is the one the caller asked about, not this one.
    try { rmSync(beside, { force: true }); } catch { throw error; }
    throw error;
  }
};

/**
 * Takes one address, and says whether it could be had.
 *
 * A port another program holds is an answer, not a failure: the caller then
 * takes a free one. Anything else is thrown, because a daemon that cannot bind
 * loopback at all must not carry on as though it had.
 */
export const bindLoopback = async (server: Server, port: number): Promise<boolean> =>
  await new Promise<boolean>((resolve, reject) => {
    const refused = (error: NodeJS.ErrnoException): void => {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    };
    const ready = (): void => { server.off("error", refused); resolve(true); };
    server.once("error", refused);
    server.once("listening", ready);
    server.listen(port, "127.0.0.1");
  });
