/*
 * A bare test harness until the phone screens are approved: make or use the passkey, pair, link,
 * and call the allow list. It shows plain text only.
 */
import { createLink, pairPhone, readInvite, relayOf, toBase64url, type PhoneLink, type PhonePasskey } from "./link-web.js";
import { createPasskey, recoverPasskey, type PhoneKeys } from "./passkey.js";
import { PasskeyMissing, phoneApi, PresenceRefused } from "./phone-api.js";

const root = document.getElementById("harness")!;
const out = document.createElement("pre");
out.id = "out";
const say = (line: string): void => { out.textContent = `${out.textContent ?? ""}${line}\n`; };
const button = (label: string, run: () => Promise<void>): void => {
  const pressed = document.createElement("button");
  pressed.textContent = label;
  pressed.onclick = () => void run().catch((error: Error) => say(`error: ${error.message}`));
  root.append(pressed);
};

// Another relay only for a page served on this machine, for tests; the real page always uses its own host.
const local = location.hostname === "127.0.0.1" || location.hostname === "localhost";
const relay = (local ? new URLSearchParams(location.search).get("relay") : null) ?? relayOf(location.host);
let keys: PhoneKeys | undefined;
let passkey: PhonePasskey | undefined;
let link: PhoneLink | undefined;
const shown = (made: PhoneKeys): void => { keys = made; say(`phone key ${toBase64url(made.own.publicKey)} route ${made.route}`); };

button("Make passkey", async () => {
  const invite = readInvite(location.hash);
  if (invite === undefined) throw new Error("Open the link from the QR code in Connect on your Mac.");
  const made = await createPasskey(invite, "Enclavis Connect phone");
  passkey = made.passkey;
  shown(made);
});
button("Use passkey", async () => shown(await recoverPasskey()));
button("Pair", async () => {
  const invite = readInvite(location.hash);
  if (invite === undefined || keys === undefined || passkey === undefined) throw new Error("Make the passkey from the QR link first.");
  const { deviceId } = await pairPhone(relay, invite, keys.own, passkey, "Phone", (code) => say(`check this code on your Mac: ${code}`));
  history.replaceState(null, "", location.pathname + location.search);
  say(`paired as ${deviceId}`);
});
button("Link", async () => {
  if (keys === undefined) throw new Error("Use the passkey first.");
  link?.close();
  link = createLink({ relay, route: keys.route, macKey: keys.macKey, own: keys.own }, (state) => say(`link ${state}`));
  say(`projects ${JSON.stringify(await phoneApi(link).projects()).slice(0, 400)}`);
});
// A waiting call to answer, as "invocationId continuationId".
const call = document.createElement("input");
call.id = "call";
root.append(call);
const answer = (decision: "approve" | "deny") => async (): Promise<void> => {
  if (link === undefined) throw new Error("Link first.");
  const [invocationId = "", continuationId = ""] = call.value.trim().split(/\s+/);
  try { say(`${decision} ${JSON.stringify(await phoneApi(link).resume({ invocationId, continuationId, decision })).slice(0, 300)}`); }
  catch (error) {
    if (error instanceof PresenceRefused) say(`${decision} presence refused`);
    else if (error instanceof PasskeyMissing) say(`${decision} passkey missing`);
    else throw error;
  }
};
button("Approve", answer("approve"));
button("Deny", answer("deny"));
root.append(out);

if (import.meta.env.PROD && "serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");
