import { useMemo, useState } from "react";
import { toast } from "sonner";

import { CUSTOM, MODEL_AISLES, PROVIDERS } from "../data/places";
import { commas } from "../data/say";
import type { World } from "../data/types";
import { marksOf } from "../data/world";
import type { Option } from "../flows/types";
import { THIS_MAC } from "../data/platform";
import type { FoundSignIn } from "../product-control/found-sign-ins";
import { useHolds } from "../product-control/Holds";
import { Face } from "./Cluster";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { ConnectedShelf } from "./LinkList";
import { ModelList, type ModelSwitch } from "./ModelList";

/* One line under a found sign in: what macOS or the provider will say, else whose plan it is. */
const foundLine = (item: FoundSignIn): string => !item.ticked ? `${item.plan === "Claude" ? "Anthropic's" : "The provider's"} terms do not allow apps like Connect to use it.`
  : item.keychain ? "macOS may ask once to let Connect read it."
  : `Your ${item.plan}${item.planLabel ? ` ${item.planLabel[0]!.toUpperCase()}${item.planLabel.slice(1)}` : ""} plan.`;

/** Plan sign ins a harness here already holds, each one press from being a model source. */
const FoundShelf = () => {
  const holds = useHolds();
  const [busy, setBusy] = useState<string>();
  const list = holds?.foundSignIns ?? [];
  if (holds === null || list.length === 0) return null;
  const use = async (item: FoundSignIn) => {
    setBusy(item.source);
    const why = await holds.borrowSignIn(item);
    setBusy(undefined);
    if (why) toast(why);
  };
  return (
    <section className="shelf">
      <div className="shelf-top"><h4>Found on {THIS_MAC}</h4></div>
      <ul className="rows links">
        {list.map((item) => (
          <li key={item.source}>
            <div className="row-face">
              <Face item={PROVIDERS.find((p) => p.signIn === item.profile || p.name === item.provider) ?? { icon: "models" }} />
              <div className="row-say"><h4>Use the sign in from {item.harness}</h4><p>{foundLine(item)}</p></div>
            </div>
            <div className="row-end">
              <button type="button" className="get" aria-busy={busy === item.source} disabled={busy !== undefined} onClick={() => void use(item)}>{busy === item.source ? "Using…" : "Use"}</button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
};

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
      <FoundShelf />
      <section className="shelf">
        <div className="shelf-top"><h4>Models</h4></div>
        <ModelList key="models" world={world} onModel={onModel} onOffer={onOffer} onSwitch={onSwitch} />
      </section>
    </>
  );
}
