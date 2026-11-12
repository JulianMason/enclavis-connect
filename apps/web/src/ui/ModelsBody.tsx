import { useMemo } from "react";

import { CUSTOM, MODEL_AISLES, PROVIDERS } from "../data/places";
import { commas } from "../data/say";
import type { Thing, World } from "../data/types";
import { listOf, marksOf } from "../data/world";
import type { Option } from "../flows/types";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { ConnectedShelf } from "./LinkList";
import { ModelList } from "./ModelList";

export type ModelTab = "providers" | "models";
const MODEL_TABS: { key: ModelTab; label: string }[] = [
  { key: "providers", label: "Providers" },
  { key: "models", label: "Models" },
];

/** The Models page under its title: the two tabs, then the providers you have
 *  above the catalogue, or every model you can use. */
export function ModelsBody({ world, tab, setTab, deedsOnPlace, onOpen, onAdd, onModel, onOffer, onSelectModel }: {
  world: World;
  tab: ModelTab;
  setTab: (tab: ModelTab) => void;
  deedsOnPlace: (name: string) => Deed[] | null;
  onOpen: (name: string) => void;
  onAdd: (option: Option) => void;
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onSelectModel?: (thing: Thing) => void;
}) {
  const places = marksOf(world, "models").map((p) => ({ ...p, got: true, note: p.state, said: p.meta || p.state }));
  const allPlaces = useMemo(() => {
    const got = new Map(places.map((p) => [p.name, p]));
    const shop = PROVIDERS
      .filter((p) => p.name !== CUSTOM.name)
      .map((p) => {
        const mine = got.get(p.name);
        return mine ? { ...p, ...mine, aisle: p.aisle } : { ...p, said: p.found ? `${p.note} · ${p.found} models` : p.note };
      });
    const own = places.filter((p) => !PROVIDERS.some((s) => s.name === p.name));
    return [...own, ...shop] as unknown as Option[];
  }, [places.map((p) => `${p.name}:${p.state}`).join("|")]);
  return (
    <>
      <div className="tabs" role="tablist" aria-label="Models">
        {MODEL_TABS.map(({ key, label }) => (
          <button key={key} role="tab" aria-selected={tab === key} className={`tab${tab === key ? " on" : ""}`} onClick={() => setTab(key)}>
            {label}<span className="count num">{key === "providers" ? places.length : listOf(world, "models").length}</span>
          </button>
        ))}
      </div>
      {tab === "providers" ? (
        <Browse
          key="places" options={allPlaces} shelves={MODEL_AISLES}
          seat={`Search ${commas(allPlaces.length)} providers`}
          tail={[CUSTOM as unknown as Option]} wide={true} act="Add"
          menuFor={(o) => (o.got ? deedsOnPlace(o.name) : null)}
          onPick={(o) => (o.got ? onOpen(o.name) : onAdd(o))}
          head={<ConnectedShelf list={places} onOpen={onOpen} />}
        />
      ) : (
        <ModelList key="models" world={world} onModel={onModel} onOffer={onOffer} onSelectModel={onSelectModel} />
      )}
    </>
  );
}
