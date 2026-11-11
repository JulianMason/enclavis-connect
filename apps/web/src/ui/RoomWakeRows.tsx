import { useState } from "react";
import type { EnclavisRoomWakeAgentV1, EnclavisRoomWakeSnapshotV1 } from "../../../../packages/connect/src/contracts/types";

export type RoomWakeChange = Readonly<Record<string, string | boolean | null>>;

const WAKE_ENDED: Record<NonNullable<EnclavisRoomWakeAgentV1["lastWake"]>["status"], string> = { claiming: "starting", running: "running now", completed: "answered", failed: "did not finish", refused: "turned down", cancelled: "stopped from the room" };
const roomWakeLine = (agent: EnclavisRoomWakeAgentV1): string => {
  const now = !agent.enabled ? "Off. Rooms are told room wake is turned off" : agent.running ? "Answering a room now" : agent.online ? "On. Online in Enclavis rooms" : "On. Offline until Connect reaches Enclavis";
  const last = agent.lastWake === undefined ? "Not asked from a room yet" : `Last asked${agent.lastWake.requestedBy ? ` by ${agent.lastWake.requestedBy}` : ""} ${new Date(agent.lastWake.startedAt).toLocaleString()}, ${WAKE_ENDED[agent.lastWake.status]}`;
  return `${now} · ${last} · Without a Project it works in ${agent.folder}`;
};
const files = (count: number): string => count === 1 ? "1 changed file" : `${count} changed files`;

/** Room wake on this Mac: each agent's switch, the Project folders rooms may work in, and the changes teammates proposed. */
export function RoomWakeRows({ roomWake, onChange }: { roomWake: EnclavisRoomWakeSnapshotV1; onChange?: (change: RoomWakeChange) => void }) {
  const [projectId, setProjectId] = useState("");
  const [folder, setFolder] = useState("");
  const links = roomWake.links ?? [];
  const projects = roomWake.projects ?? [];
  const proposals = roomWake.proposals ?? [];
  const chosen = projectId || projects.find((project) => !links.some((link) => link.projectId === project.projectId))?.projectId || "";
  const act = (label: string, change: RoomWakeChange, disabled = false) => onChange
    ? <button className="field-act" disabled={disabled} onClick={() => onChange(change)}>{label}</button>
    : <span></span>;
  return (
    <>
      {roomWake.agents.map((agent) => (
        <div key={`wake-${agent.agentKey}`}>
          <dt>Wake {agent.displayName} from Enclavis rooms</dt>
          <dd>{roomWakeLine(agent)}</dd>
          {act(agent.enabled ? "Turn off" : "Turn on", { agentKey: agent.agentKey, enabled: !agent.enabled })}
        </div>
      ))}
      {roomWake.agents.map((agent) => (
        <div key={`allow-${agent.agentKey}`}>
          <dt>Teammate proposals to {agent.displayName}</dt>
          <dd>{agent.allowProposals
            ? `On. When a teammate asks ${agent.displayName} in a room, its changes wait here until you accept or discard them`
            : `Off. A teammate who asks ${agent.displayName} gets an answer and nothing is kept`}</dd>
          {act(agent.allowProposals ? "Turn off" : "Turn on", { agentKey: agent.agentKey, allowProposals: !agent.allowProposals })}
        </div>
      ))}
      {links.map((link) => (
        <div key={`link-${link.projectId}`}>
          <dt>Project folder</dt>
          <dd>Rooms work on {link.name} in a separate copy of {link.folder}. The folder itself is never edited. Your own requests leave a new branch in it. The copy is not a sandbox: the agent runs as you</dd>
          {onChange
            ? <span className="acct-acts">
                <button className="field-act" onClick={() => { setProjectId(link.projectId); setFolder(link.folder); }}>Change</button>
                <button className="field-act" onClick={() => onChange({ projectId: link.projectId, folder: null })}>Remove</button>
              </span>
            : <span></span>}
        </div>
      ))}
      {onChange && projects.length > 0 ? (
        <div>
          <dt>Link a Project to a folder</dt>
          <dd className="acct-link">
            <select aria-label="Project" value={chosen} onChange={(event) => setProjectId(event.target.value)}>
              {projects.map((project) => <option key={project.projectId} value={project.projectId}>{project.name}</option>)}
            </select>
            <input aria-label="Folder" value={folder} placeholder="Full path of a folder in a git repository" spellCheck={false} autoComplete="off" onChange={(event) => setFolder(event.target.value)} />
          </dd>
          <button className="field-act" disabled={!chosen || !folder.trim()} onClick={() => { onChange({ projectId: chosen, folder: folder.trim() }); setFolder(""); setProjectId(""); }}>{links.some((link) => link.projectId === chosen) ? "Change" : "Link"}</button>
        </div>
      ) : null}
      {proposals.map((proposal) => {
        const agent = roomWake.agents.find((candidate) => candidate.agentKey === proposal.agentKey)?.displayName ?? proposal.agentKey;
        return (
          <div key={proposal.proposalId}>
            <dt>Waiting proposal in {proposal.projectName}</dt>
            <dd>
              {proposal.requestedBy || "A teammate"} asked {agent} for {files(proposal.files.length)}: {proposal.files.join(", ")}. Accept adds branch {proposal.branch} to your folder. Nothing is merged or pushed
              <details className="acct-diff"><summary>Show the changes</summary><pre>{proposal.diff}</pre></details>
            </dd>
            {onChange
              ? <span className="acct-acts">
                  <button className="field-act" onClick={() => onChange({ proposalId: proposal.proposalId, decision: "accept" })}>Accept</button>
                  <button className="field-act" onClick={() => onChange({ proposalId: proposal.proposalId, decision: "discard" })}>Discard</button>
                </span>
              : <span></span>}
          </div>
        );
      })}
    </>
  );
}
