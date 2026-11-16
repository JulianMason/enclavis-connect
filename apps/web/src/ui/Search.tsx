import { useEffect, useMemo, useState } from "react";

import { titleOf } from "../data/links";
import { CUSTOM, PROVIDERS } from "../data/places";
import type { SectionKey, Thing, World } from "../data/types";
import { listOf, marksOf } from "../data/world";
import { shopFor } from "../flows/add-connection";
import type { Option } from "../flows/types";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "./Command";
import { modelRows } from "./ModelList";
import type { PackageCatalogueItem } from "./PackageList";

/** How many rows one group shows, so every group stays in sight. */
const EACH = 6;
type Found = { readonly id: string; readonly name: string; readonly say?: string; readonly open: () => void };

const typing = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role=dialog], [role=menu], [role=listbox]") !== null);

/** One search over everything in Connect and everything it can add. Each row
 *  opens the exact item, as its own list would. Cmd+K opens it anywhere; the
 *  slash key opens it when nothing else has the keyboard. */
export function Search({ open, onOpenChange, world, packages, onThing, onProvider, onService, onPackage }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  world: World;
  packages?: readonly PackageCatalogueItem[];
  onThing: (key: SectionKey, name: string) => void;
  onProvider: (option: Option) => void;
  onService: (option: Option) => void;
  onPackage: (item: PackageCatalogueItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [services, setServices] = useState<Option[] | null>(null);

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

  const groups = useMemo(() => {
    const owned = (key: SectionKey, rows: Thing[], named = (row: Thing) => key === "connections" ? titleOf(row) : row.typed ?? row.name, said = (row: Thing) => row.typed ? row.name : row.state): Found[] =>
      rows.map((row) => ({ id: `${key}:${row.id ?? row.name}`, name: named(row), say: said(row) === named(row) ? undefined : said(row), open: () => onThing(key, row.id ?? row.name) }));
    const providers = marksOf(world, "models");
    const providerOf = (row: Thing) => { const mark = providers.find((item) => item.name === row.from); return mark?.typed ?? row.from ?? row.state; };
    const got = new Set([...providers, ...listOf(world, "connections")].map((row) => row.name));
    const installed = new Set(listOf(world, "packages").map((row) => row.name));
    const lists: [string, Found[], boolean][] = [
      ["Models", owned("models", modelRows(world), (row) => row.name, providerOf), false],
      ["Providers", owned("models", providers), false],
      ["Harnesses", owned("agents", listOf(world, "agents")), false],
      ["Connections", owned("connections", listOf(world, "connections")), false],
      ["Skills", owned("skills", listOf(world, "skills")), false],
      ["Packages", owned("packages", listOf(world, "packages")), false],
      ["Providers you can add", PROVIDERS.filter((place) => place.name !== CUSTOM.name && !got.has(place.name))
        .map((place) => ({ id: `place:${place.name}`, name: place.name, say: place.note, open: () => onProvider({ ...place, said: place.note } as unknown as Option) })), true],
      ["Apps and data you can add", (services ?? []).filter((service) => !got.has(service.name))
        .map((service) => ({ id: `service:${service.name}`, name: service.show ?? service.name, say: service.note, open: () => onService(service) })), true],
      ["Packages you can add", (packages ?? []).filter((item) => item.install !== undefined && !installed.has(item.name))
        .map((item) => ({ id: `pack:${item.id}`, name: item.name, say: item.description, open: () => onPackage(item) })), true],
    ];
    const asked = query.trim().toLowerCase();
    return lists
      .filter(([, , catalogue]) => !catalogue || asked.length > 0)
      .map(([label, rows]) => [label, rows.filter((row) => `${row.name}\n${row.say ?? ""}`.toLowerCase().includes(asked)).slice(0, EACH)] as const)
      .filter(([, rows]) => rows.length > 0);
  }, [world, services, packages, query, onThing, onProvider, onService, onPackage]);

  const pick = (row: Found) => { onOpenChange(false); row.open(); };
  return (
    <CommandDialog title="Search" open={open} onOpenChange={onOpenChange} label="Search Connect" shouldFilter={false} loop>
      <CommandInput value={query} onValueChange={setQuery} placeholder="Search models, harnesses, connections and more" />
      <CommandList>
        <CommandEmpty>Nothing in Connect matches {query.trim() ? `"${query.trim()}"` : "that"}. Try a shorter word.</CommandEmpty>
        {groups.map(([label, rows]) => (
          <CommandGroup key={label} heading={label}>
            {rows.map((row) => (
              <CommandItem key={row.id} value={row.id} onSelect={() => pick(row)}>
                <span className="cmd-name">{row.name}</span>
                {row.say ? <span className="cmd-say">{row.say}</span> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </CommandDialog>
  );
}
