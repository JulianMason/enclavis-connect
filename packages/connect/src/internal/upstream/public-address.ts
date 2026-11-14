import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { BlockList, isIP } from "node:net";

/**
 * Which addresses are public, for any call Connect makes on someone else's
 * word: a catalogue script reaching a name from other people's data, or a
 * server sending a call on to another host.
 *
 * Loopback, private, link local, shared carrier space, unique local and every
 * other address that is not public is refused. The check runs where the name
 * is resolved, and the connection goes to the address that was checked, so a
 * second answer from the name server cannot swap it.
 *
 * This module imports nothing of Connect's, so the repository's scripts can
 * import it as it stands.
 */

/* Separate lists, because a BlockList also tests an IPv4 address against
   IPv6 rules through its mapped form. */
const NOT_PUBLIC_V4 = new BlockList();
const GLOBAL_V6 = new BlockList();
const NOT_PUBLIC_V6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC_V4.addSubnet(address, prefix, "ipv4");
/* IPv6 is allowed only inside global unicast, 2000::/3, which leaves out in
   one rule every form that carries an IPv4 address (mapped, translated,
   compatible, NAT64), unique local, link local and multicast. Inside it,
   protocol assignments including Teredo, 6to4, and the documentation ranges
   are refused. */
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  NOT_PUBLIC_V6.addSubnet(address, prefix, "ipv6");
}

export const isPublicIp = (address: string, family: number): boolean => family === 6
  ? GLOBAL_V6.check(address, "ipv6") && !NOT_PUBLIC_V6.check(address, "ipv6")
  : !NOT_PUBLIC_V4.check(address, "ipv4");

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A resolver for a request that answers only with public addresses, and
 *  refuses the host outright if any of its addresses is not public. */
export const publicLookup = (hostname: string, options: LookupOptions | undefined, callback: LookupCallback): void => {
  lookup(hostname, { all: true, family: options?.family ?? 0 }, (error, addresses) => {
    if (error) return callback(error, "");
    if (!addresses.length || addresses.some((found) => !isPublicIp(found.address, found.family))) {
      return callback(Object.assign(new Error(`${hostname} resolves to an address that is not public`), { code: "ENOTPUBLIC" }), "");
    }
    return options?.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

/** Whether every address a host name resolves to is public. Nothing when it does not resolve. */
export const hostIsPublic = (hostname: string): Promise<boolean | undefined> => {
  const host = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family !== 0) return Promise.resolve(isPublicIp(host, family));
  return new Promise((resolve) => {
    lookup(host, { all: true }, (error, addresses) => resolve(error || !addresses.length ? undefined : addresses.every((found) => isPublicIp(found.address, found.family))));
  });
};
