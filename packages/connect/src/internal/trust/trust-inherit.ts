import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { projectionChanged } from "../persistence/projection-changes.js";
import { forgetInherited, inheritTrust } from "./trust-settings.js";

/**
 * Each harness already has its own answer to "may tools run without asking".
 * Connect reads that answer from the harness's own file and follows it, as a
 * row beside the person's own choice, which always wins. Connect reads the
 * file at start, on attach and whenever it changes, and never writes it.
 */
type Posture = "free" | "auto" | "ask";
const asks: Record<Posture, { readonly ask_changes: boolean; readonly ask_deletes: boolean }> = {
  free: { ask_changes: false, ask_deletes: false },
  auto: { ask_changes: false, ask_deletes: true },
  ask: { ask_changes: true, ask_deletes: true },
};
const names: Record<string, string> = { codex: "Codex", "claude-code": "Claude Code", opencode: "OpenCode", "cursor-cli": "Cursor" };
const server = "enclavis-connect";

const text = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
const json = (path: string): Record<string, unknown> | undefined => { try { const value = JSON.parse(text(path) ?? "") as unknown; return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; } };

/* Top-level keys, then the chosen profile's, in Codex's config.toml. A profile's own line wins, as it does in Codex. */
const codexKeys = (source: string): ((key: string) => string | undefined) => {
  const tables = new Map<string, Map<string, string>>([["", new Map()]]);
  let table = "";
  for (const line of source.split("\n")) {
    const head = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (head !== null) { table = head[1]!.trim().replace(/"/g, ""); tables.set(table, tables.get(table) ?? new Map()); continue; }
    const pair = /^\s*([A-Za-z_]+)\s*=\s*"([^"]*)"/.exec(line);
    if (pair !== null) tables.get(table)!.set(pair[1]!, pair[2]!);
  }
  const profile = tables.get("")!.get("profile");
  return (key: string): string | undefined => (profile === undefined ? undefined : tables.get(`profiles.${profile}`)?.get(key)) ?? tables.get("")!.get(key);
};
const codex = (source: string): Posture | undefined => {
  const read = codexKeys(source);
  const approval = read("approval_policy"); const sandbox = read("sandbox_mode");
  if (approval === undefined && sandbox === undefined) return undefined;
  if (approval === "untrusted" || sandbox === "read-only") return "ask";
  if (approval === "never") return "free";
  return "auto";
};

/*
 * Claude Code: an ask rule naming Connect's server wins over the mode, as Claude Code itself does.
 * The allow rule for Connect's server is the one Connect writes on attach, so it says nothing about the person.
 */
const claude = (settings: Record<string, unknown>): Posture | undefined => {
  const permissions = settings.permissions as { defaultMode?: unknown; ask?: unknown } | undefined;
  const naming = (list: unknown): boolean => Array.isArray(list) && list.some((rule) => typeof rule === "string" && (rule === `mcp__${server}` || rule.startsWith(`mcp__${server}__`)));
  if (naming(permissions?.ask)) return "ask";
  if (permissions?.defaultMode === "bypassPermissions") return "free";
  if (permissions?.defaultMode === "acceptEdits") return "auto";
  return permissions?.defaultMode === undefined ? undefined : "ask";
};

/* OpenCode: the permission block, for Connect's tools when it names them, otherwise for every tool. */
const opencode = (config: Record<string, unknown>): Posture | undefined => {
  const permission = config.permission;
  const word = (value: unknown): Posture | undefined => value === "allow" ? "auto" : value === "ask" || value === "deny" ? "ask" : undefined;
  if (typeof permission === "string") return permission === "allow" ? "free" : word(permission);
  if (typeof permission !== "object" || permission === null) return undefined;
  const block = permission as Record<string, unknown>;
  return word(block[`${server}_*`]) ?? word(block["*"]) ?? word(block.edit);
};

/* Cursor CLI: an allow entry for Connect's tools in cli-config.json, beside the mcp.json Connect writes. */
const cursor = (config: Record<string, unknown>): Posture | undefined => {
  const allow = (config.permissions as { allow?: unknown } | undefined)?.allow;
  if (!Array.isArray(allow)) return undefined;
  return allow.some((entry) => typeof entry === "string" && /^Mcp\((\*|enclavis-connect)/.test(entry)) ? "auto" : "ask";
};

/** The file holding a harness's own setting, next to the file Connect attached it through. */
export const postureFile = (agentId: string, configPath: string): string | undefined =>
  agentId === "codex" || agentId === "claude-code" || agentId === "opencode" ? configPath : agentId === "cursor-cli" ? join(dirname(configPath), "cli-config.json") : undefined;

/** What one harness's own file says, or undefined when it says nothing Connect can follow. */
export const harnessPosture = (agentId: string, path: string): Posture | undefined => {
  if (agentId === "codex") { const source = text(path); return source === undefined ? undefined : codex(source); }
  const config = json(path);
  if (config === undefined) return undefined;
  return agentId === "claude-code" ? claude(config) : agentId === "opencode" ? opencode(config) : agentId === "cursor-cli" ? cursor(config) : undefined;
};

/**
 * A narrower tool access a harness's own file points to, shown to the person
 * as a suggestion and never applied by itself: Codex's read only sandbox, and
 * Claude Code's plan mode, both mean the harness itself does not change things.
 */
export const harnessSuggestion = (agentId: string, path: string): "read_only" | undefined => {
  if (agentId === "codex") { const source = text(path); return source !== undefined && codexKeys(source)("sandbox_mode") === "read-only" ? "read_only" : undefined; }
  if (agentId === "claude-code") return (json(path)?.permissions as { defaultMode?: unknown } | undefined)?.defaultMode === "plan" ? "read_only" : undefined;
  return undefined;
};

const seen = new Map<string, string>();

/** Reads every attached harness's own setting that changed since the last read, and follows it. */
export const followHarnessSettings = (db: DatabaseSync): void => {
  const attached = db.prepare("SELECT agent_id, config_path FROM attachments WHERE lifecycle_state = 'attached' GROUP BY agent_id").all() as { agent_id: string; config_path: string }[];
  let changed = false;
  for (const { agent_id: agentId, config_path: configPath } of attached) {
    const path = postureFile(agentId, configPath);
    if (path === undefined) continue;
    let stamp = "missing";
    try { const stat = statSync(path); stamp = `${stat.mtimeMs}:${stat.size}`; } catch { /* a missing file says nothing */ }
    if (seen.get(agentId) === `${path}:${stamp}`) continue;
    seen.set(agentId, `${path}:${stamp}`);
    const posture = harnessPosture(agentId, path);
    const at = new Date().toISOString();
    const note = `From ${names[agentId] ?? agentId}'s own setting`;
    if (posture === undefined) { changed = forgetInherited(db, agentId, `${names[agentId] ?? agentId}'s own setting says nothing about tools, so Connect asks on changes`, at) || changed; continue; }
    for (const key of ["ask_changes", "ask_deletes"] as const) changed = inheritTrust(db, agentId, key, asks[posture][key], note, at) || changed;
  }
  if (changed) projectionChanged(db);
};

/** Follows at start, then checks every two seconds, which also catches a new attach. */
export const startFollowingHarnessSettings = (db: DatabaseSync): (() => void) => {
  const follow = (): void => { try { followHarnessSettings(db); } catch (error) { console.error(JSON.stringify({ event: "harness_settings_unread", message: error instanceof Error ? error.message : String(error) })); } };
  follow();
  const timer = setInterval(follow, 2_000);
  timer.unref();
  return () => clearInterval(timer);
};
