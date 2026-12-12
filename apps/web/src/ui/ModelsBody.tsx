import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import type { ModelDelegationV1, ModelDelegationsV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { foundSignInLine } from "../../../../packages/connect/src/contracts/harness-sign-in-policy";

import { CUSTOM, MODEL_AISLES, PROVIDERS } from "../data/places";
import { commas } from "../data/say";
import type { World } from "../data/types";
import { marksOf } from "../data/world";
import type { Option } from "../flows/types";
import { THIS_MAC } from "../data/platform";
import type { FoundSignIn } from "../product-control/found-sign-ins";
import { useHolds } from "../product-control/Holds";
import { Confirm } from "./AccountSheets";
import { Face } from "./Cluster";
import { Browse } from "./Browse";
import type { Deed } from "./Deeds";
import { ConnectedShelf } from "./LinkList";
import { ModelList, type ModelSwitch } from "./ModelList";
import { ago, endsIn, plural } from "./RoomWakeRows";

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
      <ul className="rows links found">
        {list.map((item) => (
          <li key={item.source}>
            <div className="row-face">
              <Face item={PROVIDERS.find((p) => p.signIn === item.profile || p.name === item.provider) ?? { icon: "models" }} />
              <div className="row-say"><h4>Use the sign in from {item.harness}</h4><p>{foundSignInLine(item)}</p></div>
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

const delegationLine = (item: ModelDelegationV1): string =>
  `${item.models === null ? "Any model" : item.models.join(", ")}, ends ${endsIn(item.expiresAt)}, ${item.calls === 0 ? "not used yet" : `${plural(item.calls, "call")}, last used ${ago(item.lastUsedAt ?? item.createdAt)}`}`;

/** Programs you let use your models for a while, and nothing else. Hidden while there are none. */
const DelegationsShelf = () => {
  const holds = useHolds();
  const [read, setRead] = useState<ModelDelegationsV1>();
  const [ending, setEnding] = useState<ModelDelegationV1>();
  const reread = useCallback(() => { void holds?.delegations().then(setRead, () => undefined); }, [holds]);
  useEffect(() => { reread(); const every = setInterval(reread, 10_000); return () => clearInterval(every); }, [reread]);
  const list = read?.delegations ?? [];
  if (holds === null || list.length === 0) return null;
  const revoke = (item: ModelDelegationV1) => holds.changeTokens({ op: "revoke", agentId: "delegation", tokenId: item.tokenId })
    .then(() => { setEnding(undefined); toast(`“${item.label}” can no longer use your models`); reread(); }, (error: unknown) => toast(error instanceof Error && error.message ? error.message : "Connect did not answer. Try again."));
  return (
    <section className="shelf" aria-label="Delegations">
      <div className="shelf-top"><h4>Delegations</h4></div>
      <ul className="rows links found">
        {list.map((item) => (
          <li key={item.tokenId}>
            <div className="row-face">
              <Face item={{ icon: "key" }} />
              <div className="row-say"><h4>{item.label}</h4><p>{delegationLine(item)}</p></div>
            </div>
            <div className="row-end">
              <button type="button" className="get bad" aria-label={`Revoke ${item.label}`} onClick={() => setEnding(item)}>Revoke</button>
            </div>
          </li>
        ))}
      </ul>
      {ending ? <Confirm title={`Revoke ${ending.label}?`} say={`Anything that uses ${ending.label} stops at once. A revoke cannot be undone; delegate again to give access again.`} act="Revoke" onConfirm={() => revoke(ending)} onClose={() => setEnding(undefined)} /> : null}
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
      <DelegationsShelf />
    </>
  );
}
