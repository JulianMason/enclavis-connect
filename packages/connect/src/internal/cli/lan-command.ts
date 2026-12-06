import { requestControl } from "../control/control-client.js";
import { said } from "./headless-command.js";

const usage = "Usage: enclavis-connect lan [status] | lan on [--confirm] | lan pair [--confirm] | lan off | lan remove <device>";

/** `enclavis-connect lan`: the local network dashboard switch. On and pair let a new device in, so a headless Connect takes --confirm. */
export const runLanCommand = async (args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  const [verb = "status", device, ...rest] = args.filter((word) => word !== "--confirm");
  const change = verb === "on" || verb === "off" || verb === "pair" ? { op: verb } : verb === "remove" && device !== undefined ? { op: "remove", deviceId: device } : undefined;
  if (rest.length > 0 || verb !== "status" && change === undefined || verb !== "remove" && device !== undefined) { console.error(usage); return 2; }
  try {
    const answer = change === undefined ? await requestControl("product.lan", "query", {}) : await requestControl("product.lan", "commit", change, undefined, undefined, confirm);
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    return 0;
  } catch (error) {
    console.error(said(error));
    return 1;
  }
};
