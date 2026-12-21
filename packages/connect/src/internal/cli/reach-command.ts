import { readFileSync, writeFileSync } from "node:fs";
import { requestControl } from "../control/control-client.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { startRelay } from "../reach/relay.js";
import { adoptPairing, deviceKey, devicePass, pairDevice, runDevice, signInDevice, teamAction } from "../reach/remote-side.js";
import { followHandover, pullHandover, wipeHandover } from "../reach/sign-in-handover.js";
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
  if (text.includes("connect_window_required")) return "This needs the Connect window. On a headless Connect, run it again with --confirm to do it from here.";
  const found = /"message":"((?:[^"\\]|\\.)*)"/.exec(text);
  return found ? JSON.parse(`"${found[1]}"`) as string : text;
};

const usage: Record<string, string> = {
  relay: "Usage: enclavis-connect relay --port <number> [--host <address>] [--cert <file> --key <file>]",
  remote: "Usage: enclavis-connect remote pair --relay <wss address> --code <code> [--name <name>] | remote sso --team <team address> [--name <name>] | remote key | remote adopt <ComputerPairingV1 as JSON> | remote run [--port <number>] | remote handover | remote token | remote team <action> [input as JSON]",
  team: "Usage: enclavis-connect team <action> [input as JSON] | team sso [show] | team sso set --issuer <https address> --client-id <id> --secret-file <file> --domains <a.com,b.com> [--role member|admin] [--open-join] [--confirm] | team sso off [--confirm] | team sso invite <email> [--role member|admin] [--confirm] | team sso uninvite <email> [--confirm]",
  devices: "Usage: enclavis-connect devices list | pair [--name <name>] [--kind cloud] [--confirm] | phone on|off|cancel | phone awake on|off | phone pair [--name <name>] [--confirm] | phone confirm <six digits> [--confirm] | rename <device> <name> | reach <device> reads|full [--confirm] | remove <device> | relay <wss address | none>",
  "rotate-key": "Usage: enclavis-connect rotate-key harness <harness> <token id> [--overlap <minutes>] | rotate-key device <device> [--confirm] | rotate-key owner",
  sets: "Usage: enclavis-connect sets list | export <name> [--out <file>] | preview <file> | import <file> [--key-file <ref>=<file>]... [--yes]",
};

/** The relay, the device end, paired devices and shared sets, each in plain words. */
export const runReachCommand = async (command: string, args: readonly string[]): Promise<number> => {
  const [verb, first, second] = args.filter((word) => word !== "--confirm");
  // On a headless Connect, --confirm stands in for the window for a change that gives power.
  const confirmed = args.includes("--confirm");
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
      out("This device is paired with your Connect. Run enclavis-connect remote run to use it.");
      return 0;
    }
    if (command === "remote" && verb === "key") { out(JSON.stringify({ publicKey: deviceKey(dataDirectory()) })); return 0; }
    if (command === "remote" && verb === "adopt" && first !== undefined) {
      adoptPairing(dataDirectory(), first);
      out("This computer is paired with your Connect. Run enclavis-connect remote run to use it.");
      return 0;
    }
    if (command === "remote" && verb === "sso") {
      const team = flag(args, "team");
      if (team === undefined) { console.error(usage.remote); return 2; }
      await signInDevice(dataDirectory(), team, flag(args, "name"), (signIn) => { out("Open this address in your browser and sign in:"); out(signIn); });
      out("This device joined the team. Run enclavis-connect remote run to use it.");
      return 0;
    }
    if (command === "team" && verb === "sso") {
      // Who may join by sign in is the owner's choice in the Connect window; a headless Connect takes --confirm.
      const confirm = args.includes("--confirm");
      const change = (input: object): Promise<unknown> => requestControl("team.sso.change", "commit", input, undefined, undefined, confirm).catch((error: unknown) => {
        throw String(error).includes("connect_window_required") ? new Error("Who may join by single sign on is set in the Connect window on your Mac, or with --confirm on a headless Connect. Nothing changed.") : error;
      });
      if (first === undefined || first === "show") { out(await requestControl("team.sso.read", "query", {})); return 0; }
      if (first === "set") {
        const issuer = flag(args, "issuer"); const clientId = flag(args, "client-id"); const domains = flag(args, "domains"); const secretFile = flag(args, "secret-file");
        if (issuer === undefined || clientId === undefined || domains === undefined) { console.error(usage.team); return 2; }
        // The secret is read from a file, so it never shows in the list of running programs.
        out(await change({ op: "set", issuer, clientId, allowedDomains: domains.split(",").map((domain) => domain.trim()).filter(Boolean), defaultRole: flag(args, "role") ?? "member", openJoin: args.includes("--open-join"), ...secretFile === undefined ? {} : { secret: readFileSync(secretFile, "utf8").trim() } }));
        return 0;
      }
      if (first === "off") { out(await change({ op: "off" })); return 0; }
      if ((first === "invite" || first === "uninvite") && second !== undefined) { out(await change({ op: first, email: second, ...first === "invite" ? { role: flag(args, "role") ?? "member" } : {} })); return 0; }
      console.error(usage.team);
      return 2;
    }
    if (command === "remote" && verb === "run") {
      const device = await runDevice(dataDirectory(), Number(flag(args, "port") ?? 0), (text) => console.error(text), followHandover(dataDirectory(), (text) => console.error(text)), () => void wipeHandover(dataDirectory(), (text) => console.error(text)));
      out(`Tools: http://127.0.0.1:${device.port}/mcp`);
      out(`Models: http://127.0.0.1:${device.port}/v1`);
      await untilStopped(() => device.close());
      return 0;
    }
    // One pull of the sign ins the Mac hands this cloud computer, as remote run does by itself.
    if (command === "remote" && verb === "handover") {
      const device = await runDevice(dataDirectory(), 0, () => undefined);
      try { return await pullHandover(dataDirectory(), device.port, out) === undefined ? 1 : 0; } finally { await device.close(); }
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
      if (command === "team") { out(await requestControl(TEAM_READS.includes(action as never) ? "team.read" : "team.change", TEAM_READS.includes(action as never) ? "query" : "commit", { action, input: value }, undefined, undefined, confirmed)); return 0; }
      const answer = await teamAction(dataDirectory(), action, value);
      if (answer.status === 200) { out(JSON.parse(answer.body)); return 0; }
      console.error(said(answer.body));
      return 1;
    }
    if (command === "devices" && (verb === undefined || verb === "list")) { out(await requestControl("devices.read", "query", {})); return 0; }
    if (command === "devices" && verb === "pair") {
      const name = flag(args, "name");
      const kind = flag(args, "kind");
      const pairing = await requestControl("devices.pair", "commit", { ...(name === undefined ? {} : { name }), ...(kind === undefined ? {} : { kind }) }, undefined, undefined, confirmed) as { code: string; expiresAt: string };
      out(`Type this code on the other device: ${pairing.code}`);
      out(`It works once, until ${new Date(pairing.expiresAt).toLocaleTimeString()}.`);
      return 0;
    }
    if (command === "devices" && verb === "phone" && (first === "on" || first === "off" || first === "cancel")) { out(await requestControl("devices.phone", "commit", { op: first }, undefined, undefined, confirmed)); return 0; }
    if (command === "devices" && verb === "phone" && first === "awake" && (second === "on" || second === "off")) {
      await requestControl("devices.phone", "commit", { op: `awake-${second}` }, undefined, undefined, confirmed);
      out(second === "on" ? "While the phone remote is on and a phone is paired, this Mac stays awake on power." : "This Mac sleeps as usual, also while the phone remote is on.");
      return 0;
    }
    if (command === "devices" && verb === "phone" && first === "pair") {
      const name = flag(args, "name");
      const pairing = await requestControl("devices.phone", "commit", { op: "pair", ...(name === undefined ? {} : { name }) }, undefined, undefined, confirmed) as { link: string; expiresAt: string };
      out(`Open this link on the phone, or show it as a QR code: ${pairing.link}`);
      out(`It works once, until ${new Date(pairing.expiresAt).toLocaleTimeString()}. The phone then shows six digits: type them with devices phone confirm.`);
      return 0;
    }
    if (command === "devices" && verb === "phone" && first === "confirm" && second !== undefined) {
      const paired = await requestControl("devices.phone", "commit", { op: "confirm", code: second }, undefined, undefined, confirmed) as { deviceId: string };
      out(`The phone is paired as ${paired.deviceId}. It reaches the phone remote only.`);
      return 0;
    }
    if (command === "devices" && verb === "rename" && first !== undefined && second !== undefined) { out(await requestControl("devices.rename", "commit", { deviceId: first, name: args.slice(2).join(" ") })); return 0; }
    if (command === "devices" && verb === "reach" && first !== undefined && (second === "reads" || second === "full")) {
      try { await requestControl("devices.reach", "commit", { deviceId: first, reach: second }, undefined, undefined, confirmed); }
      catch (error) {
        if (String(error).includes("connect_window_required")) { console.error("Letting a device reach more is done in the Connect window on your Mac, or with --confirm on a headless Connect. Nothing changed."); return 1; }
        throw error;
      }
      out(second === "reads" ? "This device now reaches read tools only, from its next call." : "This device now reaches what any harness on its Toolkit may, without asking you, from its next call. You can turn its asks back on in Trust.");
      return 0;
    }
    if (command === "devices" && verb === "remove" && first !== undefined) { out(await requestControl("devices.remove", "commit", { deviceId: first })); return 0; }
    if (command === "devices" && verb === "relay" && first !== undefined) { out(await requestControl("devices.relay", "commit", { url: first === "none" ? null : first })); return 0; }
    // Each rotation says what it does to what is running now.
    if (command === "rotate-key" && verb === "harness" && first !== undefined && second !== undefined) {
      const overlap = flag(args, "overlap");
      const minutes = overlap === undefined ? 0 : Number(overlap);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 60) { console.error("The overlap is a whole number of minutes, from 0 to 60."); return 2; }
      let rotated: { token: string; oldEndsAt: string };
      try { rotated = await requestControl("tokens.change", "commit", { op: "rotate", agentId: first, tokenId: second, overlapMs: minutes * 60_000 }) as typeof rotated; }
      catch (error) {
        // A new token acts as that harness, so it is handed out only in the Connect window, never to whatever ran this command.
        if (String(error).includes("connect_window_required")) { console.error("A new token is shown only in the Connect window on your Mac. Rotate it there. Nothing changed."); return 1; }
        throw error;
      }
      out(rotated.token);
      console.error(minutes === 0 ? "The old token stopped working now. Calls that use it are refused from their next request." : `The old token works until ${new Date(rotated.oldEndsAt).toLocaleTimeString()}, then calls that use it are refused.`);
      return 0;
    }
    if (command === "rotate-key" && verb === "device" && first !== undefined) {
      const pairing = await requestControl("devices.rotate", "commit", { deviceId: first }, undefined, undefined, confirmed) as { code: string; expiresAt: string };
      out("The device's old key and pass stopped working now, and its open links were closed.");
      out(`On the device, run enclavis-connect remote pair with this code, then start remote run again: ${pairing.code}`);
      out(`It works once, until ${new Date(pairing.expiresAt).toLocaleTimeString()}. The device keeps its name, Toolkit and permissions.`);
      return 0;
    }
    if (command === "rotate-key" && verb === "owner") {
      const rotated = await requestControl("sets.rotate_owner", "commit", {}) as { owner: string; previous: string };
      out(`Sets you export from now on are signed with the key ${rotated.owner}, and carry a handover the key ${rotated.previous} signed.`);
      out("People who imported your sets before follow the change on their next import. Nothing running now changes.");
      return 0;
    }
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
      out(await requestControl("sets.import", "commit", { bundle, planDigest: plan.planDigest, ...(Object.keys(keys).length === 0 ? {} : { keys }) }, undefined, undefined, confirmed));
      return 0;
    }
  } catch (error) {
    // A desktop Connect pairs a phone in its window, where the QR code shows and the six digits are typed.
    const window = command === "devices" && verb === "phone" && String(error).includes("connect_window_required");
    console.error(window ? "Open Settings, Phone, Pair your phone in the Connect window. On a headless Connect, run it again with --confirm. Nothing changed." : said(error));
    return 1;
  }
  console.error(usage[command] ?? usage.devices);
  return 2;
};
