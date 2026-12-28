import { execFile } from "node:child_process";
import { hostname } from "node:os";
import type { ConnectionSnapshotV1 } from "../../contracts/types.js";
import type { RunnerBridge } from "../reach/runner-bridge.js";

const KEEP_MS = 5 * 60_000;
const tidy = (text: string): string => Array.from(text.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim()).slice(0, 64).join("").trim();
const usable = (name: string): string | undefined => name !== "" && name.toLowerCase() !== "localhost" ? name : undefined;

/** The host name without .local; on Windows this is the computer name. Control characters go and at most 64 characters stay; empty or localhost means no name. */
export const hostName = (): string | undefined => usable(tidy(hostname().replace(/\.local$/i, "")));

let kept: { readonly name: Promise<string | undefined>; readonly at: number } | undefined;
/** This computer's name as its owner set it: on macOS the ComputerName from System Settings, else the host name. Kept five minutes, so a polled snapshot does not run scutil each time. */
export const computerName = (): Promise<string | undefined> => {
  if (kept !== undefined && Date.now() - kept.at < KEEP_MS) return kept.name;
  const named = process.platform !== "darwin" ? Promise.resolve("") : new Promise<string>((resolve) => { execFile("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 5_000 }, (error, stdout) => resolve(error === null ? stdout : "")); });
  kept = { name: named.then((text) => usable(tidy(text)) ?? hostName()), at: Date.now() };
  return kept.name;
};

/** Adds this computer's name and its runner state to the snapshot, so a linked web can say which computer it reads and whether chats can run on it. */
export const withComputerName = <Owner extends { snapshot(query: never): Promise<ConnectionSnapshotV1> }>(runner: Pick<RunnerBridge, "shown">, owner: Owner): Owner => ({
  ...owner,
  snapshot: async (query: never) => {
    const [snapshot, name, shown] = await Promise.all([owner.snapshot(query), computerName(), runner.shown()]);
    return name === undefined ? snapshot : { ...snapshot, computer: { name, runner: shown } };
  },
});
