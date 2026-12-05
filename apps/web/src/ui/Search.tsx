import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import type { BuiltToolsReadV1, HarnessTokensV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { ToolCallLogV1 } from "../../../../packages/connect/src/contracts/tool-call-types";
import type { TrustChangeV1, TrustReadV1 } from "../../../../packages/connect/src/contracts/trust-types";
import { titleOf } from "../data/links";
import { CUSTOM, PROVIDERS } from "../data/places";
import type { Health, SectionKey, Thing, World } from "../data/types";
import { listOf, marksOf } from "../data/world";
import { shopFor } from "../flows/add-connection";
import type { Option } from "../flows/types";
import { useHolds } from "../product-control/Holds";
import type { ToolCallReader } from "./Activity";
import type { BuiltToolControl } from "./BuiltTools";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "./Command";
import { ICONS } from "./icons";
import { modelRows } from "./ModelList";
import type { PackageCatalogueItem } from "./PackageList";
import { builtRows, callRows, narrow, tokenRows, trustRows, type Found, type Group } from "./search-index";
import { seek } from "./seek";
import { Switch } from "./Switch";
import { APPEARANCES, useAppearance } from "./theme";
import type { TrustControl } from "./Trust";
import { useTouchId } from "./touchId";

/** Where a row from a page's own read lands: the page, with that row marked. */
export interface SearchLands {
  trust: (agentId: string | null, key?: string) => void;
  built: (tool: string) => void;
  token: (agentId: string, tokenId: string) => void;
  call: (invocationId: string) => void;
  settings: (find: string) => void;
}
type Reads = { trust?: TrustReadV1; built?: BuiltToolsReadV1; tokens?: { label: string; read: HarnessTokensV1 }[]; calls?: ToolCallLogV1 };

const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
const typing = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role=dialog], [role=menu], [role=listbox]") !== null);
const LOOKS: Record<string, string> = { auto: "Match the Mac", light: "Light", dark: "Dark" };

/** One search over everything in Connect: what wants you, every action, every
 *  setting with its switch in the row, every page, everything you own and what
 *  you can add. Each row runs the same control its own page runs. Cmd+K opens
 *  it anywhere; the slash key opens it when nothing else has the keyboard. */
export function Search({ open, onOpenChange, world, health, packages, commands, trust, builtTools, calls, lands, onThing, onProvider, onService, onPackage }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  world: World;
  health: Health;
  packages?: readonly PackageCatalogueItem[];
  commands: { wants: Found[]; actions: Found[]; pages: Found[] };
  trust?: TrustControl;
  builtTools?: BuiltToolControl;
  calls?: ToolCallReader;
  lands: SearchLands;
  onThing: (key: SectionKey, name: string) => void;
  onProvider: (option: Option) => void;
  onService: (option: Option) => void;
  onPackage: (item: PackageCatalogueItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [services, setServices] = useState<Option[] | null>(null);
  const [reads, setReads] = useState<Reads>({});
  const [tick, setTick] = useState(0);
  const holds = useHolds();
  const [touchId, flipTouchId] = useTouchId();
  const [look, setLook] = useAppearance();

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onOpenChange(!open); return; }
      if (event.key === "/" && !open && !event.metaKey && !event.ctrlKey && !typing(event.target)) { event.preventDefault(); onOpenChange(true); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) { setQuery(""); return; }
    if (services !== null) return;
    let live = true;
    void shopFor(world).then((shop) => { if (live) setServices(shop.options); }, () => { if (live) setServices([]); });
    return () => { live = false; };
  }, [open]);

  /* Each page's own read, taken fresh as the search opens, so a row says what is in force now. */
  const attached = (world.agents.rows ?? world.agents.marks).filter((thing: Thing) => thing.agentControl?.attached);
  useEffect(() => {
    if (!open) return;
    let live = true;
    const keep = (part: Reads) => { if (live) setReads((was) => ({ ...was, ...part })); };
    void trust?.read().then((got) => keep({ trust: got }), () => undefined);
    /* Built tools come a page at a time; the search reads every page, so a tool far down the list is found too. */
    const every = async (control: BuiltToolControl): Promise<BuiltToolsReadV1> => {
      let read = await control.read();
      for (let turn = 0; read.page.next !== undefined && turn < 20; turn += 1) {
        const more = await control.read(read.page.next);
        read = { ...more, tools: [...read.tools, ...more.tools], schedules: [...read.schedules, ...more.schedules.filter((item) => !read.schedules.some((was) => was.scheduleId === item.scheduleId))] };
      }
      return read;
    };
    if (builtTools) void every(builtTools).then((got) => keep({ built: got }), () => undefined);
    void calls?.({ limit: 20, offset: 0 }).then((got) => keep({ calls: got }), () => undefined);
    if (holds) void Promise.allSettled(attached.map((thing) => holds.tokens(thing.agentControl!.agentId).then((read) => ({ label: thing.name, read }))))
      .then((all) => keep({ tokens: all.flatMap((one) => one.status === "fulfilled" ? [one.value] : []) }));
    return () => { live = false; };
  }, [open, tick, trust, builtTools, calls, holds]);

  const change = (next: TrustChangeV1, done: string) => { void trust?.change(next).then(() => { toast(done); setTick((value) => value + 1); }, (error: unknown) => toast(said(error))); };

  const groups = useMemo(() => {
    const owned = (key: SectionKey, rows: Thing[], icon: string, named = (row: Thing) => key === "connections" ? titleOf(row) : row.typed ?? row.name, saying = (row: Thing) => row.typed ? row.name : row.kind ?? row.state): Found[] =>
      rows.map((row) => ({ id: `${key}:${row.id ?? row.name}`, name: named(row), say: saying(row) === named(row) ? undefined : saying(row), icon, lead: true, open: () => onThing(key, row.id ?? row.name) }));
    const providers = marksOf(world, "models");
    const providerOf = (row: Thing) => { const mark = providers.find((item) => item.name === row.from); return mark?.typed ?? row.from ?? row.state; };
    const got = new Set([...providers, ...listOf(world, "connections")].map((row) => row.name));
    const installed = new Set(listOf(world, "packages").map((row) => row.name));
    const trusted = reads.trust ? trustRows(reads.trust, change, lands.trust) : { settings: [], actions: [] };
    const built = reads.built ? builtRows(reads.built, lands.built) : { tools: [], timed: [] };
    const settings: Found[] = [
      { id: "pause", name: "Pause Connect", say: holds?.paused ? "Paused. Turn it off to let harnesses in again" : "Stops every harness call until you turn it off", icon: "power", also: "pause resume stop hold", lead: true,
        sw: { on: holds?.paused === true, disabled: !holds || health === "Stopped", set: (on) => void holds?.pause(on) }, open: () => seek("pause") },
      ...(typeof touchId !== "boolean" ? [] : [{ id: "touch", name: "Touch ID for approvals", say: "Settings, approvals", icon: "touch", also: "fingerprint", sw: { on: touchId, set: () => flipTouchId() }, open: () => lands.settings("set-touch") }]),
      ...APPEARANCES.map((choice): Found => ({ id: `look:${choice}`, name: `Appearance: ${LOOKS[choice]}`, say: look === choice ? "In use" : "Settings, appearance", icon: "appearance", also: "theme dark light mode", run: true, open: () => { setLook(choice); lands.settings("set-theme"); } })),
      ...trusted.settings,
    ];
    const lists: Group[] = [
      ["Needs you", commands.wants],
      ["Actions", [...commands.actions, ...trusted.actions], true],
      ["Settings", settings, true],
      ["Pages", commands.pages, true],
      ["Models", owned("models", modelRows(world), "models", (row) => row.name, providerOf)],
      ["Providers", owned("models", providers, "models")],
      ["Harnesses", owned("agents", listOf(world, "agents"), "agents")],
      ["Connections", owned("connections", listOf(world, "connections"), "connections")],
      ["Skills", owned("skills", listOf(world, "skills"), "skills")],
      ["Packages", owned("packages", listOf(world, "packages"), "packages")],
      ["Built tools", built.tools, true],
      ["Triggers and schedules", built.timed, true],
      ["Tokens", reads.tokens ? tokenRows(reads.tokens, lands.token) : [], true],
      ["Activity", reads.calls ? callRows(reads.calls, lands.call) : [], true],
      ["Providers you can add", PROVIDERS.filter((place) => place.name !== CUSTOM.name && !got.has(place.name))
        .map((place) => ({ id: `place:${place.name}`, name: place.name, say: place.note, icon: "plus", open: () => onProvider({ ...place, said: place.note } as unknown as Option) })), true],
      ["Apps and data you can add", (services ?? []).filter((service) => !got.has(service.name))
        .map((service) => ({ id: `service:${service.name}`, name: service.show ?? service.name, say: service.note, icon: "plus", open: () => onService(service) })), true],
      ["Packages you can add", (packages ?? []).filter((item) => item.install !== undefined && !installed.has(item.name))
        .map((item) => ({ id: `pack:${item.id}`, name: item.name, say: item.description, icon: "plus", open: () => onPackage(item) })), true],
    ];
    return narrow(lists, query);
  }, [world, services, packages, query, reads, commands, holds, health, touchId, look, onThing, onProvider, onService, onPackage]);

  /* Enter on a setting opens its page with that row marked and its switch in hand; the switch in the row turns it in place. */
  const pick = (row: Found) => {
    if (row.off) { toast(row.off); return; }
    onOpenChange(false);
    row.open();
  };
  return (
    <CommandDialog title="Search" open={open} onOpenChange={onOpenChange} label="Search Connect" shouldFilter={false} loop>
      <div className="cmd-field">{ICONS.find}<CommandInput value={query} onValueChange={setQuery} placeholder="Search settings, actions, harnesses and more" /></div>
      <CommandList>
        <CommandEmpty>Nothing in Connect matches {query.trim() ? `"${query.trim()}"` : "that"}. Try a shorter word.</CommandEmpty>
        {groups.map(([label, rows]) => (
          <CommandGroup key={label} heading={label}>
            {rows.map((row) => (
              <CommandItem key={row.id} value={row.id} aria-disabled={row.off ? true : undefined} onSelect={() => pick(row)}>
                <span className="cmd-ava" aria-hidden="true">{ICONS[row.icon ?? "find"] ?? ICONS.find}</span>
                <span className="cmd-what"><span className="cmd-name">{row.name}</span>{row.say ? <span className="cmd-say">{row.say}</span> : null}</span>
                {row.sw ? (
                  <Switch tabIndex={-1} checked={row.sw.on} disabled={row.sw.disabled} aria-label={row.name} onClick={(event) => event.stopPropagation()} onCheckedChange={row.sw.set} />
                ) : <kbd className="cmd-key" aria-hidden="true">↵</kbd>}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
      <div className="cmd-foot" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd>Move</span><span><kbd>↵</kbd>{"Run or open"}</span><span><kbd>esc</kbd>Close</span></div>
    </CommandDialog>
  );
}
