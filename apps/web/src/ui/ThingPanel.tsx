import { Fragment, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { borrowedSentence } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";

import { packEnableFlow, packRemoveFlow } from "../flows/package-manage";
import { packageCommand, packageMend } from "../product-control/package-truth";
import { agentAttached, detachNeed, onThisMac, ownedByConnect } from "../data/agent-state";
import { PLACES } from "../data/places";
import { canTurn, keyName, keyNote, keyWord, TURNS } from "../data/ways-in";
import { packageKin } from "../data/skill-state";
import { leaveWord, listOf } from "../data/world";

import { addKeyFlow, nameKeyFlow, usePlanFlow } from "../flows/add-model";
import { agentDeed, detachFlow, uninstallFlow } from "../flows/agent-manage";
import { attachHeldFlow, installAgentFlow } from "../flows/attach-agent";
import { fieldFlow, leaveFlow } from "../flows/field";
import { dropLinkFlow } from "../flows/link-group";
import { enableNamedFlow } from "../flows/enable-skill";
import { disableSkillFlow, skillDeed, uninstallSkillFlow } from "../flows/skill-manage";
import type { Flow } from "../flows/types";
import type { AccessControl, AgentMood, Key, Rule, SectionKey, SkillMood, Spot, Thing, Turn, World } from "../data/types";
import { hurtOf, techOf } from "../data/faults";
import { toneOf, titleOf, whyOf, wordOf } from "../data/links";
import type { Scope } from "../data/links";
import { linkDeed, pauseFlow } from "../flows/link-manage";
import { dropClientFlow } from "../flows/provider-setup";
import type { Reading } from "../data/ways";
import { Acts } from "./Acts";
import { ICONS } from "./icons";
import { Face } from "./Cluster";
import { Authority } from "./Authority";
import { ModelList, ModelSwitchRow, type ModelSwitch } from "./ModelList";
import { ProductionEntityUsage } from "./ProductionEntityUsage";
import { SkillFolders } from "./SkillFolders";
import { AlwaysAllowed } from "./AlwaysAllowed";
import { HarnessTokens } from "./HarnessTokens";
import { openTrust } from "./Trust";
import { KeptCopies } from "./KeptCopies";
import type { ProductIntent } from "../product-control/Ceremony";
import { repairSaid } from "../product-control/repair-said";
import type { UsageQuery } from "./usage/report";
import { usageFacesOf } from "./usage-faces";
import { SignIns } from "./SignIns";
import { needsHarnessPick } from "./LinkList";
import { ConnectionCheck } from "./ConnectionCheck";
import { useHolds } from "../product-control/Holds";
import { scopeTargets, ToolScopeRows } from "./ToolScope";
import type { UsageSnapshotV1 } from "../../../../packages/connect/src/contracts/usage-types";
import { SkillCopies } from "./SkillCopies";
import { StartInTerminal } from "./StartInTerminal";
import { Trail } from "./Trail";
import { Rename } from "./Rename";

/** What the provider granted, under the line that counts it.
 *
 *  The reading and the writing are the same list here rather than two, because
 *  splitting them made a page nobody could count: what people want to know is
 *  which of these change something, and a word on the row answers that where a
 *  second heading only moves it. */
const Scopes = ({ scopes }: { scopes: Scope[] }) => (
  <div className="keys" key="scopes">
    <ul>
      {scopes.map((s) => (
        <li key={s.scope} className={`k${s.writes ? " out" : ""}`}>
          <span className="k-said">{s.said}</span>
          {/* The provider's own string, beside the sentence rather than
              instead of it. It is the only way to check a description against
              the consent screen it claims to describe. */}
          <span className="k-tail num">{s.scope}</span>
          <span className="k-word">{s.writes ? "Changes things" : "Reads only"}</span>
        </li>
      ))}
    </ul>
    <p className="k-note">
      Connect cannot make this list smaller on its own. Only the provider can, when you sign in again.
    </p>
  </div>
);

/** Every way into a place, one of them working, and the ways to change that.
 *
 *  A row used to be a button with two more buttons inside it, which is a thing
 *  no keyboard can take apart. The name is a button of its own now and the
 *  deeds stand beside it. Pressing the name makes that key the default, which
 *  is the only choice worth making here: where work belongs is a decision, and
 *  where work happens to be right now is the rule's business. */
const Keys = ({ thing, onHome, onRotate, onAdd, onDrop, onPlan }: {
  thing: Thing;
  onHome: (tail: string) => void;
  onRotate: () => void;
  onAdd: () => void;
  onDrop: (tail: string) => void;
  onPlan: (flow: Flow) => void;
}) => {
  const keys: Key[] = thing.keys || [];
  /* A place that sells a subscription as well as keys keeps the way onto it
     here, beside the keys it would replace. */
  const place = PLACES.find((x) => x.name === thing.name);
  return (
    <div className="keys" key="keys">
      <ul>
        {keys.map((k) => {
          const now = k.state === "In use";
          const out = !!k.limit;
          /* A key the provider has stopped accepting cannot be handed the
             work either, so it stands back beside the limited ones. */
          const bad = k.state === "Needs attention";
          return (
            <li key={k.tail} className={`k${now ? " on" : ""}${out || bad ? " out" : ""}`}>
              <button
                type="button" className="k-face" disabled={!!k.home}
                title={k.home ? "Already the default" : `Make ${keyName(k)} the default`}
                onClick={() => onHome(k.tail)}
              >
                <span className="k-said">{keyName(k)}</span>
                {/* The last four, beside the name rather than instead of it.
                    It is what proves which key the name belongs to, and it is
                    the only part of a key anybody may see. */}
                {k.said ? <span className="k-tail num">{k.tail}</span> : null}
                <span className="k-word">{keyWord(k)}</span>
              </button>
              {/* Home is a badge, not a state: it says where work belongs, and
                  the word beside it says where work is. Those disagree every
                  time a limit moves the work, which is the whole reason both
                  are written down. */}
              {k.home ? <span className="k-home">default</span> : null}
              <button
                className="dot k-edit" title={`Name ${k.tail}`}
                onClick={() => onPlan(nameKeyFlow(thing.name, k))}
              >{ICONS["gear"]}</button>
              {/* Forgetting one. Connect keeps no copy of a key, so this is
                  the whole of removing it. The last one has no button: a place
                  with no way in is not a place you hold, and Disconnect is
                  where that is said. */}
              {keys.length > 1 ? (
                <button className="dot k-drop" title={`Forget ${keyName(k)}`} onClick={() => onDrop(k.tail)}>
                  {ICONS["bin"]}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <div className="k-acts">
        <button className="pill" disabled={!canTurn(keys)} onClick={onRotate}>Switch key</button>
        <button className="pill" onClick={onAdd}>Add a key</button>
        {place && place.plan
          ? <button className="pill" onClick={() => onPlan(usePlanFlow(thing, place))}>Use a plan</button>
          : null}
      </div>
      {keyNote(keys, thing.turn) ? <p className="k-note">{keyNote(keys, thing.turn)}</p> : null}
    </div>
  );
};

/** What Connect does when the key doing the work stops working. This was a
 *  rule nobody had chosen: work moved on its own and the only evidence was a
 *  line of history afterwards. Three answers, each saying what it does rather
 *  than naming itself, because a row labelled "Automatic failover" is a word
 *  and not an answer. */
const Rotation = ({ thing, onTurn }: { thing: Thing; onTurn: (turn: Turn) => void }) => {
  const now = thing.turn ?? "limit";
  return (
    <div className="keys" key="turn">
      <ul className="k-turn" role="radiogroup" aria-label="What happens when a key stops working">
        {TURNS.map((t) => (
          <li
            key={t.turn} className={`k${t.turn === now ? " on" : ""}`}
            role="radio" aria-checked={t.turn === now} tabIndex={t.turn === now ? 0 : -1}
            onClick={() => onTurn(t.turn)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onTurn(t.turn); }
            }}
          >
            <span className="k-said">{t.word}</span>
            <span className="k-note">{t.said}</span>
          </li>
        ))}
      </ul>
    </div>
  );
};

/* One thing, opened: what it is, every field it carries, its history over a
   window you pick, and the way to be rid of it. Three of the fields are doors
   rather than lines, and they open where they are counted. */
export function ThingPanel({
  world, section, thing, trail, shadow, deep, setDeep, mood, skillMood, limited,
  onList, onModel, onOffer, onDropKey, onHomeKey, onTurn, onRotate, onRule, onUsage, start,
  onConnectionIntent,
  onAgentAction, onAccessIntent, onWorkbench, onPackageAction, onPackageIntent, onSwitch, usageSnapshot, onUsageQuery,
  head, onAddTools,
}: {
  /** On a page, the window's header: the name, state and buttons go up there. */
  head?: HTMLElement | null;
  /** Add tools on a harness whose tools are already attached: add a connection. */
  onAddTools?: () => void;
  world: World;
  section: { key: SectionKey; label: string };
  thing: Thing;
  trail?: { spot: Spot; ways: Reading[]; list: import("../data/types").Call[] };
  shadow: string;
  deep: string | null;
  setDeep: (key: string | null) => void;
  /* Which way this agent is going to go wrong, when the demo is showing one. */
  mood?: AgentMood | undefined;
  /* The same for a skill. Kept apart, because an agent that will not install
     and a skill whose copy will not write are two different demos. */
  skillMood?: SkillMood | undefined;
  /* Running in a browser, where Connect cannot see this Mac. */
  limited?: boolean;
  onList: () => void;
  /* Opening one of this place's models on its own page. */
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onDropKey: (name: string, tail: string) => void;
  /** Where work belongs. Not where it is: a limit moves the work and leaves
   *  home where it was. */
  onHomeKey: (name: string, tail: string) => void;
  onTurn: (name: string, turn: Turn) => void;
  onRotate: (name: string) => void;
  onRule: (name: string, area: string, act: string | null, rule: Rule) => void;
  onUsage: (spot: Spot) => void;
  start: (flow: Flow | Promise<Flow>) => void;
  onConnectionIntent?: (intent: "reauthorize" | "disconnect" | "edit", thing: Thing, keeps?: string) => void;
  onAgentAction?: (thing: Thing, command?: "attach" | "detach" | "update" | "new_pass") => void;
  onAccessIntent?: (access: AccessControl) => void;
  onWorkbench?: (thing: Thing) => void;
  onPackageAction?: (thing: Thing, command: "enable" | "disable" | "update" | "recover" | "uninstall") => void;
  /** Production settles an edited copy a detach left on disk through the plan that says what changes. */
  onPackageIntent?: (intent: ProductIntent) => void;
  onSwitch?: (changes: ModelSwitch[]) => Promise<void>;
  usageSnapshot?: UsageSnapshotV1;
  onUsageQuery?: UsageQuery;
}) {
  const deepKey = (label: string) => `${thing.name} · ${label}`;
  const [renaming, setRenaming] = useState(false);
  /* A skill whose package brought others with it cannot turn on, off or go
     alone, so those words name the package and how many skills move. */
  /* Where a pick per connection can be made on this page, the access line is the list of those picks. */
  const held = useHolds() !== null;
  const scoped = held && thing.accessControl !== undefined && scopeTargets(thing.accessControl).length > 0;
  const kin = section.key === "skills" && thing.packageControl ? packageKin(world, thing).length : 1;
  /* What the daemon accepts from the lifecycle it settled in, never from the
     last request: turning off what is settled on, and making whole what a
     failed change left behind. */
  const lifecycle = thing.packageControl?.lifecycleState;
  const turnOff = lifecycle === undefined || !thing.on ? undefined : packageCommand(lifecycle, false);
  const makeWhole = lifecycle === undefined ? undefined : thing.state === "Update available" ? "update" as const : packageMend(lifecycle, thing.packageControl?.trouble);
  const leave = !onConnectionIntent
    ? () => start(section.key === "agents"
      ? detachFlow(thing)
      : section.key === "skills"
        ? disableSkillFlow(thing)
        : section.key === "connections"
          ? dropLinkFlow(world, thing)
          : leaveFlow(section.key, thing))
    : section.key === "models" && thing.control
      ? () => onConnectionIntent("disconnect", thing)
      : section.key === "skills" && turnOff && onPackageAction
        ? () => onPackageAction(thing, turnOff)
        : null;
  /* An agent's page ends in a state and a button, and the two are worked out
     together so they cannot disagree: Not installed offers the install,
     Detached offers the attach, Needs attention offers the repair. An attached
     agent whose pane is not certified for this Mac has no button at all, which
     is why this can come back empty. */
  const deed: { word: string; run: () => Flow | Promise<Flow> } | null = section.key === "agents" && !onAgentAction
    ? (() => {
      const d = agentDeed(thing, mood, (t) => installAgentFlow(world, t, mood),
        (t) => attachHeldFlow(world, t, mood), limited);
      return d ? { word: d.word, run: () => d.flow } : null;
    })()
    /* A skill works the same way and for the same reason: Off offers the
       enable, an update offers the update, a copy that will not write offers
       to settle it, and a door with no key offers to open the door. An
       ordinary enabled skill offers nothing, because the page below is already
       everything it can do. */
    : section.key === "skills"
      ? (() => {
        const d = skillDeed(world, thing, skillMood, (t) => enableNamedFlow(world, t.name, skillMood));
        return d ? { word: kin > 1 && thing.state === "Off" ? `Turn on ${kin} skills` : d.word, run: d.flow } : null;
      })()
      /* And a connection: Setup required offers the setup, Needs attention
         offers the sign in, paused offers the un pausing. A Ready connection
         offers nothing, because the page below is already everything. */
      : section.key === "connections" && !onConnectionIntent
        ? (() => {
          const d = linkDeed(thing);
          return d ? { word: d.word, run: () => d.flow(world) } : null;
        })()
        : null;
  /* A provider the owner named reads as the list row does: the typed name first, the kind under it. */
  const typed = thing.link ? undefined : thing.typed;
  const heading = typed ?? titleOf(thing);
  const kind = typed === undefined ? thing.kind : thing.name;
  /* On a page the buttons sit in the header in its button style; in a sheet they stay under the name. */
  const page = head !== undefined;
  const look = (tone: "main" | "quiet" | "danger") => page ? (tone === "main" ? "btn main" : tone === "danger" ? "btn danger" : "btn") : tone === "main" ? "say-do" : tone;
  /* Paused is not a sixth state. It is a switch across all five, so it is
     read off the link rather than written into the state, which is how a
     paused connection can still say what it would be. */
  const state = <span className={`state${section.key === "connections" ? toneOf(thing) : `${thing.idle ? " idle" : ""}${thing.warn ? " warn" : ""}`}`}>
    {section.key === "connections" ? wordOf(thing) : thing.state}
  </span>;
  const harness = section.key === "agents" && onAgentAction ? thing.agentControl : undefined;
  const linked = section.key === "connections" && thing.control && onConnectionIntent ? thing.control : undefined;
  const pickHarnesses = section.key === "connections" && onAccessIntent && needsHarnessPick(thing);
  const connectionWhy = section.key === "connections" ? thing.fix ?? (
    pickHarnesses ? "No harness has access yet. Choose which harnesses can use these tools and what they can do."
      : linked?.signsInAgain && thing.state === "Sign in again" ? "The service rejected this sign-in. Sign in again to reconnect this account."
      : whyOf(thing)
  ) : undefined;
  /* Add tools attaches Connect's tools where they are not yet, and otherwise adds a connection for them. */
  const addTools = harness?.attached && harness.toolsCapable
    ? !harness.toolsAttached && world.connections.marks.length > 0 ? () => onAgentAction!(thing, "attach") : onAddTools
    : undefined;
  const first: ReactNode = <>
    {deed && !(thing.packageControl && onPackageAction && !makeWhole) ? <button type="button" className={look("main")} onClick={() => {
      if (thing.packageControl && onPackageAction && makeWhole) onPackageAction(thing, makeWhole);
      else start(deed.run());
    }}>{page ? null : ICONS["agents"]}<span>{deed.word}</span></button> : null}
    {(section.key === "connections" || section.key === "models") && thing.control?.signsInAgain && onConnectionIntent ? <button className={look(thing.control.borrowed && !thing.control.borrowed.problem ? "quiet" : "main")} type="button" onClick={() => onConnectionIntent("reauthorize", thing)}>{page ? null : ICONS["who"]}<span>{thing.control.borrowed ? "Sign in properly" : "Sign in again"}</span></button> : null}
    {(section.key === "connections" || section.key === "models") && thing.control?.edits && onConnectionIntent ? <button className={look("quiet")} type="button" onClick={() => onConnectionIntent("edit", thing)}>{thing.control.edits.environment ? "Change environment" : thing.control.edits.clientCredentials ? "Change client ID or address" : "Change key or address"}</button> : null}
    {page && held && section.key === "connections" && thing.control?.authorityId === "local" && !thing.control.fixed ? <button className="btn" type="button" onClick={() => setRenaming(true)}>Rename</button> : null}
    {harness ? <>
      {harness.needsDetach ? <button className={look("main")} type="button" onClick={() => onAgentAction!(thing, "detach")}>{page ? null : ICONS["agents"]}<span>Detach</span></button> : null}
      {harness.needsDetach || (harness.attached && !harness.needsRepair) ? null : <button className={look("main")} type="button" data-find="attach" onClick={() => onAgentAction!(thing, "attach")}>{page ? null : ICONS["agents"]}<span>{harness.needsRepair ? "Repair" : "Attach"}</span></button>}
      {addTools ? <button className={look("main")} type="button" onClick={addTools}>{ICONS.plus}<span>Add tools</span></button> : null}
      {harness.updateAvailable && !harness.needsDetach ? <button className={look("quiet")} type="button" onClick={() => onAgentAction!(thing, "update")}>Update</button> : null}
      {harness.attached ? <button className={look("quiet")} type="button" onClick={() => openTrust(harness.agentId)}>Edit permissions</button> : null}
      {/* An app that signs in by itself gets its pass by signing in again, so it is offered no New pass. */}
      {harness.attached && !harness.needsRepair && !harness.needsDetach && !harness.signsIn ? <button className={look("quiet")} type="button" onClick={() => onAgentAction!(thing, "new_pass")}>New pass</button> : null}
      {harness.workbenchEligible && harness.attached && onWorkbench ? <button className={look("quiet")} type="button" onClick={() => onWorkbench(thing)}>Open pane</button> : null}
      {/* A setup that is still pending or needs repair is still Connect's to take out. It takes something away, so it is red and last. */}
      {!harness.needsDetach && (harness.attached || harness.attachmentId !== undefined) ? <button className={look("danger")} type="button" onClick={() => onAgentAction!(thing, "detach")}>Detach</button> : null}
    </> : null}
  </>;
  /* Read from the real service, a way out either goes through that service or
     is not offered. Nothing to remove where nothing arrived: an agent that is
     not on this Mac has no detaching to do. Pausing is not disconnecting; off
     and gone are two answers; uninstall is offered only for what Connect
     installed itself. */
  const out: ReactNode = section.key === "agents" && !onThisMac(thing) ? null : <>
    {section.key === "connections" && !onConnectionIntent ? <button className={look("quiet")} onClick={() => start(pauseFlow(world, thing))}>{thing.link?.off ? "Turn back on" : "Pause"}</button> : null}
    {thing.link?.own?.held ? <button className={look("quiet")} onClick={() => start(dropClientFlow(world, thing))}>Remove {thing.link.own.need.service} app</button> : null}
    {section.key === "packages" ? (
      <button className={look("quiet")} disabled={!!(onPackageAction && lifecycle !== undefined && !packageCommand(lifecycle, thing.on === false))} onClick={() => { const command = lifecycle === undefined ? undefined : packageCommand(lifecycle, thing.on === false); if (onPackageAction && command) onPackageAction(thing, command); else if (!onPackageAction) start(packEnableFlow(world, thing)); }}>
        {thing.on === false ? "Enable" : "Disable"}
      </button>
    ) : null}
    {section.key === "packages" ? <button className={look("danger")} onClick={() => onPackageAction && thing.packageControl ? onPackageAction(thing, "uninstall") : start(packRemoveFlow(world, thing))}>Remove</button> : null}
    {leave && section.key !== "packages" && (section.key !== "agents" || agentAttached(thing)) && (section.key !== "skills" || thing.on)
      ? <button className={look("danger")} onClick={leave}>{kin > 1 ? `Turn off ${kin} skills` : leaveWord(section.key)}</button> : null}
    {section.key === "skills" ? <button className={look("danger")} onClick={() => onPackageAction && thing.packageControl ? onPackageAction(thing, "uninstall") : start(uninstallSkillFlow(thing))}>{kin > 1 ? `Remove ${kin} skills` : "Remove"}</button> : null}
    {section.key === "agents" && ownedByConnect(thing) ? <button className={look("danger")} onClick={() => start(uninstallFlow(thing))}>Uninstall</button> : null}
  </>;
  const drop = linked && !linked.fixed ? <button className={look("danger")} type="button" onClick={() => onConnectionIntent!("disconnect", thing)}>Remove</button> : null;
  return (
    <div className="panel" key={`d:${thing.name}`}>
      {page ? (head ? createPortal(<>
        {/* The label, where there is one, and never the stored name: two Gmail
            connections are told apart by the account they hold, so the name
            carries it and the heading does not have to. */}
        <h1 className="thing-head"><Face item={thing} />{heading}<Authority of={thing.authority !== heading ? thing.authority : undefined} /></h1>
        {state}
        <span className="grow" />
        <span className={`head-acts${section.key === "models" ? " even" : ""}`}>{first}{out}{drop}</span>
      </>, head) : null) : (
        <div className="body-top">
          <h3 className="thing"><Face item={thing} />{heading}<Authority of={thing.authority !== heading ? thing.authority : undefined} /></h3>
          <button className="add quiet" onClick={onList}>All {section.label.toLowerCase()}</button>
        </div>
      )}
      <p className="thing-line under">
        {page ? null : state}
        {kind ? <span className="thing-meta">{kind}</span> : null}
        {thing.meta === heading || thing.meta === kind ? null : <span className="thing-meta">{thing.meta}</span>}
      </p>
      {/* What the state means, in a sentence, on the one page where somebody
          has stopped to ask. The word alone told people what to call it and
          not what it meant. */}
      {connectionWhy ? <p className="thing-why">{connectionWhy}</p> : null}
      {section.key === "models" && thing.control?.borrowed ? <p className="thing-why">{borrowedSentence(thing.control.borrowed.harness, thing.control.borrowed.problem)}</p> : null}
      {(section.key === "skills" || section.key === "packages") && thing.packageControl?.trouble ? (
        <p className="thing-why">{thing.packageControl.trouble}</p>
      ) : null}
      {section.key === "agents" && thing.agentControl?.needsDetach ? <p className="thing-why">{detachNeed(thing.name).what} {detachNeed(thing.name).where} {detachNeed(thing.name).fix}</p> : null}
      {section.key === "agents" && thing.agentControl?.repair ? <p className="thing-why">{thing.agentControl.repair.cause} {thing.agentControl.repair.fix}</p> : null}
      {/* A Repair that did not finish leaves the harness detached and needing repair, and only its answer said why. */}
      {section.key === "agents" && thing.agentControl?.needsRepair && !thing.agentControl.attached && repairSaid(thing.agentControl.agentId) ? <p className="thing-why">{repairSaid(thing.agentControl.agentId)}</p> : null}
      {page ? null : <div className="thing-do">{first}{drop}</div>}
      {section.key === "skills" && thing.packageControl?.harnesses ? <SkillFolders harnesses={thing.packageControl.harnesses} /> : null}
      {section.key === "skills" && onPackageIntent ? <KeptCopies rows={[thing]} onIntent={onPackageIntent} /> : null}
      {section.key === "connections" && thing.control?.authorityId === "local" && !thing.control.fixed ? <RenameRow connectionId={thing.control.connectionId} name={thing.name} open={renaming} setOpen={page ? setRenaming : undefined} /> : null}
      {section.key === "connections" && thing.control?.authorityId === "local" ? <HoldSendsRow connectionId={thing.control.connectionId} name={thing.name} /> : null}
      {section.key === "agents" && thing.agentControl?.attached && thing.agentControl.paneRefusal ? (
        thing.agentControl.paneRefusal.startsInTerminal
          ? <StartInTerminal agentId={thing.agentControl.agentId} name={thing.name} cause={thing.agentControl.paneRefusal.cause} />
          : <p className="thing-pane-note">Not in the pane. {thing.agentControl.paneRefusal.cause} {thing.agentControl.paneRefusal.fix}</p>
      ) : null}
      {section.key === "agents" && thing.agentControl && onPackageIntent ? <KeptCopies rows={listOf(world, "skills")} agentId={thing.agentControl.agentId} onIntent={onPackageIntent} /> : null}
      {section.key === "models" && onSwitch ? <ModelSwitchRow thing={thing} onSwitch={onSwitch} /> : null}
      <div className="scroll">
        <dl className="fields">
          {(thing.fields || []).filter(([label]) => !(scoped && (label === "Harness access" || label === "Tool access"))).map(([label, value, action]) => {
            /* Three fields are doors rather than lines: they hold a list, and
               the list opens where it is counted. */
            const opens = label === "Keys" || label === "Permissions" || label === "Actions"
              || label === "Models" || label === "Rotation" || label === "Written to";
            const shown = opens && deep === deepKey(label);
            const act = () => (opens
              ? setDeep(shown ? null : deepKey(label))
              : onAccessIntent && thing.accessControl && (label === "Harness access" || label === "Tool access")
                ? onAccessIntent(thing.accessControl)
                : start(fieldFlow(world, section.key, thing, label, action ?? null, mood)));
            return (
              <Fragment key={label}>
                <div>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                  {action
                    ? (opens || action === "Manage"
                      ? (
                        <button
                          className={`field-act trim${shown ? " on" : ""}`}
                          aria-expanded={opens ? shown : undefined}
                          aria-label={opens ? (shown ? `Close ${label}` : label) : `${label} settings`}
                          title={opens ? (shown ? `Close ${label}` : label) : `${label} settings`}
                          onClick={act}
                        >
                          {ICONS["gear"]}
                        </button>
                      )
                      : pickHarnesses && label === "Harness access"
                        ? <button type="button" className="btn sm" onClick={act}>Pick harnesses</button>
                        : <button className="field-act" onClick={act}>{action}</button>)
                    : <span></span>}
                </div>

                {/* What came off this place, under the line that counts it.
                    The models used to open the whole flat list of every model
                    from every provider, which answered a question nobody
                    standing here had asked. */}
                {shown && label === "Models"
                  ? <div className="keys" key="kit"><ModelList world={world} from={thing.name} onModel={onModel} onOffer={onOffer} onSwitch={onSwitch} /></div>
                  : null}

                {shown && label === "Actions"
                  ? <Acts thing={thing} onRule={(area, name, rule) => onRule(thing.name, area, name, rule)} />
                  : null}

                {shown && label === "Permissions"
                  ? <Scopes scopes={thing.link?.scopes ?? []} />
                  : null}

                {shown && label === "Written to"
                  ? <SkillCopies thing={thing} start={start} />
                  : null}

                {shown && label === "Rotation"
                  ? <Rotation thing={thing} onTurn={(t) => onTurn(thing.name, t)} />
                  : null}

                {shown && label === "Keys"
                  ? (
                    <Keys
                      thing={thing}
                      onHome={(t) => onHomeKey(thing.name, t)}
                      onRotate={() => onRotate(thing.name)}
                      onAdd={() => start(addKeyFlow(thing.name))}
                      onDrop={(t) => onDropKey(thing.name, t)}
                      onPlan={start}
                    />
                  )
                  : null}
              </Fragment>
            );
          })}
          {(section.key === "connections" || section.key === "models") && thing.control?.authorityId === "local"
            ? <ConnectionCheck key={thing.control.connectionId} connectionId={thing.control.connectionId} label={thing.name} lastChecked={thing.control.lastChecked} failed={thing.control.lastCheckFailed} />
            : null}
          {section.key === "models" ? <SignIns thing={thing} onRemove={onConnectionIntent ? (one, keeps) => onConnectionIntent("disconnect", one, keeps) : undefined} onSignInAgain={onConnectionIntent ? (one) => onConnectionIntent("reauthorize", one) : undefined} /> : null}
        </dl>
        {/* Who may use which tools, what always runs, and the tokens: each a list of its own under the facts. */}
        {scoped && thing.accessControl ? <ToolScopeRows control={thing.accessControl} title={section.key === "agents" ? "Tool access" : "Harness access"} onChange={onAccessIntent ? () => onAccessIntent(thing.accessControl!) : undefined} /> : null}
        {section.key === "agents" && thing.agentControl?.alwaysAllowed ? <AlwaysAllowed rules={thing.agentControl.alwaysAllowed} /> : null}
        {section.key === "agents" && thing.agentControl?.attached ? <HarnessTokens agentId={thing.agentControl.agentId} name={thing.name} /> : null}
        {/* The failure in the service's own words, folded away. It is the only
            thing on this page a support desk can act on, and it is the one
            thing nobody reading it casually should have to. */}
        {hurtOf(thing) ? (
          <>
            <p className="thing-hurt">{hurtOf(thing)}</p>
            {techOf(thing) ? (
              <>
                <button
                  className="a-more"
                  aria-expanded={deep === deepKey("tech")}
                  onClick={() => setDeep(deep === deepKey("tech") ? null : deepKey("tech"))}
                >
                  {deep === deepKey("tech") ? "Hide reply" : "Service reply"}
                </button>
                {deep === deepKey("tech")
                  ? <p className="thing-tech num">{techOf(thing)}</p>
                  : null}
              </>
            ) : null}
          </>
        ) : null}
        {/* A skill and a package make no calls of their own, so a history
            panel here would offer a window switch onto nothing. One line is
            the honest version. */}
        {section.key === "skills" || section.key === "packages" ? (
          <p className="a-none flat">
            {section.key === "skills"
              ? "A skill makes no calls of its own. Its work shows under the harness that used it."
              : "A package makes no calls of its own. Its work shows under the skills and connections it brought."}
          </p>
        ) : usageSnapshot && onUsageQuery ? (
          <ProductionEntityUsage thing={thing} usage={usageSnapshot} faces={usageFacesOf(world)} onQuery={onUsageQuery} />
        ) : trail ? (
          <Trail
            key={`t:${thing.name}`} memo={`t:${section.key}:${thing.name}`}
            list={trail.list} ways={trail.ways} shadow={shadow}
            onOpen={() => onUsage(trail.spot)} onSpot={onUsage}
          />
        ) : null}
        {page || out === null ? null : <div className="ways-out">{out}</div>}
      </div>
    </div>
  );
}

/* The connection's name, which is also the start of its tools' paths, and the line agents read about it in search. */
/* On a page the header's Rename opens the form here; in a sheet the row keeps its own button. */
function RenameRow({ connectionId, name, open: shown, setOpen: setShown }: { connectionId: string; name: string; open: boolean; setOpen?: (open: boolean) => void }) {
  const holds = useHolds();
  const [mine, setMine] = useState(false);
  const open = setShown ? shown : mine;
  const setOpen = setShown ?? setMine;
  if (!holds) return null;
  const note = holds.note(connectionId);
  return open ? (
    <div className="thing-rename">
      <Rename name={name} description={note}
        onSave={(label, description) => holds.rename(connectionId, label, description)} onCancel={() => setOpen(false)} />
    </div>
  ) : setShown && !note ? null : (
    <div className="thing-do mdl-own">
      {setShown ? null : <button type="button" className="pill" onClick={() => setOpen(true)}>Rename</button>}
      {note ? <span>For agents: {note}</span> : null}
    </div>
  );
}

/* Sends and changes through this connection wait a few seconds with an Undo. Reads never wait. */
function HoldSendsRow({ connectionId, name }: { connectionId: string; name: string }) {
  const holds = useHolds();
  if (!holds) return null;
  const on = holds.holdsSends(connectionId);
  return (
    <div className="thing-do mdl-own">
      <button type="button" className="sw" aria-pressed={on} aria-label={`Hold before sending through ${name}`} onClick={() => void holds.setHoldsSends(connectionId, !on)} />
      <span>Hold before sending</span>
    </div>
  );
}
