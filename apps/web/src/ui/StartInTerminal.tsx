import { useMemo, useState } from "react";

import type { AgentTerminalStartV1 } from "../../../../packages/connect/src/contracts/workbench-types";
import { createControlTransport } from "../product-control";
import { showTerminal } from "./workspaces-live";

type Said = { readonly text: string; readonly bad: boolean };

/* A harness that takes its Connect pass from its environment cannot live in
   the pane, but Connect can start it in a Terminal window of its own. The pass
   is held by that window and ends when it closes, so nothing is written and
   nothing is planned: one press, one window. */
export function StartInTerminal({ agentId, name, cause }: { agentId: string; name: string; cause: string }) {
  const transport = useMemo(() => createControlTransport(), []);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  const start = async () => {
    setBusy(true); setSaid(null);
    try {
      const result = await transport.action<AgentTerminalStartV1>({ schema: "connect.control.v1", actionId: "agents.start_in_terminal", operation: "commit", input: { agentId } });
      if (result.status === "refused") { setSaid({ text: `${result.cause} ${result.fix}`, bad: true }); return; }
      const shown = result.terminalPid === undefined ? undefined : await showTerminal(result.terminalPid);
      setSaid({ text: `${name} is open in Terminal${shown === false ? ", behind this window. Click Terminal in the Dock to see it" : ""}. Its Connect pass ends when you close that window.`, bad: false });
    } catch (error) {
      setSaid({ text: error instanceof Error && error.message.includes(" ") ? error.message : `Connect could not start ${name} in Terminal. Try again. If it happens again, open the log.`, bad: true });
    } finally { setBusy(false); }
  };
  return (
    <div className="thing-pane-note thing-terminal">
      <p>Not in the Harness Orchestration Pane. {cause} Connect can start it in a Terminal window of its own instead.</p>
      <button className="pill" type="button" aria-busy={busy} disabled={busy} onClick={() => void start()}>{busy ? "Starting…" : "Start in Terminal"}</button>
      {said ? <p className={said.bad ? "thing-terminal-bad" : undefined} role="status">{said.text}</p> : null}
    </div>
  );
}
