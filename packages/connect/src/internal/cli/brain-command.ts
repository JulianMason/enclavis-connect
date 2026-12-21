import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { MemoryBackfillChoicesV1, MemoryChangeV1, MemoryReadV1 } from "../../contracts/memory-types.js";
import { projectKeyOf, registeredMemoryFolder } from "../agents/memory-project.js";
import { requestControl } from "../control/control-client.js";
import { sessionProject } from "./sessions-command.js";

const usage = `Usage: enclavis-connect brain sessions on|off --project <path> [--confirm]
       enclavis-connect brain sessions off --key <saved-permission> [--confirm]
       enclavis-connect brain learn --project <path> --agents claude-code,codex,opencode --since YYYY-MM-DD [--confirm]
       enclavis-connect brain import --from claude-code|codex|opencode --session <id> --to claude-code|codex|opencode|pi --project <path> [--confirm]`;

const change = (input: MemoryChangeV1, confirm: boolean) => requestControl("memory.change", "commit", input, undefined, undefined, confirm);
const backfill = async () => {
  // The owner query returns MemoryReadV1. Never print the notes in that response.
  const read = await requestControl("memory.read", "query", {}) as MemoryReadV1;
  if (read.schema !== "MemoryReadV1") throw new Error("Connect did not return Brain's progress.");
  return { ...read.backfill, learning: read.learning };
};

const learn = async (folder: string, choices: MemoryBackfillChoicesV1, confirm: boolean): Promise<void> => {
  // Recovery can restore a previous preview to ready without completing this scan.
  const previous = (await backfill()).scannedAt;
  await change({ op: "backfill_scan" }, false);
  console.log("Scanning past work.");
  let scan = await backfill();
  while (scan.state === "scanning") { await wait(1000); scan = await backfill(); }
  if (scan.state !== "ready" || scan.scannedAt === null || scan.scannedAt === previous) throw new Error("The scan did not finish. Check Past work in Connect.");
  // Use the exact choice offered by the scan. A sibling clone may share the
  // repository key, so never fall back to that key for a registered folder.
  const { projects } = await requestControl("projects.read", "query", {}) as { projects: { folder: string }[] };
  const root = projects.map(p => p.folder).filter(path => folder === path || folder.startsWith(`${path}/`)).sort((a, b) => b.length - a.length)[0];
  if (root) {
    const key = scan.groups.find(group => group.project && registeredMemoryFolder(group.project) === root)?.project;
    if (!key) throw new Error("No past work was found in this registered project.");
    choices = { ...choices, projects: [key] };
  }
  await change({ op: "backfill_start", ...choices }, confirm);
  let startedAt: string | undefined;
  let last = "";
  for (;;) {
    const run = await backfill();
    if (run.startedAt === null || (startedAt !== undefined && run.startedAt !== startedAt) || JSON.stringify(run.choices) !== JSON.stringify(choices)) throw new Error("The import changed. Check Past work in Connect.");
    startedAt = run.startedAt;
    const p = run.progress;
    if (p !== null) {
      const line = `${p.sessionsDone}/${p.sessions} sessions, ${p.filesDone}/${p.files} files, ${p.tokensDone}/${p.tokens} tokens, $${(p.spentCents / 100).toFixed(2)} spent.`;
      if (line !== last) console.log(line);
      last = line;
    }
    if (run.state === "done") { console.log("Import complete."); return; }
    if (run.learning.problem && run.learning.pausedUntil) throw new Error(`Import waiting until ${run.learning.pausedUntil}. ${run.learning.problem}`);
    if (run.state !== "running") throw new Error(run.state === "paused" ? "Import paused. Resume it in Connect." : "Import stopped.");
    await wait(1000);
  }
};

export const runBrainCommand = async (args: readonly string[]): Promise<number> => {
  const [verb, mode] = args;
  const sessions = verb === "sessions";
  if (sessions ? mode !== "on" && mode !== "off" : verb !== "learn" && verb !== "import") { console.error(usage); return 2; }
  try {
    const { values } = parseArgs({ args: args.slice(sessions ? 2 : 1), options: {
      project: { type: "string" }, key: { type: "string" }, agents: { type: "string" }, since: { type: "string" }, confirm: { type: "boolean" },
      from: { type: "string" }, session: { type: "string" }, to: { type: "string" },
    } });
    const importing = verb === "import";
    if (values.key !== undefined) {
      if (!sessions || mode !== "off" || !values.key.trim() || Object.keys(values).some(k => k !== "key" && k !== "confirm")) { console.error(usage); return 2; }
      await change({ op: "sessions", project: values.key, enabled: false }, values.confirm === true);
      console.log("Session reading is off for the saved permission.");
      return 0;
    }
    if (!values.project?.trim() || (verb !== "learn" && (values.agents !== undefined || values.since !== undefined)) || (!importing && (values.from ?? values.session ?? values.to) !== undefined)) { console.error(usage); return 2; }
    const folder = resolve(values.project);
    const repository = statSync(folder, { throwIfNoEntry: false })?.isDirectory() ? projectKeyOf(folder) : null;
    if (repository === null) { console.error("Choose a project folder other than your home folder or the root."); return 2; }
    const root = realpathSync(folder);
    const project = verb === "learn" ? repository : await sessionProject(root, true);
    if (importing) {
      const { from, session, to } = values;
      if ((from !== "claude-code" && from !== "codex" && from !== "opencode") || (to !== "claude-code" && to !== "codex" && to !== "opencode" && to !== "pi") || !session) { console.error(usage); return 2; }
      const done = await change({ op: "import", from, session, to, project }, values.confirm === true) as { imported?: { harness: string; session: string; path: string; resume: string } };
      if (!done.imported) throw new Error("Connect did not import the session.");
      console.log(`Imported into ${done.imported.harness} as ${done.imported.session}.\nFile: ${done.imported.path}\nResume: ${done.imported.resume}`);
    } else if (sessions) {
      await change({ op: "sessions", project, enabled: mode === "on" }, values.confirm === true);
      console.log(`Session reading is ${mode} for ${root}.`);
    } else {
      const agents = [...new Set(values.agents?.split(","))];
      const since = values.since ?? "";
      const date = new Date(since);
      if (!agents.length || agents.some((agent) => !["claude-code", "codex", "opencode"].includes(agent)) || !/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== since) { console.error(usage); return 2; }
      await learn(root, { projects: [project], agents, from: date.toISOString(), to: null }, values.confirm === true);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Brain did not answer.";
    const refused = /"message":"([^"]*)"/.exec(message)?.[1];
    console.error(message.includes("connect_window_required") ? "Use the Connect window, or pass --confirm to a headless Connect." : message.includes("import_refused") && refused ? refused : message);
    return 1;
  }
};
