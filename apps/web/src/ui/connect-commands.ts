import type { Attend, SectionKey, Thing, World } from "../data/types";
import type { Action } from "../flows/lifecycle";
import { listOf } from "../data/world";
import type { Found } from "./search-index";
import { LOW_PAGES, PAGES } from "./Sidebar";

/** What the window's own buttons do, handed to the search so each row runs the same path with the same guards. */
export interface CommandHands {
  world: World;
  wants: readonly Attend[];
  actions: readonly Action[];
  /** Whether harness tokens can be made here. */
  tokens: boolean;
  onAttend: (item: Attend) => void;
  runAction: (action: Action) => void;
  /** The Add button of a set, as Home runs it. */
  onAct: (key: SectionKey) => void;
  /** The Attach or Detach button on a harness row. */
  onHarness: (thing: Thing, command: "attach" | "detach") => void;
  openThing: (key: SectionKey, name: string) => void;
  openList: (key: string | null) => void;
  /** Opens a harness's page at its open Make token form. */
  makeToken: (thing: Thing) => void;
  /** The Use as tool button on a package row. */
  useAsTool?: (thing: Thing) => void;
  /** Opens Activity and presses its Send events button. */
  sendEvents?: () => void;
}

const ADDS: readonly { key: SectionKey; name: string; also: string; lead?: true }[] = [
  { key: "connections", name: "Add connection", also: "app data service tool", lead: true },
  { key: "agents", name: "Attach harness", also: "add agent", lead: true },
  { key: "models", name: "Add provider", also: "model key" },
  { key: "skills", name: "Add skill", also: "folder" },
  { key: "packages", name: "Add package", also: "install" },
];
const attachedOf = (thing: Thing): boolean => thing.agentControl ? thing.agentControl.attached : !thing.idle;

/** Every action the window offers, every page, and what wants you, as search rows. */
export const commandsFor = (hands: CommandHands): { wants: Found[]; actions: Found[]; pages: Found[] } => {
  const harnesses = hands.world.agents.rows ?? hands.world.agents.marks;
  const attached = harnesses.filter(attachedOf);
  const found = harnesses.filter((thing) => !attachedOf(thing) && (thing.agentControl?.installed ?? true));
  const wants = hands.wants.map((item): Found => ({ id: `want:${item.id}`, name: item.title, say: item.act, icon: "warn", also: `needs attention ${item.body}`, lead: true, open: () => hands.onAttend(item) }));
  const actions: Found[] = [
    ...ADDS.map(({ key, name, also, lead }): Found => ({ id: `add:${key}`, name, icon: "plus", also, run: true, ...(lead ? { lead } : {}), open: () => hands.onAct(key) })),
    ...(hands.tokens ? attached.map((thing, index): Found => ({ id: `make-token:${thing.name}`, name: `Make token for ${thing.name}`, say: "Lets a shell use Connect's tools as this harness", icon: "key", also: "harness", run: true, ...(index === 0 ? { lead: true as const } : {}), open: () => hands.makeToken(thing) })) : []),
    ...found.map((thing): Found => ({ id: `attach:${thing.name}`, name: `Attach ${thing.name}`, say: "Gives it Connect's models and tools", icon: "agents", also: "harness", run: true, open: () => hands.onHarness(thing, "attach") })),
    ...attached.map((thing): Found => ({ id: `detach:${thing.name}`, name: `Detach ${thing.name}`, say: "Takes out only what Connect added", icon: "agents", also: "harness remove", run: true, open: () => hands.onHarness(thing, "detach") })),
    ...hands.actions.filter((action) => !action.go && !action.appearance && !action.touchId).map((action): Found => ({
      id: `menu:${action.label}`, name: action.label, ...(action.off ? { say: action.off, off: action.off } : {}), icon: action.icon,
      also: action.update ? "update version new" : "connect service", run: true, open: () => hands.runAction(action),
    })),
    ...(hands.useAsTool ? listOf(hands.world, "packages").filter((thing) => thing.packageControl?.toolSource).map((thing): Found => ({ id: `use-as-tool:${thing.name}`, name: `Use ${thing.name} as a tool`, say: thing.packageControl?.toolSource?.protocol === "executable" ? "Connects the program this package runs, from Packages" : "Connects the service this package brings, from Packages", icon: "packages", also: "package tool source connect program", run: true, open: () => hands.useAsTool?.(thing) })) : []),
    ...(hands.sendEvents ? [{ id: "send-events", name: "Send events to an address", say: "Webhooks, from Activity", icon: "activity", also: "webhook hook", run: true as const, open: hands.sendEvents }] : []),
  ];
  const account = hands.actions.find((action) => action.go === "account");
  const pages: Found[] = [
    ...[...PAGES, ...LOW_PAGES].map((page): Found => ({ id: `page:${page.key ?? "home"}`, name: page.label, say: "Page", icon: page.icon, also: `open go ${"also" in page ? page.also ?? "" : ""}`, open: () => hands.openList(page.key) })),
    { id: "page:packages", name: "Packages", say: "Page, under Skills", icon: "packages", also: "open", open: () => hands.openList("packages") },
    { id: "page:account", name: account?.label ?? "Account", say: "Page, under Settings", icon: "who", also: "account enclavis sign in open", open: () => hands.openList("account") },
    { id: "page:diagnostics", name: "Diagnostics", say: "Health checks and the support file", icon: "doctor", also: "open doctor support export", open: () => hands.openList("diagnostics") },
    { id: "page:attention", name: "Needs attention", say: "Page", icon: "bell", also: "open warnings", open: () => hands.openList("attention") },
  ];
  return { wants, actions, pages };
};
