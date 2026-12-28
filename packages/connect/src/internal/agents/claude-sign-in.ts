import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { ConnectionSnapshotV1, HarnessModelsV1 } from "../../contracts/types.js";
import type { ClaudeSignInV1 } from "../../contracts/workbench-types.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { ask, onPath, probeEnvironment, stopAll } from "./adapters/agent-binary.js";
import { shellArg } from "./attachment-credentials.js";

/*
 * Sign in with Claude runs Claude Code's own, unchanged `claude auth login`, as the Enclavis runner does. Claude Code
 * keeps the sign in. Connect only passes on the link it opens, and the code the person pastes back, and asks
 * `claude auth status` whether it worked. Connect never reads, keeps or sends the sign in itself.
 */

// ponytail: the names Claude Code resolves to the current model of each kind. List them live if Claude Code ever prints its list.
const CLAUDE_CODE: HarnessModelsV1 = Object.freeze({ agentId: "claude-code", harness: "Claude Code", provider: "Claude", models: Object.freeze(["opus", "sonnet", "haiku"]) });
const SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;
const LOGIN_MS = 10 * 60_000;
const said = (status: "signed_in" | "not_installed"): ClaudeSignInV1 => ({ schema: "ClaudeSignInV1", status });
const refused = (cause: string): ClaudeSignInV1 => ({ schema: "ClaudeSignInV1", status: "refused", cause });

const claude = (): string | undefined => onPath("claude", process.env.PATH ?? "");
const environment = (binary: string): NodeJS.ProcessEnv => {
  const plain = probeEnvironment();
  // A tool from nvm or volta starts with `#!/usr/bin/env node`, so its own folder goes first on PATH.
  return { ...plain, PATH: [dirname(binary), plain.PATH].join(delimiter) };
};

/** The first Claude sign in page in what Claude Code printed or opened. Any other link is ignored. */
const signInUrl = (text: string): string | undefined => {
  for (const match of text.replaceAll(/\p{Cc}\[[0-9;?]*[ -/]*[@-~]/gu, "").matchAll(/https:\/\/\S+/g)) {
    try {
      const url = new URL(match[0].replace(/[.,;:!?)>\]"']+$/, ""));
      if (url.protocol === "https:" && !url.username && !url.password && SIGN_IN_HOSTS.test(url.hostname)) return url.href;
    } catch { continue; }
  }
  return undefined;
};
/** A page that sends the person back to Claude Code on this computer finishes by itself; any other shows a code to paste. */
const pastes = (url: string): boolean => {
  try { const back = new URL(new URL(url).searchParams.get("redirect_uri") ?? ""); return back.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(back.hostname); } catch { return true; }
};

let known: { readonly at: number; readonly signedIn: boolean } | undefined;
let asking: Promise<boolean> | undefined;
const readStatus = (binary: string): Promise<boolean> => asking ??= ask(binary, ["auth", "status", "--json"], 15_000, environment(binary)).then((printed) => {
  let signedIn = false;
  try {
    // SAFETY: only `loggedIn === true` is read, so any other JSON reads as not signed in.
    signedIn = (JSON.parse(printed ?? "") as { loggedIn?: unknown }).loggedIn === true;
  } catch { /* not signed in */ }
  known = { at: Date.now(), signedIn };
  return signedIn;
}).finally(() => { asking = undefined; });
/** Whether Claude Code is signed in on its own. A known answer comes at once and renews after 10 seconds. */
const signedIn = async (fresh = false): Promise<boolean> => {
  const binary = claude();
  if (binary === undefined) { known = undefined; return false; }
  if (fresh || known === undefined) return readStatus(binary);
  if (Date.now() - known.at > 10_000) void readStatus(binary);
  return known.signedIn;
};

interface Login { readonly child: ChildProcess; readonly ended: Promise<void>; readonly captured: string; printed?: string; printedAt?: number }
let login: Login | undefined;

// A sign in left open ends after LOGIN_MS, or when Connect stops.
const start = (binary: string): Login => {
  const folder = join(dataDirectory(), "agents", "claude-sign-in");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const captured = join(folder, "url");
  const partial = join(folder, "url.partial");
  rmSync(captured, { force: true });
  // Claude Code opens its sign in page through BROWSER. This one only writes the link down, for the window to open.
  const browser = writePrivateFile(folder, "browser", `#!/bin/sh\nprintf '%s\\n' "$1" > ${shellArg(partial)} && mv ${shellArg(partial)} ${shellArg(captured)}\n`, 0o700);
  const child = spawn(binary, ["auth", "login", "--claudeai"], { cwd: folder, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", env: { ...environment(binary), BROWSER: browser } });
  const held: Login = { child, captured, ended: new Promise((resolve) => { child.on("close", () => resolve()); child.on("error", () => resolve()); }) };
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    if (text.length < 16_384) text += chunk.toString("utf8");
    if (held.printed === undefined) { held.printed = signInUrl(text); if (held.printed !== undefined) held.printedAt = Date.now(); }
  });
  const timer = setTimeout(() => stopAll(child), LOGIN_MS);
  timer.unref();
  void held.ended.then(() => { clearTimeout(timer); if (login === held) login = undefined; known = undefined; });
  return held;
};

/** The link Claude Code opened, or after a second the one it printed, or nothing when it stopped first. */
const linkOf = async (held: Login): Promise<{ readonly url: string; readonly code: boolean } | undefined> => {
  let ended = false;
  void held.ended.then(() => { ended = true; });
  for (const until = Date.now() + 30_000; Date.now() < until && !ended;) {
    let opened: string | undefined;
    try { opened = signInUrl(readFileSync(held.captured, "utf8")); } catch { /* not opened yet */ }
    if (opened !== undefined) return { url: opened, code: pastes(opened) };
    if (held.printed !== undefined && Date.now() - (held.printedAt ?? 0) > 1000) return { url: held.printed, code: true };
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return undefined;
};

/** One press of Sign in with Claude: signed in already, the sign in page to open, or with `code`, the code claude.ai showed. */
export const claudeSignIn = async (code?: string): Promise<ClaudeSignInV1> => {
  const binary = claude();
  if (binary === undefined) return said("not_installed");
  if (code !== undefined) {
    const held = login;
    if (held === undefined) return refused("That sign in has ended. Start it again.");
    if (!/^\S{1,4096}$/.test(code)) return refused("Paste the code that claude.ai shows, then try again.");
    held.child.stdin?.write(`${code}\n`);
    await Promise.race([held.ended, new Promise((resolve) => setTimeout(resolve, 60_000))]);
    return await signedIn(true) ? said("signed_in") : refused("Claude Code did not finish signing in. Start it again.");
  }
  if (await signedIn(true)) return said("signed_in");
  login ??= start(binary);
  const link = await linkOf(login);
  if (link === undefined) { stopAll(login.child); return refused("Claude Code did not show a sign in page. Try again."); }
  return { schema: "ClaudeSignInV1", status: "link", ...link };
};

/** Ends a sign in still open when Connect stops. */
export const stopClaudeSignIn = (): void => { if (login !== undefined) stopAll(login.child); };

/** Adds Claude Code and its models to the snapshot while Claude Code is signed in on its own, so an agent can pick that pair. */
export const withHarnessModels = <Owner extends { snapshot(query: never): Promise<ConnectionSnapshotV1> }>(owner: Owner): Owner => ({
  ...owner,
  snapshot: async (query: never) => {
    const snapshot = await owner.snapshot(query);
    return await signedIn() ? { ...snapshot, harnessModels: [CLAUDE_CODE] } : snapshot;
  },
});
