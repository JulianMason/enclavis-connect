import type { AccessControl, AccessTarget } from "../data/types";
import { useHolds } from "../product-control/Holds";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Switch } from "./Switch";

type Kind = "all" | "read" | "selected";
/** A scope picked in a sheet but not saved yet, keyed by harness and connection. */
export type ScopeDraft = Readonly<Record<string, { readonly kind: Kind; readonly names: readonly string[] }>>;
export const scopeKey = (agentId: string, connectionId: string): string => `${agentId}\u0000${connectionId}`;
const KINDS: readonly (readonly [Kind, string])[] = [["all", "All tools"], ["read", "Read only"], ["selected", "Selected tools"]];

/* A tool reads when Connect knows it does. A tool it cannot tell about counts as one that makes changes. */
const reads = (target: AccessTarget) => target.actions.filter((action) => action.sourceFloor === "allow");

const named = (labels: readonly string[]) => labels.length <= 3 ? labels.join(", ") : `${labels.length} tools`;

const canNow = (who: string, where: string, kind: Kind, names: readonly string[], target: AccessTarget): string => {
  const chosen = target.actions.filter((action) => names.includes(action.operationKey));
  const changes = target.limit === "read" ? ", but none that make changes" : target.limit === "ask" ? ", and asks you first before changes" : "";
  if (kind === "all") return `${who} can use every tool in ${where}${changes}.`;
  if (kind === "read") return reads(target).length === 0 ? `${who} can use no tools in ${where}, since none of them only reads.` : `${who} can use only the tools that read in ${where}: ${named(reads(target).map((action) => action.label))}.`;
  if (chosen.length === 0) return `${who} can use no tools in ${where}.`;
  return `${who} can use only ${named(chosen.map((action) => action.label))} in ${where}${chosen.some((action) => action.sourceFloor !== "allow") ? changes : ""}.`;
};

/* Which tools of a connection a harness may use, set beside what it may do with them.
   One choice in the list makes it read only. When the person set a time on the
   Trust page, a harness that went that long without using the connection has
   no access until one press gives it back. On a detail
   page a pick applies at once; in a sheet it waits in the draft for Save. */
export function ToolScopeRows({ control, draft, onDraft }: { control: AccessControl; draft?: ScopeDraft; onDraft?: (next: ScopeDraft) => void }) {
  const holds = useHolds();
  const targets = control.targets.filter((target) => target.selected && target.disabledReason === undefined && target.authorityId === "local");
  if (!holds || targets.length === 0) return null;
  return (
    <div className="keys tool-scope">
      <ul>{targets.map((target) => {
        const agentId = control.kind === "agent" ? control.ownerId : target.agentId;
        if (agentId === undefined) return null;
        const who = control.kind === "agent" ? control.ownerLabel : target.label;
        const where = control.kind === "agent" ? target.label : control.ownerLabel;
        const key = scopeKey(agentId, target.connectionId);
        const saved = holds.toolScope(agentId, target.connectionId);
        const drafted = draft?.[key];
        const scope = drafted === undefined ? saved : { ...drafted, ended: false };
        const kind: Kind = scope?.kind ?? "all";
        const names = scope?.names ?? [];
        const set = (next: Kind, chosen: readonly string[] = names) => {
          if (draft !== undefined && onDraft !== undefined) onDraft({ ...draft, [key]: { kind: next, names: [...chosen] } });
          else void holds.setToolScope(agentId, target.connectionId, next, chosen);
        };
        const pick = (next: string) => set(next as Kind, next === "selected" && kind !== "selected" ? (kind === "all" ? target.actions : reads(target)).map((action) => action.operationKey) : names);
        return <li key={`${agentId}-${target.connectionId}`}>
          <div className="k">
            <span className="k-name">{target.label}</span>
            <Select value={kind} onValueChange={pick}>
              <SelectTrigger className="scope-pick" aria-label={`Tools ${who} can use in ${where}`}><SelectValue /></SelectTrigger>
              <SelectContent>{KINDS.map(([key, word]) => <SelectItem key={key} value={key}>{word}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {scope?.ended
            ? <div className="k"><span className="k-said">Access ended after {saved?.endsAfter ?? "a time"} without use.</span><button type="button" className="pill" onClick={() => set(kind)}>Give access back</button></div>
            : <p className="k-said">{canNow(who, where, kind, names, target)}{saved?.endsAfter ? ` Access ends after ${saved.endsAfter} without use.` : ""}</p>}
          {kind === "selected" && !scope?.ended ? <ul className="scope-tools">{target.actions.map((action) => {
            const on = names.includes(action.operationKey);
            return <li key={action.operationKey} className="k">
              <span className="k-name">{action.label}</span>
              <Switch checked={on} aria-label={`${action.label} for ${who}`} onCheckedChange={(next) => set("selected", next ? [...names, action.operationKey] : names.filter((name) => name !== action.operationKey))} />
            </li>;
          })}</ul> : null}
        </li>;
      })}</ul>
    </div>
  );
}
