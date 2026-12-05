import { readFileSync, writeFileSync } from "node:fs";
import { requestControl } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { startRelay } from "../reach/relay.js";
import { devicePass, pairDevice, runDevice, teamAction } from "../reach/remote-side.js";
import { TEAM_READS } from "../reach/team.js";

const flag = (args: readonly string[], name: string): string | undefined => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };
const out = (value: unknown): void => { process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`); };
const untilStopped = (close: () => Promise<void>): Promise<void> => new Promise((resolve) => {
  const stop = (): void => { void close().finally(resolve); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
});
/** A refusal from the control socket carries its plain message; show that alone. */
const said = (error: unknown): string => {
  const text = error instanceof Error ? error.message : String(error);
  const found = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
  return found ? JSON.parse(`"${found[1]}"`) as string : text;
};

const usage: Record<string, string> = {
  relay: "Usage: enclavis-connect relay --port <number> [--host <address>] [--cert <file> --key <file>]",
  remote: "Usage: enclavis-connect remote pair --relay <wss address> --code <code> [--name <name>] | remote run [--port <number>] | remote token | remote team <action> [input as JSON]",
  team: "Usage: enclavis-connect team <action> [input as JSON]",
  devices: "Usage: enclavis-connect devices list | pair [--name <name>] | rename <device> <name> | remove <device> | relay <wss address | none>",
  sets: "Usage: enclavis-connect sets list | export <name> [--out <file>] | preview <file> | import <file> [--key-file <ref>=<file>]... [--yes]",
};

/** The relay, the device end, paired devices and shared sets, each in plain words. */
export const runReachCommand = async (command: string, args: readonly string[]): Promise<number> => {
  const [verb, first, second] = args;
  try {
    if (command === "relay") {
      const cert = flag(args, "cert"); const key = flag(args, "key"); const port = Number(flag(args, "port"));
      if ((cert === undefined) !== (key === undefined) || !Number.isInteger(port) || port < 0 || port > 65_535) { console.error(usage.relay); return 2; }
      const relay = await startRelay({ host: flag(args, "host") ?? "127.0.0.1", port, ...(cert === undefined || key === undefined ? {} : { cert: readFileSync(cert), key: readFileSync(key) }) });
      console.error(`The relay listens on port ${relay.port}.`);
      await untilStopped(() => relay.close());
      return 0;
    }
    if (command === "remote" && verb === "pair") {
      const relay = flag(args, "relay"); const code = flag(args, "code");
      if (relay === undefined || code === undefined) { console.error(usage.remote); return 2; }
      await pairDevice(dataDirectory(), relay, code, flag(args, "name"));
      out("This device is paired with your Mac. Run enclavis-connect remote run to use it.");
      return 0;
    }
    if (command === "remote" && verb === "run") {
      const device = await runDevice(dataDirectory(), Number(flag(args, "port") ?? 0), (text) => console.error(text));
      out(`Tools: http://127.0.0.1:${device.port}/mcp`);
      out(`Models: http://127.0.0.1:${device.port}/v1`);
      await untilStopped(() => device.close());
      return 0;
    }
    if (command === "remote" && verb === "token") {
      const pass = devicePass(dataDirectory());
      if (pass === undefined) { console.error("This device is not paired."); return 1; }
      out(pass);
      return 0;
    }
    if (command === "team" && verb !== undefined || command === "remote" && verb === "team" && first !== undefined) {
      const [action, input = "{}"] = command === "team" ? [verb!, first] : [first!, second];
      // "@file" reads the input from a file, as a set is too large to type.
      const value = JSON.parse(input.startsWith("@") ? readFileSync(input.slice(1), "utf8") : input) as unknown;
      if (command === "team") { out(await requestControl(TEAM_READS.includes(action as never) ? "team.read" : "team.change", TEAM_READS.includes(action as never) ? "query" : "commit", { action, input: value })); return 0; }
      const answer = await teamAction(dataDirectory(), action, value);
      if (answer.status === 200) { out(JSON.parse(answer.body)); return 0; }
      console.error(said(answer.body));
      return 1;
    }
    if (command === "devices" && (verb === undefined || verb === "list")) { out(await requestControl("devices.read", "query", {})); return 0; }
    if (command === "devices" && verb === "pair") {
      const name = flag(args, "name");
      const pairing = await requestControl("devices.pair", "commit", name === undefined ? {} : { name }) as { code: string; expiresAt: string };
      out(`Type this code on the other device: ${pairing.code}`);
      out(`It works once, until ${new Date(pairing.expiresAt).toLocaleTimeString()}.`);
      return 0;
    }
    if (command === "devices" && verb === "rename" && first !== undefined && second !== undefined) { out(await requestControl("devices.rename", "commit", { deviceId: first, name: args.slice(2).join(" ") })); return 0; }
    if (command === "devices" && verb === "remove" && first !== undefined) { out(await requestControl("devices.remove", "commit", { deviceId: first })); return 0; }
    if (command === "devices" && verb === "relay" && first !== undefined) { out(await requestControl("devices.relay", "commit", { url: first === "none" ? null : first })); return 0; }
    if (command === "sets" && (verb === undefined || verb === "list")) { out(await requestControl("sets.read", "query", {})); return 0; }
    if (command === "sets" && verb === "export" && first !== undefined) {
      const bundle = await requestControl("sets.export", "commit", { name: first });
      const file = flag(args, "out");
      if (file === undefined) out(bundle); else { writeFileSync(file, `${JSON.stringify(bundle)}\n`, { mode: 0o600 }); out(`Saved the set to ${file}.`); }
      return 0;
    }
    if (command === "sets" && (verb === "preview" || verb === "import") && first !== undefined) {
      const bundle = JSON.parse(readFileSync(first, "utf8")) as unknown;
      const plan = await requestControl("sets.preview", "query", { bundle }) as { planDigest: string };
      // The plan is shown first; nothing changes until the person runs the import again with --yes.
      if (verb === "preview" || !args.includes("--yes")) { out(plan); if (verb === "import") console.error("Nothing was imported. Read the plan, then run this again with --yes."); return 0; }
      // Each key is read from a file the person names, so it never shows in the list of running programs.
      const keys = Object.fromEntries(args.flatMap((word, at) => args[at - 1] === "--key-file" && word.includes("=") ? [[word.slice(0, word.indexOf("=")), readFileSync(word.slice(word.indexOf("=") + 1), "utf8").trim()]] : []));
      out(await requestControl("sets.import", "commit", { bundle, planDigest: plan.planDigest, ...(Object.keys(keys).length === 0 ? {} : { keys }) }));
      return 0;
    }
  } catch (error) {
    console.error(said(error));
    return 1;
  }
  console.error(usage[command] ?? usage.devices);
  return 2;
};
