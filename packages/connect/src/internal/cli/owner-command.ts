import { isAbsolute } from "node:path";
import { createConnectClient } from "../../client.js";
import { invokePackagedLifecycle } from "../host/sidecar-client.js";
import { parseBrowserOpenReceiptOutput } from "../../contracts/validation.js";
import { harnessCredential, requestControl, requestGrant, requestBrowserTicket } from "../control/control-client.js";
import { AGENT_METADATA } from "../agents/agent-adapter.js";
import { runAgentCommand } from "./run-command.js";
import type { EnclavisRoomWakeSnapshotV1 } from "../../contracts/types.js";
import { runLogCommand } from "./log-command.js";
import { runModelLogCommand } from "./model-log-command.js";
import { runDoctorCommand } from "./doctor-command.js";
import { runCredentialsCommand } from "./credentials-command.js";
import { runDocsCommand } from "./docs-command.js";
import { runMcpCommand } from "./mcp-command.js";
import { runResetCommand } from "./reset-command.js";
import { withLifecycleLock } from "../lifecycle/owner-lock.js";
import { runSkillsCommand } from "./skills-command.js";
import { runToolsCommand } from "./tools-command.js";
import { runReachCommand } from "./reach-command.js";
import { runProjectsCommand } from "./projects-command.js";
import { runBrainCommand } from "./brain-command.js";
import { runSessionsCommand } from "./sessions-command.js";
import { runGovernanceCommand } from "./governance-command.js";
import { runReportCommand } from "./report-command.js";
import { runLanCommand } from "./lan-command.js";
import { runSetupCommand } from "./setup-command.js";
import { runDelegateCommand } from "./delegate-command.js";
import { runControlCommand, runSignInCommand, runSystemdService, runWaitingCommand, said } from "./headless-command.js";
import { runWindowsService } from "./windows-service.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { connectVersion } from "../host/runtime-identity.js";

/** The owner command: the npm bin and the app's enclavis-connect both run this, with the words after the command name. */
export const runOwnerCommand = async (args: readonly string[]): Promise<void> => {
  const command = args[0] ?? "open";
  if (command === "--version") { process.stdout.write(`${connectVersion()}\n`); return; }

  /**
   * Codex gives an existing ChatGPT login precedence over a custom provider.
   * Connect's daemon-owned launch profile selects Connect without altering the
   * owner's normal agent login.
   */
  if (!["open", "link", "status", "token", "run", "credential-helper", "install", "start", "restart", "stop", "upgrade", "versions", "uninstall", "service", "import", "setup", "delegate", "room-wake", "log", "model-log", "skills", "tools", "doctor", "credentials", "docs", "mcp", "reset", "relay", "remote", "devices", "sets", "team", "rotate-key", "projects", "brain", "sessions", "rules", "feedback", "logins", "report", "control", "waiting", "sign-in", "lan"].includes(command)) {
    console.error("Usage: enclavis-connect [open|link|status|docs|mcp <harness> [--socket <path>]|doctor|log|model-log <connection> [--on <minutes>|--off]|credentials prune [--apply]|reset [--apply]|skills [...]|tools [...]|projects [...]|brain learn|brain sessions on|off|brain import [...]|sessions link|read|unlink [...]|rules [...]|feedback [list|remove <note>|remove all]|logins [status|create|unlock|lock|import <file>|always <title>|ask <title>|allow-all on|off] [--confirm]|report [<what happened>|list|show|send|drop|mode|settings ...]|relay|remote pair|remote run|remote token|remote team <action> [input]|devices|sets|team <action> [input]|rotate-key [...]|token <harness> [--socket <path>] [--json]|run <harness> [arguments]|import [--all|<item>...]|setup [--dry-run] [--json] [--use-env-keys] [--confirm]|delegate <label> --to-file <path> [--hours <n>] [--models <a,b>] [--confirm]|delegate list [--json]|delegate revoke <label>|room-wake [...]|install|start|restart|stop|upgrade [version]|upgrade --rollback|versions|service get port|proxy|service set port <number>|service set proxy <address|none> [--connection <id>]|uninstall --preserve|--remove|control <action> <operation> [input] [--confirm]|waiting [reply <id> <once|always|deny>] [--confirm]|lan [status|on|pair|off|remove <device>] [--confirm]|sign-in finish <address>|service unit|install|start|stop|restart|status|uninstall]");
    process.exitCode = 2;
  } else if (command === "setup") {
    process.exitCode = await runSetupCommand(args.slice(1));
  } else if (command === "delegate") {
    process.exitCode = await runDelegateCommand(args.slice(1));
  } else if (command === "control") {
    process.exitCode = await runControlCommand(args.slice(1));
  } else if (command === "waiting") {
    process.exitCode = await runWaitingCommand(args.slice(1));
  } else if (command === "lan") {
    process.exitCode = await runLanCommand(args.slice(1));
  } else if (command === "sign-in") {
    process.exitCode = await runSignInCommand(args.slice(1));
  } else if (command === "service" && ["unit", "install", "start", "stop", "restart", "status", "uninstall"].includes(args[1] ?? "")) {
    process.exitCode = process.platform === "win32" ? await runWindowsService(args[1]!, args.slice(2)) : await runSystemdService(args[1]!);
  } else if (command === "open" && connectEnvironment.noMacDesktop() || process.platform !== "darwin" && ["open", "install", "start", "restart", "stop", "upgrade", "versions", "uninstall"].includes(command)) {
    console.error("Connect has no window here. Run it with enclavis-connect service install, start, stop or uninstall, and do actions with enclavis-connect control.");
    process.exitCode = 1;
  } else if (command === "relay" || command === "remote" || command === "devices" || command === "sets" || command === "team" || command === "rotate-key") {
    process.exitCode = await runReachCommand(command, args.slice(1));
  } else if (command === "log") {
    try { process.exitCode = await runLogCommand(args.slice(1)); } catch (error) { console.error(error instanceof Error ? error.message : "connectd log failed"); process.exitCode = 1; }
  } else if (command === "model-log") {
    try { process.exitCode = await runModelLogCommand(args.slice(1)); } catch (error) { console.error(error instanceof Error ? error.message : "model log failed"); process.exitCode = 1; }
  } else if (command === "reset") {
    try {
      const reset = () => runResetCommand(args.slice(1));
      process.exitCode = args.includes("--apply") ? await withLifecycleLock(async () => reset()) : reset();
    } catch (error) { console.error(error instanceof Error ? error.message : "reset failed"); process.exitCode = 1; }
  } else if (command === "brain") {
    process.exitCode = await runBrainCommand(args.slice(1));
  } else if (command === "sessions") {
    process.exitCode = await runSessionsCommand(args.slice(1));
  } else if (command === "projects") {
    process.exitCode = await runProjectsCommand(args.slice(1));
  } else if (command === "report") {
    process.exitCode = await runReportCommand(args.slice(1));
  } else if (command === "rules" || command === "feedback" || command === "logins") {
    process.exitCode = await runGovernanceCommand(command, args.slice(1));
  } else if (command === "skills") {
    process.exitCode = await runSkillsCommand(args.slice(1));
  } else if (command === "tools") {
    process.exitCode = await runToolsCommand(args.slice(1));
  } else if (command === "mcp") {
    process.exitCode = await runMcpCommand(args.slice(1));
  } else if (command === "docs") {
    process.exitCode = await runDocsCommand(args.slice(1));
  } else if (command === "credentials") {
    try { process.exitCode = await runCredentialsCommand(args.slice(1)); } catch (error) { console.error(error instanceof Error ? error.message : "credentials prune failed"); process.exitCode = 1; }
  } else if (command === "doctor") {
    process.exitCode = await runDoctorCommand(args.slice(1));
  } else if (command === "credential-helper") {
    const agentId = args[1] === "--agent" ? args[2] : undefined;
    const generation = Number(args[3] === "--generation" ? args[4] : NaN);
    const socketPath = args[5] === "--socket" ? args[6] : undefined;
    const format = args.includes("--format") ? args[args.indexOf("--format") + 1] : "raw";
    if (!agentId || !Number.isSafeInteger(generation) || !["raw", "http-headers"].includes(format)) { console.error("credential-helper requires agent, generation, and valid format"); process.exitCode = 2; }
    // Started by `enclavis-connect run` inside a project, the harness hands over the seat Connect issued for that run; a seat that ended is refused, so this fails closed.
    else { try { const value = await harnessCredential(agentId, generation, socketPath); process.stdout.write(format === "http-headers" ? JSON.stringify({ Authorization: `Bearer ${value}` }) : value); } catch { process.exitCode = 1; } }
  } else if (command === "run") {
    await runAgentCommand(args.slice(1));
  } else if (command === "open") {
    try {
      const receipt = parseBrowserOpenReceiptOutput(await invokePackagedLifecycle(["open"]));
      process.stdout.write(`${JSON.stringify(receipt)}\n`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Connect browser open failed");
      process.exitCode = 1;
    }
  } else if (command === "link") {
    // The link alone goes to stdout. It opens the window once, within five minutes; run link again for a new one.
    try {
      const { origin, ticket } = await requestBrowserTicket();
      process.stdout.write(`${origin}/#ticket=${ticket}\n`);
      console.error("This link opens Connect once, within 5 minutes. Run link again for a new one. Where Connect runs with no window, the tab it opens can add and attach for 15 minutes.");
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Connect link failed");
      process.exitCode = 1;
    }
  } else if (command === "token") {
    // One line, the token alone. An agent that asks for a key by running a
    // command reads exactly this, so nothing else may share the stream.
    //
    // The agent is named, because a pass belongs to one agent: detaching that
    // agent ends it. A caller that names nothing is told which names work rather
    // than handed a pass no detach could take back.
    //
    // --socket names the Connect to ask, for a harness process that does not
    // carry Connect's settings. --json is for a harness that keeps a key for
    // as long as it is told. A pass can end early, at a detach or when a check
    // is over, and such a harness does not ask again when it is refused. So it
    // is told one minute at most, and comes back for a live pass soon.
    const agentId = args[1];
    const socketAt = args.indexOf("--socket");
    const socket = socketAt < 0 ? undefined : args[socketAt + 1];
    if (agentId === undefined || AGENT_METADATA.every(([id]) => id !== agentId) || (socketAt >= 0 && (socket === undefined || !isAbsolute(socket)))) {
      console.error(`Usage: enclavis-connect token <harness> [--socket <path>] [--json]\nHarnesses Connect can issue a pass for: ${AGENT_METADATA.map(([id]) => id).join(", ")}`);
      process.exitCode = 2;
    } else {
      try {
        const grant = await requestGrant(agentId, socket);
        const seconds = Math.min(60, Math.max(1, Math.floor((Date.parse(grant.expires_at) - Date.now()) / 1000)));
        process.stdout.write(args.includes("--json") ? `${JSON.stringify({ access_token: grant.token, expires_in: seconds })}\n` : `${grant.token}\n`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : "connectd grant failed");
        process.exitCode = 1;
      }
    }
  } else if (command === "import") {
    // No arguments shows what the owner's agents use. --all or named items imports them.
    try {
      const chosen = args.slice(1).filter((word) => word !== "--confirm");
      const preview = await requestControl("agents.import_preview", "query", {}) as { items: Array<{ itemId: string; status: string }> };
      const itemIds = chosen.includes("--all") ? preview.items.filter((item) => item.status === "new").map((item) => item.itemId) : chosen;
      const result = itemIds.length === 0 ? preview : await requestControl("agents.import", "commit", { itemIds }, undefined, undefined, args.includes("--confirm"));
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
      console.error(said(error));
      process.exitCode = 1;
    }
  } else if (command === "room-wake") {
    // The Account screen's room wake controls: agent switches, Project folder links and waiting proposals.
    const [verb = "status", first, second, third, fourth] = args.slice(1).filter((word) => word !== "--yes" && word !== "--confirm");
    const confirmed = args.includes("--yes");
    // --yes answers the risk question; only --confirm on a headless Connect stands in for its window.
    const confirm = args.includes("--confirm");
    const resolve = (path: string): string => path.startsWith("/") ? path : `${process.cwd()}/${path}`;
    const change = verb === "on" || verb === "off" ? first && { agentKey: first, enabled: verb === "on" }
      : verb === "proposals" && first && (second === "on" || second === "off") ? { agentKey: first, allowProposals: second === "on" }
      : verb === "link" && first && second ? { projectId: first, folder: resolve(second) }
      : verb === "unlink" && first ? { projectId: first, folder: null }
      : verb === "review-publish" && first && !second ? { publish: first }
      : verb === "publish" && first && second && !third && confirm ? { publish: first, review: second }
      : (verb === "accept" || verb === "discard") && first ? { proposalId: first, decision: verb }
      : verb === "levels" && first && second && third === "remove" ? { agentKey: first, audience: second, remove: true }
      : verb === "levels" && first && second && third && fourth ? { agentKey: first, audience: second, work: third, finish: fourth, ...(confirmed ? { confirmed: true } : {}) }
      : verb === "undo" && first ? { landingId: first, undo: true } : undefined;
    // People know a Project by the name the web shows, so link and unlink take that name (any case) or the id.
    const pickProject = (text: string, wake: EnclavisRoomWakeSnapshotV1, unlinking: boolean): { readonly projectId: string } | string => {
      const known = [...wake.projects, ...(unlinking ? wake.links.filter((link) => !wake.projects.some((project) => project.projectId === link.projectId)) : [])];
      const byId = known.find((project) => project.projectId === text);
      const named = known.filter((project) => project.name.toLowerCase() === text.toLowerCase());
      if (byId !== undefined || named.length === 1) return byId ?? named[0]!;
      if (named.length > 1) return `More than one Project is named ${text}: ${named.map((project) => project.projectId).join(", ")}. Use the id instead.`;
      return `No Project named ${text}. Projects you can open: ${wake.projects.map((project) => project.name).join(", ") || "none"}.`;
    };
    const projectChange = (verb === "link" || verb === "unlink") && change ? change as { readonly projectId: string; readonly folder: string | null } : undefined;
    if (change === undefined && verb !== "status" && verb !== "proposals" && !(verb === "levels" && first && !second)) {
      console.error("Usage: enclavis-connect room-wake [status|proposals|on <harness>|off <harness>|proposals <harness> on|off|link <project name or id> <folder>|unlink <project name or id>|accept <proposalId>|discard <proposalId>|review-publish <branch> --confirm|publish <branch> <review> --confirm|levels <harness>|levels <harness> teammates|own|account:<id> read|edit|run|full ask|branch|merge [--yes]|levels <harness> account:<id> remove|undo <landingId>]");
      process.exitCode = 2;
    } else {
      try {
        type Account = { readonly state?: string; readonly roomWake?: EnclavisRoomWakeSnapshotV1 };
        // The Project list is refreshed first, so a Project made on the web a moment ago resolves by name.
        const refreshed = verb === "status" || projectChange !== undefined ? await requestControl("enclavis.room_wake", "commit", { projects: "refresh" }).catch(() => undefined) as Account | undefined : undefined;
        const picked = projectChange !== undefined && refreshed?.state === "ready" && refreshed.roomWake !== undefined ? pickProject(projectChange.projectId, refreshed.roomWake, projectChange.folder === null) : undefined;
        if (typeof picked === "string") throw new Error(picked);
        const sent = picked === undefined ? change : { ...projectChange!, projectId: picked.projectId };
        const account = (sent ? await requestControl("enclavis.room_wake", "commit", sent, undefined, undefined, confirm) : refreshed ?? await requestControl("enclavis.account", "query", {})) as Account;
        const wake = account.roomWake;
        if (!wake && (verb === "review-publish" || verb === "publish")) throw new Error("Room status unavailable. Review again.");
        if (wake === undefined) process.stdout.write("Room wake starts once Connect is signed in to Enclavis.\n");
        else if (verb === "review-publish") {
          const view = wake.publication;
          if (!view || view.branch !== first) throw new Error("Review unavailable. Try again.");
          const mode = !view.review ? "Review only" : view.present ? "Verify only" : "Create only";
          process.stdout.write(`${view.history}\nOrigin: ${view.destination}\n${mode}: ${view.ref}\nBase: ${view.base}\nTip: ${view.resultCommit}\n`);
          process.stdout.write(view.review ? `Review: ${view.review}\nTo confirm within five minutes: enclavis-connect room-wake publish ${first} ${view.review} --confirm\n` : "GitHub is review only. No network access.\n");
        } else if (verb === "publish") {
          const verified = wake.publication;
          const receipt = verified?.verifiedAt && verified.review === second && wake.deliveries?.find(item => item.projectId === verified.projectId && item.branch === first && item.resultCommit === verified.resultCommit && item.destination === verified.destination && item.verifiedAt === verified.verifiedAt);
          if (!receipt) throw new Error("Publication not verified. Review again.");
          process.stdout.write(`Verified ${receipt.destination} refs/heads/${receipt.branch} ${receipt.resultCommit} at ${receipt.verifiedAt}\n`);
        } else if (verb === "levels") {
          const agent = wake.agents.find((item) => item.agentKey === first);
          const line = (who: string, levels: { readonly work: string; readonly finish: string }) => `${who}: while it works ${levels.work}, when it finishes ${levels.finish}`;
          process.stdout.write(agent === undefined ? "That harness is not on this Mac.\n" : `${[line("Teammates", agent.teammates), line("My own requests", agent.own), ...agent.rules.map((rule) => line(`${rule.name} (account:${rule.accountId})`, rule))].join("\n")}\nLevels this harness can use for teammates: ${agent.works.join(", ")}\nLevels this harness can use for my own requests: ${agent.ownWorks.join(", ")}\n`);
        } else if (verb === "proposals") process.stdout.write(wake.proposals.length === 0 ? "No proposals are waiting.\n" : wake.proposals.map((proposal) => `Proposal ${proposal.proposalId} in ${proposal.projectName} from ${proposal.requestedBy || "a teammate"} on branch ${proposal.branch}\nChanged files: ${proposal.files.join(", ")}\n\n${proposal.diff}\n`).join("\n"));
        else {
          const linked = (projectId: string): string => wake.links.find((link) => link.projectId === projectId)?.folder ?? "not linked";
          if (projectChange !== undefined) {
            const id = (sent as { readonly projectId: string }).projectId; const link = wake.links.find((item) => item.projectId === id);
            const name = link?.name ?? wake.projects.find((project) => project.projectId === id)?.name ?? id;
            process.stdout.write(link === undefined ? `${name} is not linked to a folder on this Mac.\n` : `Linked ${name} to ${link.folder}\n`);
          }
          if (verb === "status") process.stdout.write(wake.projects.length === 0 ? "Projects you can open: none\n" : `Projects you can open:\n${wake.projects.map((project) => `  ${project.name} (id ${project.projectId}): ${linked(project.projectId)}`).join("\n")}\n`);
          const waits = wake.decides ?? [];
          if (verb === "status" && waits.length > 0) process.stdout.write(`${waits.length} ${waits.length === 1 ? "decision waits" : "decisions wait"} for your approval in Connect:\n${waits.map((item) => `  ${item.decision[0]!.toUpperCase()}${item.decision.slice(1)} the change to ${item.projectName ?? "a Project"}`).join("\n")}\n`);
          process.stdout.write(`${JSON.stringify({ ...wake, proposals: wake.proposals.map(({ diff: _diff, ...proposal }) => proposal) }, null, 2)}\n`);
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : "connectd room wake failed";
        const refused = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
        console.error(refused ? JSON.parse(`"${refused[1]}"`) as string : said(error));
        process.exitCode = 1;
      }
    }
  } else if (command === "install" || command === "start") {
    try {
      await invokePackagedLifecycle([command]);
      process.stdout.write("connectd launch agent installed and started\n");
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd start failed");
      process.exitCode = 1;
    }
  } else if (command === "restart") {
    try {
      await invokePackagedLifecycle(["restart"]);
      process.stdout.write("connectd restarted\n");
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd restart failed");
      process.exitCode = 1;
    }
  } else if (command === "upgrade" || command === "versions") {
    try {
      // SAFETY: the sidecar's lifecycle upgrade and versions commands each print one JSON object with these fields.
      const answer = JSON.parse(await invokePackagedLifecycle([command, ...args.slice(1)])) as { from?: string | null; to?: string; current?: string | null; kept?: readonly { version: string }[] };
      process.stdout.write(command === "upgrade"
        ? `Connect version ${answer.to} is selected.\n`
        : `${(answer.kept ?? []).map(({ version }) => `${version}${version === answer.current ? " (selected)" : ""}`).join("\n") || "No versions are kept on this Mac."}\n`);
    } catch (error) {
      // A sidecar that exits on its own has already written its reason to this terminal.
      if (!(error instanceof Error && "status" in error && error.status !== null)) console.error(error instanceof Error ? error.message : `connectd ${command} failed`);
      process.exitCode = 1;
    }
  } else if (command === "service") {
    // The port harnesses reach Connect at, which takes effect at the next restart, and the proxy outbound calls use.
    const confirm = args.includes("--confirm");
    const words = args.filter((word) => word !== "--confirm");
    const [verb, key, value] = words.slice(1);
    const port = Number(value);
    const connectionId = words[4] === "--connection" ? words[5] : undefined;
    const proxyUsage = key === "proxy" && (verb === "get" ? words.length === 3 : verb === "set" && value !== undefined && (words.length === 4 || (words.length === 6 && connectionId !== undefined)));
    if (!proxyUsage && (key !== "port" || !(verb === "get" || (verb === "set" && Number.isInteger(port) && port >= 1024 && port <= 65_535)))) {
      console.error("Usage: enclavis-connect service get port | service set port <number from 1024 to 65535> | service get proxy | service set proxy <http, https, socks5 or socks5h address | none> | service set proxy <address | direct | none> --connection <connection id>");
      process.exitCode = 2;
    } else {
      try {
        if (key === "proxy" && connectionId !== undefined) {
          const plan = await requestControl("connections.edit", "prepare", { kind: "edit_connection", connectionId, proxy: value === "none" ? null : value }) as { status: string; planId: string; planDigest?: string; reason?: string; changeSummary?: { redactedChanges: readonly string[] } };
          if (plan.status !== "ready" || plan.planDigest === undefined) throw new Error(`Connect did not plan the change: ${plan.reason ?? plan.status}`);
          process.stdout.write(`${plan.changeSummary?.redactedChanges.join("\n") ?? ""}\n`);
          const result = await requestControl("connections.edit", "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" }, undefined, undefined, confirm) as { status: string; reason?: string; detail?: string };
          if (result.status !== "applied") throw new Error(`Connect did not save it: ${result.detail ?? result.reason ?? result.status}`);
          process.stdout.write("Saved.\n");
        } else if (key === "proxy") {
          const network = await requestControl("product.network", verb === "get" ? "query" : "commit", verb === "get" ? {} : { setting: value === "none" ? null : { proxy: value } }, undefined, undefined, confirm);
          process.stdout.write(`${JSON.stringify(network, null, 2)}\n`);
        } else {
          const network = await requestControl("product.network", verb === "get" ? "query" : "commit", verb === "get" ? {} : { port }, undefined, undefined, confirm) as { readonly harnessPort?: number };
          process.stdout.write(verb === "get" ? `${network.harnessPort ?? "Connect picks a free port at its next start."}\n` : `Harnesses reach Connect at port ${network.harnessPort} after you restart Connect. Then repair each attached harness.\n`);
        }
      } catch (error) {
        console.error(said(error));
        process.exitCode = 1;
      }
    }
  } else if (command === "stop") {
    try {
      await invokePackagedLifecycle(["stop"]);
      process.stdout.write("connectd stopped\n");
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd stop failed");
      process.exitCode = 1;
    }
  } else if (command === "uninstall") {
    const uninstallFlags = args.slice(1);
    const removeState = uninstallFlags.length === 1 && uninstallFlags[0] === "--remove";
    const preserveState = uninstallFlags.length === 1 && uninstallFlags[0] === "--preserve";
    if (!removeState && !preserveState) {
      console.error("Usage: enclavis-connect uninstall --preserve | --remove");
      process.exitCode = 2;
    } else {
      try {
        await invokePackagedLifecycle(["uninstall", removeState ? "--remove" : "--preserve"]);
        process.stdout.write(`connectd uninstalled; state ${removeState ? "removed" : "preserved"}\n`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : "connectd uninstall failed");
        process.exitCode = 1;
      }
    }
  } else {
    try {
      const status = await createConnectClient().status();
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : "connectd status failed");
      process.exitCode = 1;
    }
  }
};
