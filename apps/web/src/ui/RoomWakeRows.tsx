import type { ReactNode } from "react";
import type { EnclavisRoomWakeAgentV1, EnclavisRoomWakeSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { agentFace } from "../data/agents";
import { Face } from "./Cluster";
import { ICONS } from "./icons";
import { FINDER, THIS_MAC } from "../data/platform";

export type RoomWakeLink = EnclavisRoomWakeSnapshotV1["links"][number];
export type RoomWakeProposal = EnclavisRoomWakeSnapshotV1["proposals"][number];
export const HIDDEN_PROJECT = "A Project you cannot open";

const OUTCOME: Record<NonNullable<EnclavisRoomWakeAgentV1["lastWake"]>["status"], string> = { claiming: "starting", running: "running", completed: "answered", failed: "failed", refused: "declined", cancelled: "stopped", effect_unknown: "outcome unknown. Check the room and project before retrying" };
const SPANS: readonly [Intl.RelativeTimeFormatUnit, number][] = [["day", 86_400], ["hour", 3_600], ["minute", 60]];
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** "5 minutes ago", "yesterday", or "just now". */
export const ago = (iso: string): string => {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, size] of SPANS) if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  return "just now";
};
/** When something ends, as "in 5 minutes" or "in under a minute": an end is never "just now". */
export const endsIn = (iso: string): string => { const when = ago(iso); return when === "just now" ? "in under a minute" : when; };
export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
export const lastPart = (path: string): string => path.replace(/\/+$/, "").split("/").pop() || path;
export const AgentFace = ({ name }: { name?: string }) => <Face item={{ icon: "agents", ...(name ? agentFace(name) : {}) }} />;

const agentState = (agent: EnclavisRoomWakeAgentV1): { word: string; tone: string } =>
  !agent.enabled ? { word: `Turned off on ${THIS_MAC}`, tone: " off" }
    : agent.running ? { word: "Answering now", tone: "" }
      : agent.online ? { word: "Online", tone: "" } : { word: "Offline", tone: " idle" };

const lastAsked = (agent: EnclavisRoomWakeAgentV1): string => agent.lastWake === undefined
  ? "Not asked from a room yet"
  : `Asked by ${agent.lastWake.requestedBy || "a teammate"}, ${ago(agent.lastWake.startedAt)}, ${OUTCOME[agent.lastWake.status]}`;
// Below full access the agent skips its own settings, so a sign in kept only there is not seen.
const signedOut = (agent: EnclavisRoomWakeAgentV1): string | undefined => agent.lastWake?.status !== "failed" || agent.lastWake.signedOut !== true ? undefined
  : `Could not sign in at this level. ${agent.agentKey === "codex" ? "Sign in to Codex itself" : "Set its key in the environment Enclavis Connect starts with"}, or give it full access.`;

/** Each agent this Mac can offer to rooms, with its switch and what it may do. */
export function AgentRows({ agents, busy, onToggle, levels }: {
  agents: readonly EnclavisRoomWakeAgentV1[];
  busy: string | null;
  onToggle?: (agent: EnclavisRoomWakeAgentV1) => void;
  levels: (agent: EnclavisRoomWakeAgentV1) => ReactNode;
}) {
  return (
    <ul className="rows acct-agents">
      {agents.map((agent) => {
        const state = agentState(agent);
        const signIn = signedOut(agent);
        return (
          <li key={agent.agentKey} data-harness={agent.agentKey}>
            <div className="acct-agent-top">
              <span className="row-face">
                <AgentFace name={agent.displayName} />
                <span className="row-say">
                  <h4>{agent.displayName}</h4><p>{lastAsked(agent)}</p>
                  {signIn ? <p className="acct-fell"><span className="acct-fell-mark" aria-hidden>{ICONS.warn}</span><span>{signIn}</span></p> : null}
                </span>
              </span>
              <span className={`state${state.tone}`}>{state.word}</span>
            </div>
            <div className="acct-switch">
              <span className="acct-switch-say"><span>Answer when mentioned in rooms</span></span>
              <button className="sw" aria-pressed={agent.enabled} aria-label={`${agent.displayName}: answer when mentioned in rooms`} disabled={!onToggle || busy === `${agent.agentKey}:enabled`} onClick={() => onToggle?.(agent)} />
            </div>
            {levels(agent)}
          </li>
        );
      })}
    </ul>
  );
}

/** The linked Project folders. A Project this account cannot open shows no name and no actions. */
export function FolderRows({ links, hidden, desktop, onReveal, onChange, onRemove }: {
  links: readonly RoomWakeLink[];
  hidden: (link: RoomWakeLink) => boolean;
  desktop: boolean;
  onReveal: (link: RoomWakeLink) => void;
  onChange?: (link: RoomWakeLink, opener: HTMLElement) => void;
  onRemove?: (link: RoomWakeLink, opener: HTMLElement) => void;
}) {
  return (
    <ul className="rows acct-folders">
      {links.map((link) => {
        const shut = hidden(link);
        return (
          <li key={link.projectId}>
            <span className="row-face">
              <Face item={{ icon: "packages" }} />
              <span className="row-say">
                <h4>{shut ? HIDDEN_PROJECT : link.name}</h4>
                {shut ? <p>Linked on {THIS_MAC} before. Its folder is not shown.</p> : <p title={link.folder}>{lastPart(link.folder)} on {THIS_MAC}</p>}
              </span>
            </span>
            {shut ? null : (
              <span className="row-end">
                {desktop ? <button type="button" className="pill" onClick={() => onReveal(link)}>Show in {FINDER}</button> : null}
                {onChange ? <button type="button" className="pill" onClick={(event) => onChange(link, event.currentTarget)}>Change</button> : null}
                {onRemove ? <button type="button" className="pill" onClick={(event) => onRemove(link, event.currentTarget)}>Remove</button> : null}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export const proposalTitle = (proposal: RoomWakeProposal, agent: string, project: string): string =>
  `${proposal.requestedBy || "A teammate"} asked ${agent} to change ${project}`;

// The title names the agent already, so the quote drops the mentions it opens with, as the room does.
const askedText = (request: string, agent: string | undefined): string =>
  (agent !== undefined && request.startsWith(`@${agent}`) ? request.slice(agent.length + 1) : request).replace(/^\s*(?:@\S+\s*)+/, "");

/** Changes teammates asked for, each waiting for the owner. */
export function ProposalCards({ proposals, agentName, hidden, busy, onReview, onAccept, onDiscard }: {
  proposals: readonly RoomWakeProposal[];
  agentName: (agentKey: string) => string | undefined;
  hidden: (proposal: RoomWakeProposal) => boolean;
  busy: string | null;
  onReview: (proposal: RoomWakeProposal, opener: HTMLElement) => void;
  onAccept?: (proposal: RoomWakeProposal) => void;
  onDiscard?: (proposal: RoomWakeProposal, opener: HTMLElement) => void;
}) {
  return (
    <ul className="rows acct-waiting">
      {proposals.map((proposal) => {
        const agent = agentName(proposal.agentKey);
        const working = busy === proposal.proposalId;
        const shut = hidden(proposal);
        const asked = askedText(proposal.request ?? "", agent);
        return (
          <li key={proposal.proposalId} data-wake={proposal.wakeId} tabIndex={proposal.wakeId === undefined ? undefined : -1}>
            <span className="row-face">
              <AgentFace name={agent} />
              <span className="row-say">
                <h4>{proposalTitle(proposal, agent ?? "your harness", shut ? "a Project you cannot open" : proposal.projectName)}</h4>
                {!shut && asked ? <p className="acct-asked" title={asked}>“{asked}”</p> : null}
                <p>{plural(proposal.files.length, "file")} changed, {ago(proposal.createdAt)}</p>
              </span>
            </span>
            {shut ? null : (
              <span className="row-end">
                <button type="button" className="pill" onClick={(event) => onReview(proposal, event.currentTarget)}>Review</button>
                {onAccept ? <button type="button" className="pill acct-go" disabled={working} onClick={() => onAccept(proposal)}>Accept</button> : null}
                {onDiscard ? <button type="button" className="pill" disabled={working} onClick={(event) => onDiscard(proposal, event.currentTarget)}>Discard</button> : null}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
