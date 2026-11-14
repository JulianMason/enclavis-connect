import type { Thing, World } from "../data/types";
import { addConnectionFlow } from "./add-connection";
import type { Flow } from "./types";

/* One journey, opened from wherever the missing door was noticed.
 *
 * A skill, a package and an agent all reach the same place, and each of them
 * says why it sent you there. None of them connects anything
 * itself: a thing that could add its own connection would be a thing that
 * could grant itself something, which is the one shape this whole app exists
 * to prevent. */
export const connectForFlow = (world: World, thing: Thing, service: string): Promise<Flow> =>
  addConnectionFlow(world, {
    only: service,
    land: thing.name,
    title: `Connect ${service}`,
    why: {
      title: `${thing.name} needs ${service}, and ${service} has no way in yet.`,
      lines: [
        `${thing.name} did not add this connection and cannot give itself one`,
        "What you add here belongs to the connection, and everything waiting on it reads again",
        "You choose which harnesses may use it before anything is written down",
      ],
    },
  });
