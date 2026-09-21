import { forNeed, settleNeeds } from "../data/needs";
import { serviceOf, underOf } from "../data/links";
import { settleSkills } from "../data/skill-state";
import type { SectionKey, Thing, World } from "../data/types";
import { reworld } from "../data/world";
import type { Flow, Option } from "./types";

/* Saying which account a thing reads a service through.
 *
 * This is the question that used to be answered by making another connection.
 * A skill said Google Drive, Connect compared that to a row called "Google
 * Drive · jay@enclavis.ai", decided they were different things and offered to
 * connect Google Drive again. Two identical passes to the same account, one
 * used and one not, and nothing on the page to say which.
 *
 * So: nothing is created here. The accounts already on this Mac are listed,
 * one is chosen, and the choice is written onto the thing that asked. */
export const useConnectionFlow = (
  world: World,
  key: SectionKey,
  thing: Thing,
  service: string,
): Flow => {
  const able = forNeed(world, service);
  return {
    title: `Which ${service} account for ${thing.name}?`,
    land: thing.name,
    steps: [{
      id: "pick", kind: "pick",
      title: `Which ${service} account should ${thing.name} read?`,
      options: able.map((t) => ({
        name: t.name,
        show: serviceOf(t),
        logo: t.logo,
        icon: t.icon,
        /* The account, because the account is the whole question. Two rows
           reading "Google Drive · Ready" would be the ambiguity again. */
        note: `${underOf(t)} · ${t.state}`,
      })) as Option[],
    }],
    end: (w, v) => {
      const chosen = String(v.pick?.name ?? "");
      /* Written as the connection's stored name, which carries the account. A
         choice recorded as the service name would be the same ambiguity
         written down. */
      const on = reworld(w, key, thing.name, {
        uses: { ...(thing.uses ?? {}), [service]: chosen },
      });
      return { world: settleNeeds(settleSkills(on)), land: thing.name };
    },
  };
};
