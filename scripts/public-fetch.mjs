/* The one way the catalogue scripts reach the internet. Every address a
   script is handed comes from other people's data, so before each request,
   redirect hops included, the address must pass the app's own catalogue rule
   (apps/web/src/data/catalogue-address.ts: https on port 443, no user info, no
   IP literal, no local name). Then the host is resolved here, and if any
   address it resolves to is loopback, private, link local, shared carrier
   space, unique local or otherwise not public, nothing is sent. The connection
   goes to the address that was checked, so a second answer from the name
   server cannot swap it. Redirects are not followed here: a caller that
   follows one calls again with the next address, which is checked afresh. */
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";

import { catalogueAddress } from "../apps/web/src/data/catalogue-address.ts";

/* Separate lists, because a BlockList also tests an IPv4 address against
   IPv6 rules through its mapped form. */
const NOT_PUBLIC_V4 = new BlockList();
const GLOBAL_V6 = new BlockList();
const NOT_PUBLIC_V6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) NOT_PUBLIC_V4.addSubnet(address, prefix, "ipv4");
/* IPv6 is allowed only inside global unicast, 2000::/3, which leaves out in
   one rule every form that carries an IPv4 address (mapped, translated,
   compatible, NAT64), unique local, link local and multicast. Inside it,
   protocol assignments including Teredo, 6to4, and the documentation ranges
   are refused. */
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  NOT_PUBLIC_V6.addSubnet(address, prefix, "ipv6");
}

/* Some hosts refuse a request that names no client at all. */
const PLAIN_AGENT = "Mozilla/5.0 (compatible; enclavis-connect-catalogue/1.0)";

export const isPublicIp = (address, family) => family === 6
  ? GLOBAL_V6.check(address, "ipv6") && !NOT_PUBLIC_V6.check(address, "ipv6")
  : !NOT_PUBLIC_V4.check(address, "ipv4");

/* A resolver for the request that answers only with public addresses, and
   refuses the host outright if any of its addresses is not public. */
const publicLookup = (hostname, options, callback) => {
  lookup(hostname, { all: true, family: options?.family ?? 0 }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some((a) => !isPublicIp(a.address, a.family))) {
      return callback(Object.assign(new Error(`${hostname} resolves to an address that is not public`), { code: "ENOTPUBLIC" }));
    }
    return options?.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
};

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
