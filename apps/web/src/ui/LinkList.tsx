import { groupLinks, oddOf, titleOf, toneOf, underOf, wordOf } from "../data/links";
import type { Thing } from "../data/types";
import { linkDeed } from "../flows/link-manage";
import { Face } from "./Cluster";
import { ICONS } from "./icons";
import { Authority } from "./Authority";
import { Deeds, type Deed } from "./Deeds";

/* What you have connected, as one list.
 *
 * It used to be a strip of faces with the name under each, which reads well
 * until the states matter, and on this page they always do: a strip cannot say
 * that one of eleven needs signing in again without saying it in a tooltip,
 * and a tooltip is not a place a person finds something they were not already
 * looking for. It also could not carry two Gmails, because both said Gmail.
 *
 * So: one list, each row saying the service, the account under it and where it
 * stands on the right. Where an identity holds several services they sit
 * indented under it. The indent is a convenience of reading and nothing else.
 * Each row below a heading is a separate connection with its own pass, its own
 * permissions and its own state, and there is no switch anywhere that makes one
 * of them the current one. */

/* A service can answer before anyone has given a harness access. Only suggest a
   grant when the existing picker has a choice the person can actually change. */
export const needsHarnessPick = (row: Thing) => {
  const access = row.accessControl;
  return row.state === "Ready" && !row.link?.off && access?.kind === "connection" &&
    !access.targets.some((target) => target.selected) && access.targets.some((target) => target.disabledReason === undefined && target.actions.length > 0);
};

const recoveryHint = (row: Thing) => {
  if (needsHarnessPick(row)) return "No harness has access";
  if (row.link) return linkDeed(row)?.word;
  if (row.control?.borrowed?.problem) return `Sign in directly instead of using ${row.control.borrowed.harness}.`;
  if (row.signIns?.some(({ control }) => control.borrowed?.problem)) return "Review the sign-ins for this provider.";
  if (row.state === "Sign in again" && row.control?.signsInAgain) return "Reconnect this account.";
  if (row.state === "Needs attention" && row.control?.edits?.keyed) return row.control.edits.environment ? "Review the environment settings." : "Check the key and address.";
};

/** One row: the service, the account under it, where it stands on the right. */
export const ThingRow = ({ row, on }: { row: Thing; on: () => void }) => {
  const link = !!row.link;
  const under = link ? underOf(row) : row.typed ? row.name : row.kind ?? row.fix ?? null;
  const hint = recoveryHint(row);
  return (
    <li className="go">
      <button type="button" className="go-btn" onClick={on}>
        <div className="row-face">
          <Face item={row} />
          <div className="row-said">
            <h4>{link ? titleOf(row) : row.typed ?? row.name}<Authority of={row.authority} /></h4>
            {under ? <span className="row-under">{under}</span> : null}
            {hint ? <span className="row-under">{hint}</span> : null}
          </div>
        </div>
        <span className="row-end">
          <span className={`state${link ? toneOf(row) : `${row.idle ? " idle" : ""}${row.warn ? " warn" : ""}`}`}>
            {link ? wordOf(row) : row.state}
          </span>
          <span className="go-mark" aria-hidden>{ICONS.twist}</span>
        </span>
      </button>
    </li>
  );
};

/** Rows with no heading next to each other share one inset card, like a group. */
const runsOf = <G extends { head: string | null; rows: Thing[] }>(groups: G[]): G[] =>
  groups.reduce<G[]>((out, g) => {
    const last = out[out.length - 1];
    if (!g.head && last && !last.head) last.rows = [...last.rows, ...g.rows];
    else out.push({ ...g });
    return out;
  }, []);

/** Every connection, grouped where a grouping helps. Rows with no heading sit
 *  flat, or in one inset card when a headed group beside them is inset. */
export const LinkList = ({ list, onOpen, forGroup }: {
  list: Thing[];
  onOpen: (name: string) => void;
  /** What can be done from an identity heading. Given by the page, because
   *  what a heading can do is a question about flows and not about a list. */
  forGroup?: (head: string, rows: Thing[]) => Deed[];
}) => {
  const groups = groupLinks(list);
  if (!groups.some((g) => g.head)) {
    return (
      <ul className="rows links">
        {groups.flatMap((g) => g.rows).map((row) => (
          <ThingRow key={row.name} row={row} on={() => onOpen(row.name)} />
        ))}
      </ul>
    );
  }
  return (
  <ul className="rows links">
    {runsOf(groups).map((g) => (
      <li key={g.head ?? g.rows[0]?.name} className="link-group">
        {g.head ? (
          <>
            {/* The identity the provider verified, not a name Connect made up.
                It is a heading and not a row: there is nothing to open here,
                because an identity is not a thing you can revoke. The
                connections under it are. The menu on it only ever opens flows
                that act on those connections one at a time. */}
            <div className="link-top">
              <p className="link-head">{g.show}</p>
              {forGroup ? <Deeds of={g.head} list={forGroup(g.head, g.rows)} /> : null}
            </div>
            {/* Two of one provider's services, two different names for the same
                verified address. Ordinary, unverifiable, and worth saying once
                rather than on every row. */}
            {oddOf(g.rows) ? <p className="link-odd">{oddOf(g.rows)}</p> : null}
          </>
        ) : null}
        <ul className="rows kids">
          {g.rows.map((row) => (
            <ThingRow key={row.name} row={row} on={() => onOpen(row.name)} />
          ))}
        </ul>
      </li>
    ))}
  </ul>
  );
};

/** What you already have, above the catalogue of what you could add. Models
 *  and Connections both open with it, so the two pages read the same way. */
export const ConnectedShelf = ({ title = "Connected", list, onOpen, forGroup }: {
  title?: string;
  list: Thing[];
  onOpen: (name: string) => void;
  forGroup?: (head: string, rows: Thing[]) => Deed[];
}) => list.length ? (
  <section className="shelf">
    <div className="shelf-top">
      <h4>{title}<span className="count num">{list.length}</span></h4>
    </div>
    <LinkList list={list} onOpen={onOpen} forGroup={forGroup} />
  </section>
) : null;
