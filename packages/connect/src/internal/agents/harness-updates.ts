/**
 * Keeps each harness current by itself.
 *
 * Once a day for each harness, Connect looks for a newer release from the
 * version its adapter has proved up, and updates to it the way that harness
 * was installed: Connect's own pinned copy, Homebrew,
 * npm, or OpenCode's own installer. A copy Connect cannot identify is left
 * alone. A harness that is running is skipped and tried again within the
 * hour. Each update, and each one that failed, is a row in Activity.
 * The owner turns this off in Settings. It is on until then.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1 } from "../../contracts/tool-call-types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { BackgroundClock } from "../background-clock.js";
import { sendOutbound } from "../upstream/http-request.js";
import { agentDisplayName, type AgentAdapter, type AgentInstallationV1 } from "./agent-adapter.js";
import { atLeast, probeEnvironment, versionOf } from "./adapters/agent-binary.js";

/**
 * The npm packages each harness is published as. An npm install updates within the package it came from,
 * so an OpenCode 1 install from opencode-ai stays there: @opencode/cli would collide with its opencode command.
 */
const NPM_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["@anthropic-ai/claude-code"], codex: ["@openai/codex"], droid: ["droid"], "grok-build": ["@xai-official/grok"],
  "kilo-code": ["@kilocode/cli"], openclaw: ["openclaw"], opencode: ["@opencode/cli", "opencode-ai"], pi: ["@earendil-works/pi-coding-agent"],
};
const DAY_MS = 24 * 60 * 60_000;
const COMMAND_MS = 15 * 60_000;

export const harnessUpdatesOn = (database: DatabaseSync): boolean =>
  (database.prepare("SELECT on_flag FROM harness_updates WHERE settings_id = 1").get() as { on_flag: number } | undefined)?.on_flag !== 0;

/** Reads the switch, or sets it when the body names `on`. The control layer decides who may turn it on. */
export const handleHarnessUpdates = (database: DatabaseSync, raw: string): { readonly status: number; readonly body: string } => {
  const asked = JSON.parse(raw) as { on?: unknown };
  if (typeof asked.on === "boolean") database.prepare("UPDATE harness_updates SET on_flag = ?, set_at = ? WHERE settings_id = 1").run(asked.on ? 1 : 0, new Date().toISOString());
  return { status: 200, body: JSON.stringify({ schema: "HarnessUpdatesV1", on: harnessUpdatesOn(database) }) };
};

type EventRow = { seq: number; at: string; agent_id: string; to_version: string; outcome: "updated" | "failed"; said: string };

/** Each update Connect made or tried is a row in Activity, as the harness it changed. */
export const harnessUpdateActivity = (database: DatabaseSync, query: ToolCallLogQueryV1): readonly ToolCallLogEntryV1[] => {
  if (query.waiting === true) return [];
  const wanted = query.tool?.trim().toLowerCase() ?? "";
  const rows = database.prepare("SELECT seq, at, agent_id, to_version, outcome, said FROM harness_update_events WHERE outcome IN (?, 'failed') ORDER BY seq DESC").all(query.failed === true ? "failed" : "updated") as EventRow[];
  return rows.filter((row) => wanted.length === 0 || row.said.toLowerCase().includes(wanted) || "harness update".includes(wanted)).map((row) => ({
    invocationId: `harness-update-${row.seq}`,
    occurredAt: row.at,
    agent: { attachmentId: `harness-update:${row.agent_id}`, label: agentDisplayName(row.agent_id) ?? row.agent_id },
    tool: { kind: "tool", operationKey: "harness_update", label: `Update to ${row.to_version}` },
    account: { connectionId: "harness-updates", label: "Harness updates" },
    outcome: row.outcome === "updated" ? "succeeded" : "failed",
    harnessUpdate: { said: row.said },
  }));
};

/** One line in Activity for a harness that moved to a new version: Connect updated it, or Connect checked it after an update. */
export const recordHarnessUpdate = (database: DatabaseSync, agentId: string, from: string, to: string, updated: boolean, said: string): void => {
  database.prepare("INSERT INTO harness_update_events (at, agent_id, from_version, to_version, outcome, said) VALUES (?, ?, ?, ?, ?, ?)").run(new Date().toISOString(), agentId, from, to, updated ? "updated" : "failed", said);
  console.error(JSON.stringify({ event: "harness_update", agentId, from, to, outcome: updated ? "updated" : "failed" }));
};

const run = (file: string, args: readonly string[], environment: NodeJS.ProcessEnv): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, [...args], { env: environment, timeout: COMMAND_MS, maxBuffer: 16 << 20 }, (error, stdout) => error === null ? resolve(stdout) : reject(error));
});

/** The program file a process runs, as the system reports it. */
const executable = async (pid: string): Promise<string> =>
  (await run("/usr/sbin/lsof", ["-a", "-p", pid, "-d", "txt", "-Fn"], probeEnvironment())).split("\n").find((line) => line.startsWith("n"))?.slice(1) ?? "";

/** A process that only asks a program its version, as Connect and other tools do, and ends at once. */
const versionProbe = (words: readonly string[]): boolean => words.length <= 3 && /^(?:--)?version$/.test(words.at(-1) ?? "");

/**
 * Whether any process on this machine runs this copy: one started by its path,
 * or one started by its bare name whose program file is inside this install.
 * A process that is ending, or only asks the version, is not a session.
 * Anything Connect cannot read counts as running, so an update waits rather than run under a session.
 */
const running = async (binaryPath: string): Promise<boolean> => {
  const name = basename(binaryPath);
  let real = binaryPath;
  try { real = realpathSync(binaryPath); } catch { /* the path and name still find it */ }
  const root = dirname(dirname(real));
  const inside = (file: string): boolean => {
    // A program file since removed, as an upgrade removes the old one, is still named by its path.
    let found = file;
    try { found = realpathSync(file); } catch { if (file.length === 0) return true; }
    return found === real || found.startsWith(root + sep);
  };
  try {
    const listed = await run("/bin/ps", ["-Ao", "pid=,stat=,args="], probeEnvironment());
    for (const row of listed.split("\n")) {
      const [pid = "", state = "", ...words] = row.trim().split(/\s+/);
      // E is a process the system is ending and Z one that has ended. Neither can be a session, even when the system cannot remove it.
      if (/[EZ]/.test(state) || versionProbe(words)) continue;
      const line = words.join(" ");
      const [first = "", second = ""] = words;
      if (line.includes(real) || line.includes(binaryPath)) return true;
      if (!isAbsolute(binaryPath) && (first === name || second === name)) return true;
      if (isAbsolute(binaryPath) && basename(first) === name && !isAbsolute(first) && inside(await executable(pid))) return true;
    }
    return false;
  } catch { return true; }
};

type Version = readonly number[];
const newer = (left: Version, right: Version): boolean => !atLeast(right, left);
/** The newest release from the proved floor up, and newer than the installed one. */
const newestInRange = (releases: readonly string[], installed: Version, range: string | undefined): string | undefined => {
  const floor = range === undefined ? undefined : versionOf(range);
  if (floor === undefined) return undefined;
  let best: Version | undefined;
  for (const release of releases) {
    const version = /^\d+\.\d+\.\d+$/.test(release) ? versionOf(release) : undefined;
    if (version === undefined || !atLeast(version, floor) || !newer(version, installed)) continue;
    if (best === undefined || newer(version, best)) best = version;
  }
  return best?.join(".");
};

const npmReleases = async (name: string, stop: AbortSignal): Promise<readonly string[]> => {
  // The short form of the package document lists every version and nothing a person wrote.
  const answer = await sendOutbound({ url: `https://registry.npmjs.org/${name.replace("/", "%2F")}`, method: "GET", headers: { accept: "application/vnd.npm.install-v1+json" }, timeoutMs: 60_000, overallTimeoutMs: 300_000, maximumBytes: 96 << 20, stop, quiet: true });
  if (answer.status !== 200) throw new Error(`The npm registry answered ${answer.status}.`);
  const document = JSON.parse(answer.body) as { "dist-tags"?: { latest?: string }; versions?: Record<string, unknown> };
  // Nothing past the release the vendor marks latest: a newer number can be a release it has not let out yet.
  const latest = /^\d+\.\d+\.\d+$/.test(document["dist-tags"]?.latest ?? "") ? versionOf(document["dist-tags"]!.latest!) : undefined;
  if (latest === undefined) return [];
  return Object.keys(document.versions ?? {}).filter((release) => /^\d+\.\d+\.\d+$/.test(release) && atLeast(latest, versionOf(release)!));
};

/** How this copy was installed, and that installer's own way to update it. */
interface VendorWay {
  readonly by: string;
  target(installed: Version, range: string | undefined, stop: AbortSignal): Promise<string | undefined>;
  update(version: string): Promise<unknown>;
}

const vendorWay = (agentId: string, binaryPath: string, acquisitionRoot: string): VendorWay | undefined => {
  let real: string;
  try { real = realpathSync(binaryPath); } catch { return undefined; }
  if (real.startsWith(acquisitionRoot + sep)) return undefined;
  // A test Connect with a disposable home changes only programs inside that home, never the person's own.
  if (process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH !== undefined && !real.startsWith(homedir() + sep)) return undefined;
  const brew = /^(.+)\/Cellar\/([^/]+)\/[^/]+\//.exec(real);
  if (brew !== null && existsSync(join(brew[1]!, "bin", "brew"))) {
    const brewPath = join(brew[1]!, "bin", "brew");
    // Without its own update and cleanup, Homebrew upgrades to the version it just read, and keeps the earlier one to go back to.
    const environment = { ...probeEnvironment(), HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1", HOMEBREW_NO_ENV_HINTS: "1" };
    let formula = brew[2]!;
    return {
      by: "Homebrew",
      target: async (installed, range) => {
        await run(brewPath, ["update", "--quiet"], environment);
        const info = JSON.parse(await run(brewPath, ["info", "--json=v2", formula], environment)) as { formulae?: { full_name?: string; installed?: unknown[]; versions?: { stable?: string } }[] };
        const found = info.formulae?.[0];
        // The formula this name finds must be the one installed here, or a tap's formula of the same name could be upgraded instead.
        if (found?.full_name === undefined || found.versions?.stable === undefined || (found.installed?.length ?? 0) === 0) return undefined;
        formula = found.full_name;
        return newestInRange([found.versions.stable], installed, range);
      },
      update: () => run(brewPath, ["upgrade", formula], environment),
    };
  }
  const npm = /^(.+)\/lib\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(real);
  if (npm !== null && NPM_PACKAGES[agentId]?.includes(npm[2]!) === true && existsSync(join(npm[1]!, "bin", "npm"))) {
    const prefix = npm[1]!;
    const environment = { ...probeEnvironment(), PATH: [join(prefix, "bin"), probeEnvironment().PATH].join(delimiter) };
    return {
      by: "npm",
      target: async (installed, range, stop) => newestInRange(await npmReleases(npm[2]!, stop), installed, range),
      update: (version) => run(join(prefix, "bin", "npm"), ["install", "--global", "--prefix", prefix, `${npm[2]!}@${version}`], environment),
    };
  }
  if (agentId === "opencode" && real === join(homedir(), ".opencode", "bin", "opencode")) {
    return {
      by: "OpenCode's own updater",
      // OpenCode 2 releases as @opencode/cli. A 1.x copy keeps to opencode-ai, the releases its own updater knows.
      target: async (installed, range, stop) => newestInRange(await npmReleases((installed[0] ?? 0) >= 2 ? "@opencode/cli" : "opencode-ai", stop), installed, range),
      update: (version) => run(real, ["upgrade", version], { ...probeEnvironment(), OPENCODE_DISABLE_AUTOUPDATE: "1" }),
    };
  }
  return undefined;
};

export interface HarnessUpdateParts {
  readonly database: DatabaseSync;
  readonly adapters: readonly AgentAdapter[];
  readonly agentAccess: AgentAccess;
  readonly acquisitionRoot: string;
  /** Settles when the daemon's own agent recovery has finished, so no update meets it. */
  readonly ready: Promise<unknown>;
}

/** Checks every hour. Each harness is looked at once a day, and again within the hour when it was running. */
export const startHarnessUpdates = (clock: BackgroundClock, { database, adapters, agentAccess, acquisitionRoot, ready }: HarnessUpdateParts): void => {
  // ponytail: Windows has no ps and no Homebrew, so its harnesses stay as their owner updates them.
  if (process.platform === "win32") return;
  const checked = new Map<string, number>();
  const ending = new AbortController();
  let pass: Promise<void> | undefined;
  const repairWords = async (agentId: string, name: string): Promise<string> => {
    const after = await agentAccess.snapshot({});
    return after.agents.some((agent) => agent.agentId === agentId && agent.needsRepair === true) ? ` Repair ${name} in Connect so it reaches Connect again.` : "";
  };
  const managed = async (adapter: AgentAdapter, from: string, to: string): Promise<void> => {
    const name = adapter.displayName;
    const plan = await agentAccess.prepare({ kind: "update", agentId: adapter.agentId }, undefined);
    const result = plan.status === "ready" ? await agentAccess.apply(plan.planId, createOwnerConfirmation({ planId: plan.planId, planDigest: plan.planDigest, decision: "approve", confirmationContext: "harness-updates", confirmedAt: new Date().toISOString() })) : undefined;
    if (result?.status === "updated") recordHarnessUpdate(database, adapter.agentId, from, to, true, `Connect updated ${name} from ${from} to ${to}. It checked the download against the pinned digest first, and kept ${from} to go back to.${await repairWords(adapter.agentId, name)}`);
    else recordHarnessUpdate(database, adapter.agentId, from, to, false, `Connect could not update ${name} to ${to}. ${name} ${from} is still installed. Connect tries again tomorrow.`);
  };
  const vendor = async (adapter: AgentAdapter, installation: AgentInstallationV1, way: VendorWay, to: string): Promise<void> => {
    const name = adapter.displayName;
    const from = installation.binaryVersion;
    const failed = await way.update(to).then(() => undefined, () => `${way.by} stopped with an error.`);
    const now = failed === undefined ? (await adapter.detect().catch(() => undefined))?.binaryVersion : undefined;
    if (failed === undefined && now === to) recordHarnessUpdate(database, adapter.agentId, from, to, true, `Connect updated ${name} from ${from} to ${to} with ${way.by}.${await repairWords(adapter.agentId, name)}`);
    else recordHarnessUpdate(database, adapter.agentId, from, to, false, `Connect could not update ${name} to ${to}. ${failed ?? `${way.by} finished, but ${name} reports ${now ?? "no version"}.`} Connect tries again tomorrow.`);
  };
  const once = async (): Promise<void> => {
    await ready;
    if (!harnessUpdatesOn(database)) return;
    const agents = (await agentAccess.snapshot({})).agents;
    for (const adapter of adapters) {
      if (ending.signal.aborted || !harnessUpdatesOn(database)) return;
      if (Date.now() - (checked.get(adapter.agentId) ?? 0) < DAY_MS) continue;
      const summary = agents.find((agent) => agent.agentId === adapter.agentId);
      const installation = await adapter.detect().catch(() => undefined);
      const target = summary?.updateAvailable === true && summary.update?.management === "connect_managed" ? summary.update.targetVersion : undefined;
      const way = target === undefined && installation !== undefined ? vendorWay(adapter.agentId, installation.binaryPath, acquisitionRoot) : undefined;
      const installed = installation === undefined ? undefined : versionOf(installation.binaryVersion);
      const to = target ?? (way === undefined || installed === undefined ? undefined : await way.target(installed, installation?.provedRange, ending.signal).catch(() => undefined));
      if (to === undefined) { checked.set(adapter.agentId, Date.now()); continue; }
      // A running harness is not checked off, so the next hour tries it again.
      if (await running(installation?.binaryPath ?? (adapter.agentId === "kimi-code" ? "kimi" : adapter.agentId))) continue;
      checked.set(adapter.agentId, Date.now());
      if (way === undefined) await managed(adapter, summary?.binaryVersion ?? installation?.binaryVersion ?? "an earlier version", to);
      else await vendor(adapter, installation!, way, to);
    }
  };
  clock.every({ name: "harness_updates_failed", everyMs: 60 * 60_000, now: true, run: () => (pass = once()), stop: () => { ending.abort(); return pass; } });
};
