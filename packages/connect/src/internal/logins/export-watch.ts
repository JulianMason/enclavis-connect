import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { open as openFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

/**
 * A guided export: Connect opens the app at its export step, then waits for
 * the file the person saves. Apple Passwords and Safari let no other app read
 * their logins, and a browser whose key Connect cannot read exports a CSV
 * too. Connect knows the file by its header, imports it and deletes it.
 */
export type ExportApp = "passwords" | "chrome";
export interface ExportWait { readonly app: ExportApp; readonly since: string; readonly steps: string }

const APPS: Record<ExportApp, { readonly bundle: string; readonly steps: string; readonly headers: readonly string[] }> = {
  passwords: { bundle: "com.apple.Passwords", steps: "In Passwords, choose File, then Export All Passwords. Save the file anywhere in Downloads, Desktop or Documents.", headers: ["title,url,username,password,notes,otpauth"] },
  chrome: { bundle: "com.google.Chrome", steps: "In Chrome, open Settings, then Passwords, then Export passwords. Save the file in Downloads, Desktop or Documents.", headers: ["name,url,username,password,note", "name,url,username,password"] },
};
const WAIT_MS = 15 * 60_000;
const folders = (): string[] => ["Downloads", "Desktop", "Documents"].map((name) => join(homedir(), name));

/** The first line of a file, read without the rest of it. */
const headerOf = async (path: string): Promise<string | undefined> => {
  const handle = await openFile(path, "r").catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const bytes = Buffer.alloc(256);
    const { bytesRead } = await handle.read(bytes, 0, 256, 0);
    return bytes.subarray(0, bytesRead).toString("utf8").replace(/^﻿/, "").split(/\r?\n/)[0]?.replace(/"/g, "").trim().toLowerCase();
  } finally { await handle.close(); }
};

export interface ExportWatcher {
  begin(app: ExportApp): Promise<ExportWait>;
  current(): ExportWait | undefined;
  cancel(): void;
}

/**
 * `found` imports the file and answers when it is done; Connect then deletes
 * the file, since it holds every password in plain text.
 */
export const createExportWatcher = (found: (path: string, app: ExportApp) => Promise<void>): ExportWatcher => {
  let waiting: { wait: ExportWait; watchers: FSWatcher[]; timer: NodeJS.Timeout; busy: Set<string> } | undefined;
  const cancel = (): void => {
    if (waiting === undefined) return;
    for (const watcher of waiting.watchers) watcher.close();
    clearTimeout(waiting.timer);
    waiting = undefined;
  };
  const check = async (folder: string, name: string): Promise<void> => {
    const now = waiting;
    if (now === undefined || !name.toLowerCase().endsWith(".csv")) return;
    const path = join(folder, name);
    if (now.busy.has(path)) return;
    const since = Date.parse(now.wait.since);
    const info = await stat(path).catch(() => undefined);
    if (info === undefined || !info.isFile() || info.mtimeMs < since - 2_000 || info.size === 0) return;
    if (!APPS[now.wait.app].headers.includes(await headerOf(path) ?? "")) return;
    now.busy.add(path);
    // A save writes in steps; wait for the size to settle before reading.
    for (let size = -1, tries = 0; tries < 20; tries += 1) {
      const next = (await stat(path).catch(() => undefined))?.size ?? -1;
      if (next === size) break;
      size = next;
      await new Promise((done) => setTimeout(done, 500));
    }
    cancel();
    try { await found(path, now.wait.app); } finally { await rm(path, { force: true }); }
  };
  return {
    begin: async (app) => {
      cancel();
      const wait: ExportWait = { app, since: new Date().toISOString(), steps: APPS[app].steps };
      const watchers: FSWatcher[] = [];
      for (const folder of folders()) {
        try { watchers.push(watch(folder, (_event, name) => { if (name !== null) void check(folder, String(name)).catch(() => undefined); })); } catch { /* A folder that is not there is not watched. */ }
      }
      waiting = { wait, watchers, timer: setTimeout(cancel, WAIT_MS), busy: new Set() };
      if (process.platform === "darwin" && !connectEnvironment.noMacDesktop()) execFile("/usr/bin/open", ["-b", APPS[app].bundle], () => undefined);
      return wait;
    },
    current: () => waiting?.wait,
    cancel,
  };
};
