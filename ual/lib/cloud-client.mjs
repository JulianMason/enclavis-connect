// The Enclavis team cloud's own transport, as its server runs it: Node 24 with its global WebSocket
// and WebCrypto, no browser, and @enclavis/sealed-link-web from the built package.
//   node cloud-client.mjs key <dir>    makes the cloud's own X25519 pair, keeps it in <dir>/key.json,
//                                      and prints only the public half, for devices.pair_cloud.
//   node cloud-client.mjs call <dir> <actionId> <operation> <input json>
//                                      links with <dir>/material.json (what devices.pair_cloud answered)
//                                      and prints {status, body}, or {error, state} when the Mac refuses the link.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const built = fileURLToPath(new URL("../../packages/sealed-link-web/dist/index.js", import.meta.url));
const { controlAction, createLink, keyPairFrom, newKeyPair } = await import(built);
const [mode, dir, actionId, operation, input] = process.argv.slice(2);
const bytes = (text, encoding) => new Uint8Array(Buffer.from(text, encoding));

if (mode === "key") {
  const own = newKeyPair();
  writeFileSync(join(dir, "key.json"), JSON.stringify({ privateKey: Buffer.from(own.privateKey).toString("hex") }), { mode: 0o600 });
  console.log(JSON.stringify({ publicKey: Buffer.from(own.publicKey).toString("base64url") }));
} else if (mode === "call") {
  const { relay, route, macKey } = JSON.parse(readFileSync(join(dir, "material.json"), "utf8"));
  const own = keyPairFrom(bytes(JSON.parse(readFileSync(join(dir, "key.json"), "utf8")).privateKey, "hex"));
  const link = createLink({ relay, route, macKey: bytes(macKey, "base64url"), own });
  try {
    await link.connect();
    console.log(JSON.stringify(await controlAction(link, { actionId, operation, input: JSON.parse(input) })));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message, state: link.state }));
    process.exitCode = 3;
  } finally { link.close(); }
} else throw new Error("Use key or call.");
