import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { requireReadableKeychain } from "../../credentials/keychain-state.js";
import { codexHooksPath, connectHookGroup, hookEvents } from "../harness-hook-carriers.js";
import { probeEnvironment } from "./agent-binary.js";
import { readOwnedFile } from "./owned-file.js";
import { tomlValueAt } from "./toml-fragment.js";

/*
 * Codex runs a hook only once it is trusted. Connect trusts its own hook, and nothing else, through
 * Codex's own app server: the same calls its /hooks screen makes. Codex works out each hash itself.
 */

// An admin requirements file or managed profile can override the owner's file, so then Connect cannot tell.
export const codexAdminManaged = (): boolean => {
  try { return ["/etc/codex/requirements.toml", "/etc/codex/managed_config.toml", "/Library/Managed Preferences/com.openai.codex.plist", join("/Library/Managed Preferences", userInfo().username, "com.openai.codex.plist")].some((path) => existsSync(path)); }
  catch { return true; }
};
/** Codex keeps both its sign ins in files only, and so never opens the keychain. */
export const codexFileOnly = (bytes: string): boolean =>
  tomlValueAt(bytes, "mcp_oauth_credentials_store") === '"file"' && tomlValueAt(bytes, "cli_auth_credentials_store") === '"file"' && !codexAdminManaged();

interface ListedHook { readonly key: string; readonly sourcePath: string; readonly isManaged: boolean; readonly currentHash: string; readonly trustStatus: string }
type Send = (method: string, params: unknown) => Promise<{ readonly result?: unknown; readonly error?: unknown }>;
/** Where Codex keeps the trust for one hook in its settings. */
const stateKey = (key: string): string => `hooks.state.${JSON.stringify(key)}`;

/** One short talk with `codex app-server` for this Codex home. It ends when the talk does, or after 30 seconds. */
const withAppServer = async <T>(binaryPath: string, configPath: string, talk: (send: Send) => Promise<T>): Promise<T> => {
  const home = dirname(configPath);
  const child = spawn(binaryPath, ["app-server"], { cwd: home, env: { ...probeEnvironment(), CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  let timer: NodeJS.Timeout | undefined;
  const ended = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("close", () => reject(new Error("Codex's app server ended before it answered.")));
    timer = setTimeout(() => reject(new Error("Codex's app server did not answer in 30 seconds.")), 30_000);
  });
  ended.catch(() => {});
  const waiting = new Map<number, (message: { result?: unknown; error?: unknown }) => void>();
  let buffer = ""; let next = 1;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      try { const message = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown }; if (message.id !== undefined) { waiting.get(message.id)?.(message); waiting.delete(message.id); } } catch { /* not a message */ }
    }
  });
  const send: Send = (method, params) => { const id = next++; child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); return Promise.race([new Promise<{ result?: unknown; error?: unknown }>((done) => waiting.set(id, done)), ended]); };
  try {
    await send("initialize", { clientInfo: { name: "enclavis-connect", title: "Enclavis Connect", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
    return await talk(send);
  } finally { clearTimeout(timer); child.stdin.end(); child.kill("SIGTERM"); }
};

/** Connect's own hooks as Codex lists them: in Codex's hooks.json, at a group that is exactly the one Connect writes. */
const connectHooks = (configPath: string, listed: { readonly result?: unknown }): ListedHook[] => {
  const path = codexHooksPath(configPath);
  let held: Record<string, unknown> = {};
  try { held = (JSON.parse(readOwnedFile(path) ?? "{}") as { hooks?: Record<string, unknown> }).hooks ?? {}; } catch { return []; }
  const hooks = ((listed.result as { data?: { hooks?: ListedHook[] }[] } | undefined)?.data ?? []).flatMap((entry) => entry.hooks ?? []);
  return hooks.filter((hook) => {
    if (hook.sourcePath !== path || hook.isManaged || !hook.key.startsWith(`${path}:`)) return false;
    // Codex names each hook by file, event, group and handler.
    const [snake, group, handler] = hook.key.slice(path.length + 1).split(":");
    const event = (snake ?? "").split("_").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
    const timeout = hookEvents.find(([name]) => name === event)?.[1];
    const groups = held[event];
    return handler === "0" && timeout !== undefined && Array.isArray(groups) && isDeepStrictEqual(groups[Number(group)], connectHookGroup("codex", timeout));
  });
};

/** Undefined when Codex can be started now without a keychain dialog, or why not. */
const keychainRefusal = async (configPath: string): Promise<string | undefined> => {
  let bytes: string | undefined;
  try { bytes = readOwnedFile(configPath); } catch { /* read as not file only */ }
  if (bytes !== undefined && codexFileOnly(bytes)) return undefined;
  try { await requireReadableKeychain(); return undefined; } catch { return "Connect cannot use your keychain now, so it did not ask Codex to trust its hook."; }
};

export type CodexTrustResult = { readonly wrote: boolean } | { readonly refused: string };

/** Trusts Connect's own hooks in Codex at the hash Codex gives now. Every other hook stays as it was. */
export const trustConnectHooks = async (binaryPath: string, configPath: string): Promise<CodexTrustResult> => {
  const keychain = await keychainRefusal(configPath);
  if (keychain !== undefined) return { refused: keychain };
  try {
    return await withAppServer(binaryPath, configPath, async (send) => {
      const mine = connectHooks(configPath, await send("hooks/list", { cwds: [dirname(configPath)] }));
      if (mine.length !== hookEvents.length) return { refused: "Codex does not list Connect's hook as one it may run. An admin setting may allow only their own hooks." };
      const due = mine.filter((hook) => hook.trustStatus !== "trusted");
      if (due.length === 0) return { wrote: false };
      // One entry per hook, at the hash Codex gives, so Codex writes no bare table of its own around them.
      const wrote = await send("config/batchWrite", { edits: due.map((hook) => ({ keyPath: stateKey(hook.key), value: { trusted_hash: hook.currentHash }, mergeStrategy: "upsert" })), reloadUserConfig: true });
      return wrote.result === undefined ? { refused: "Codex turned down Connect's request to trust its hook." } : { wrote: true };
    });
  } catch { return { refused: "Codex's app server did not answer, so Connect could not trust its hook." }; }
};

/** The trust entries in the owner's own Codex settings, as Codex reads them, with the version a write must match. */
const ownState = async (send: Send): Promise<{ readonly table: boolean; readonly keys: readonly string[]; readonly version?: string } | undefined> => {
  const layers = ((await send("config/read", { includeLayers: true })).result as { layers?: { name?: { type?: string }; version?: string; config?: { hooks?: { state?: unknown } } }[] } | undefined)?.layers;
  // Codex runs with its home at this config file's folder, so its user layer is this file.
  const own = layers?.find((layer) => layer.name?.type === "user");
  if (own === undefined) return undefined;
  const state = own.config?.hooks?.state;
  const table = typeof state === "object" && state !== null;
  return { table, keys: table ? Object.keys(state) : [], ...(own.version === undefined ? {} : { version: own.version }) };
};

/** Takes Connect's trust out of Codex, while its hooks are still listed, and leaves no empty trust table. Never fails a detach. */
export const forgetConnectHooks = async (binaryPath: string, configPath: string): Promise<void> => {
  if (await keychainRefusal(configPath) !== undefined) return;
  try {
    await withAppServer(binaryPath, configPath, async (send) => {
      const mine = new Set(connectHooks(configPath, await send("hooks/list", { cwds: [dirname(configPath)] })).map((hook) => hook.key));
      // A second try reads the settings again, in case the person changed them in between.
      for (let tries = 0; tries < 2; tries += 1) {
        const state = await ownState(send);
        if (state === undefined) return;
        const gone = state.keys.filter((key) => mine.has(key));
        const emptied = state.table && state.keys.length === gone.length;
        const edits = [...gone.map((key) => ({ keyPath: stateKey(key), value: null, mergeStrategy: "replace" })), ...emptied ? [{ keyPath: "hooks.state", value: null, mergeStrategy: "replace" }] : []];
        if (edits.length === 0) return;
        if ((await send("config/batchWrite", { edits, ...(state.version === undefined ? {} : { expectedVersion: state.version }), reloadUserConfig: false })).result !== undefined) return;
      }
    });
  } catch { /* the hook comes out below, and a trust with no hook runs nothing */ }
};
