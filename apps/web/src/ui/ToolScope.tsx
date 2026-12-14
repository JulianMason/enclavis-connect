import type { AccessControl, AccessTarget } from "../data/types";
import { useHolds } from "../product-control/Holds";
import { OWN_CHAT_RULES, OWN_RULES } from "../product-control/projection";
import { endsIn } from "./RoomWakeRows";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";

type Kind = "all" | "read" | "selected";
/** A scope picked in a sheet but not saved yet, keyed by harness and connection. */
export type ScopeDraft = Readonly<Record<string, { readonly kind: Kind; readonly names: readonly string[]; readonly always?: readonly string[] }>>;
export const scopeKey = (agentId: string, connectionId: string): string => `${agentId}\u0000${connectionId}`;
const KINDS: readonly (readonly [Kind, string])[] = [["all", "All tools"], ["read", "Read only"], ["selected", "Selected tools"]];
type Rule = "always" | "ask" | "trust" | "never";
const RULES: Readonly<Record<Rule, string>> = { always: "Always allow", ask: "Ask", trust: "Use defaults", never: "Never" };

/* A tool reads when Connect knows it does. A tool it cannot tell about counts as one that makes changes. */
const reads = (target: AccessTarget) => target.actions.filter((action) => action.policy !== "block" && action.sourceFloor === "allow");

const named = (labels: readonly string[]) => labels.length <= 3 ? labels.join(", ") : `${labels.length} tools`;

/* What the pick allows, in a few words under the row's name. */
const canNow = (kind: Kind, names: readonly string[], target: AccessTarget, always: readonly string[]): string => {
  const chosen = kind === "read" ? reads(target) : target.actions.filter(action => action.policy !== "block" && (kind === "all" || names.includes(action.operationKey)));
  if (!chosen.length) return kind === "read" ? "No read-only tools available" : "No tools available";
  const asks = chosen.filter(action => action.policy === "require_approval" && !always.includes(action.operationKey));
  const trust = chosen.some(action => action.policy === "allow" && action.sourceFloor !== "allow" && !always.includes(action.operationKey));
  const scope = chosen.every(action => action.sourceFloor === "allow") ? "Reads only" : "Included";
  return `${scope}: ${named(chosen.map(action => action.label))}${asks.length ? `. Asks for ${named(asks.map(action => action.label))}` : ""}${trust ? ". For tools set to Use defaults, Permissions determines when Connect asks" : ""}`;
};

/** Opens a harness's page at one connection's row of its Tool access. A caller with no harness page, such as Enclavis chat, opens at its row in the connection's Harness access. */
export const openScope = (agentId: string, connection: string, caller?: string): void => { window.dispatchEvent(new CustomEvent("connect-scope", { detail: { agentId, connection, caller } })); };

/** The connections whose tools a pick on this page can scope. */
export const scopeTargets = (control: AccessControl): readonly AccessTarget[] =>
  control.targets.filter((target) => target.selected && (target.disabledReason === undefined || target.disabledReason === OWN_RULES || target.disabledReason === OWN_CHAT_RULES) && target.authorityId === "local");

/* Which tools of a connection a harness may use, set beside what it may do with them.
   One choice in the list makes it read only. When the person set a time on the
   Trust page, a harness that went that long without using the connection has
   no access until one press gives it back. On a detail
   page a pick applies at once; in a sheet it waits in the draft for Save.
   Pick connections, or harnesses, chooses which are in the list at all. */
export function ToolScopeRows({ control, title, onChange, draft, onDraft }: { control: AccessControl; title?: string; onChange?: () => void; draft?: ScopeDraft; onDraft?: (next: ScopeDraft) => void }) {
  const holds = useHolds();
  const targets = scopeTargets(control);
  if (!holds || targets.length === 0) return null;
  return (
    <section aria-label={title ?? "Which tools"}>
      {title ? <h2>{title}<span className="grow"></span>{onChange ? <button type="button" className="btn sm" onClick={onChange}>{control.kind === "agent" ? "Pick connections" : "Pick harnesses"}</button> : null}</h2> : null}
      <div className="list">{targets.map((target) => {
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
        const always = drafted?.always ?? holds.alwaysAllowed(agentId, target.connectionId);
        const set = (next: Kind, chosen: readonly string[] = names, allowed = drafted?.always) => {
          if (draft !== undefined && onDraft !== undefined) onDraft({ ...draft, [key]: { kind: next, names: [...chosen], ...(allowed === undefined ? {} : { always: [...allowed] }) } });
          else void holds.setToolScope(agentId, target.connectionId, next, chosen, allowed);
        };
        const usable = target.actions.filter(action => action.policy !== "block").map(action => action.operationKey);
        const pick = (next: string) => set(next as Kind, next !== "selected" ? [] : kind === "all" ? usable : kind === "read" ? reads(target).map(action => action.operationKey) : names);
        return <div key={`${agentId}-${target.connectionId}`} className="set wrap" data-find={`scope:${target.label}`}>
          <span>{target.label}<small>{scope?.ended ? `Ended after ${saved?.endsAfter ?? "a time"} without use` : `${canNow(kind, names, target, always)}${saved?.endsAfter ? `. Ends after ${saved.endsAfter} without use` : ""}`}</small></span>
          {scope?.ended
            ? <button type="button" className="btn sm" onClick={() => set(kind)}>Give access back</button>
            : <Select value={kind} onValueChange={pick}>
              <SelectTrigger className="scope-pick" aria-label={`Tools ${who} can use in ${where}`}><SelectValue /></SelectTrigger>
              <SelectContent>{KINDS.map(([key, word]) => <SelectItem key={key} value={key}>{word}</SelectItem>)}</SelectContent>
            </Select>}
          {(kind === "selected" || kind === "all") && !scope?.ended ? <ul className="scope-tools">{target.actions.map((action) => {
            // A scope cannot override a blocked rule. Even a read may have a stricter Ask rule.
            const op = action.operationKey;
            if (action.policy === "block") return <li key={op}><span>{action.label}</span><span className="thing-meta">Blocked by access rules</span></li>;
            const looks = action.policy === "allow" && action.sourceFloor === "allow";
            const fallback = action.policy === "require_approval" ? "ask" : "trust";
            const inScope = kind === "all" ? usable : names;
            const rules: readonly Rule[] = looks ? ["always", "never"] : ["always", fallback, "never"];
            const rule: Rule = !inScope.includes(op) ? "never" : looks || always.includes(op) ? "always" : fallback;
            const others = always.filter((name) => name !== op);
            const choose = (next: string) => next === "never" ? set("selected", inScope.filter((name) => name !== op), others) : set(kind, kind === "all" || names.includes(op) ? names : [...names, op], next === "always" && !looks ? [...others, op] : others);
            // The same end a call checks, so the row and the rule never disagree. Saved rules only: a new one starts when it is saved.
            const ends = rule === "always" && !looks && drafted === undefined ? holds.alwaysAllowEnds(agentId, target.connectionId, op) : undefined;
            return <li key={op}>
              <span>{action.label}{ends ? <small>{`Always allow ends ${endsIn(ends)}`}</small> : null}</span>
              <Select value={rule} onValueChange={choose}>
                <SelectTrigger className="scope-pick" aria-label={`${action.label} for ${who}`}><SelectValue /></SelectTrigger>
                <SelectContent>{rules.map((each) => <SelectItem key={each} value={each}>{RULES[each]}</SelectItem>)}</SelectContent>
              </Select>
            </li>;
          })}</ul> : null}
        </div>;
      })}</div>
    </section>
  );
}
