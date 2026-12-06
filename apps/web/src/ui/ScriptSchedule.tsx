import { useState } from "react";

import type { BuiltToolsReadV1, ScheduleChangedV1, ScheduleChangeV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { TrustChangeV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { useTokens } from "./highlight";
import { Row, whenWords } from "./Schedules";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";
import { Code, plain } from "./ToolParts";

export type Script = BuiltToolsReadV1["scripts"][number];

/** A schedule that runs a harness's script: when, whom it wakes and where, every tool it may call, and the script itself, above the same schedule row a tool has. */
export function ScriptSheet({ script, onChange, onTrust, onClose }: { script: Script; onChange: (change: ScheduleChangeV1) => Promise<ScheduleChangedV1>; onTrust: (change: TrustChangeV1) => Promise<void>; onClose: () => void }) {
  const [writes, setWrites] = useState(false);
  const code = script.script?.code ?? "";
  const tokens = useTokens(code, "script.js");
  const folder = script.script?.folder;
  const waits = script.status === "proposed";
  const title = toolWords(script.tool);
  const mayChange = waits ? writes : script.script?.writes === true;
  // A harness Connect starts in its own read only form keeps to reading. One that follows its own permission settings starts only when it may change files.
  const held = script.holdsReading ? null : `${script.agentLabel} follows its own permission settings, so Connect cannot keep it to reading. ${folder ? "With this off" : "Here"}, a run that asks to wake it does not start it.`;
  return (
    <Sheet label={title} onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>{title}</h3></div>
        <div className="scroll">
          <dl className="fields">
            <div><dt>When it runs</dt><dd>{whenWords(script)}</dd></div>
            <div><dt>Wakes</dt><dd>{script.agentLabel}{script.proposerLabel && script.proposerLabel !== script.agentLabel ? `, proposed by ${script.proposerLabel}` : ""}</dd></div>
            <div><dt>Works in</dt><dd className="said-value">{folder ?? "Your home folder"}</dd></div>
            {waits ? null : <div><dt>A wake may</dt><dd>{mayChange ? "Change files in this folder" : "Only read files"}</dd></div>}
            <div><dt>May call</dt><dd className="said-value">{script.toolLabels.length === 0 ? "No tools" : script.toolLabels.join("\n")}</dd></div>
          </dl>
          <section className="acct-diff wraps" aria-label="Script">
            <h4>Script</h4>
            <Code lines={plain(code)} tokens={tokens} />
          </section>
          <section className="acct-diff sched-list" aria-label="Schedule">
            <h4>Schedule</h4>
            {waits && folder ? (
              <div className="sched-line">
                <Switch id={`writes-${script.scheduleId}`} checked={writes} onCheckedChange={setWrites} />
                <label className="k-said" htmlFor={`writes-${script.scheduleId}`}>A wake may change files in this folder</label>
              </div>
            ) : null}
            {held && !mayChange ? <p className="k-said">{held}</p> : null}
            <ul className="sched-rows"><Row schedule={script} schema="{}" onChange={(change) => onChange(change.op === "make_live" ? { ...change, wakeWrites: writes } : change)} onTrust={onTrust} /></ul>
          </section>
        </div>
      </div>
    </Sheet>
  );
}
