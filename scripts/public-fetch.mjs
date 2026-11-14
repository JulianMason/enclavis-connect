/* The one way the catalogue scripts reach the internet. Every address a
   script is handed comes from other people's data, so before each request,
   redirect hops included, the address must pass the app's own catalogue rule
   (apps/web/src/data/catalogue-address.ts: https on port 443, no user info, no
   IP literal, no local name). Then the host is resolved through Connect's own
   public address rule (packages/connect/src/internal/upstream/public-address.ts),
   and if any address it resolves to is not public, nothing is sent. The
   connection goes to the address that was checked, so a second answer from the
   name server cannot swap it. Redirects are not followed here: a caller that
   follows one calls again with the next address, which is checked afresh. */
import { request } from "node:https";

import { catalogueAddress } from "../apps/web/src/data/catalogue-address.ts";
import { publicLookup } from "../packages/connect/src/internal/upstream/public-address.ts";

/* Some hosts refuse a request that names no client at all. */
const PLAIN_AGENT = "Mozilla/5.0 (compatible; enclavis-connect-catalogue/1.0)";

/** One GET of a public address. Resolves with the response, whatever its
 *  status, and refuses before any byte is sent when the address or any
 *  address its host resolves to is not public. */
export const publicGet = (address, { headers = {}, timeout = 15_000 } = {}) => new Promise((resolve, reject) => {
  if (catalogueAddress(address) === undefined) {
    reject(Object.assign(new Error("not a public https address"), { code: "ENOTPUBLIC" }));
    return;
  }
  const req = request(address, { method: "GET", headers: { "user-agent": PLAIN_AGENT, ...headers }, lookup: publicLookup, agent: false, timeout }, resolve);
  req.on("timeout", () => req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
  req.on("error", reject);
  req.end();
});

/** The whole body of a response, refusing one larger than `cap` bytes. */
export const readCapped = async (response, cap) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > cap) { response.destroy(); throw new Error("too large"); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
