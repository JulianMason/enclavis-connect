import { useMemo } from "react";

import { CUSTOM, MODEL_AISLES, PROVIDERS } from "../data/places";
import { commas } from "../data/say";
import type { World } from "../data/types";
import { marksOf } from "../data/world";
import type { Option } from "../flows/types";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { ConnectedShelf } from "./LinkList";
import { ModelList, type ModelSwitch } from "./ModelList";

/** The Models page under its title: the providers you have, then every model
 *  you can use. Adding, it is the catalogue of providers instead. */
export function ModelsBody({ world, adding, deedsOnPlace, onOpen, onAdd, onModel, onOffer, onSwitch }: {
  world: World;
  adding: boolean;
  deedsOnPlace: (name: string) => Deed[] | null;
  onOpen: (name: string) => void;
  onAdd: (option: Option) => void;
  onModel: (name: string) => void;
  onOffer: (name: string, offer: string[] | "all" | null) => void;
  onSwitch?: (changes: ModelSwitch[]) => Promise<void>;
}) {
  const places = marksOf(world, "models").map((p) => ({ ...p, got: true, note: p.state, said: p.meta || p.state }));
  const allPlaces = useMemo(() => {
    const got = new Map(places.map((p) => [p.name, p]));
    const shop = PROVIDERS
      .filter((p) => p.name !== CUSTOM.name)
      .map((p) => {
        const mine = got.get(p.name);
        return mine ? { ...p, ...mine, aisle: p.aisle } : { ...p, said: p.note };
      });
    const own = places.filter((p) => !PROVIDERS.some((s) => s.name === p.name));
    return [...own, ...shop] as unknown as Option[];
  }, [places.map((p) => `${p.name}:${p.state}`).join("|")]);
  if (adding) return (
    <Browse
      key="places" options={allPlaces} shelves={MODEL_AISLES}
      seat={`Search ${commas(allPlaces.length)} providers`}
      tail={[CUSTOM as unknown as Option]} wide={true} act="Add"
      menuFor={(o) => (o.got ? deedsOnPlace(o.name) : null)}
      onPick={(o) => (o.got ? onOpen(o.name) : onAdd(o))}
    />
  );
  return (
    <>
      <ConnectedShelf title="Providers" list={places} onOpen={onOpen} />
      <section className="shelf">
        <div className="shelf-top"><h4>Models</h4></div>
        <ModelList key="models" world={world} onModel={onModel} onOffer={onOffer} onSwitch={onSwitch} />
      </section>
    </>
  );
}
