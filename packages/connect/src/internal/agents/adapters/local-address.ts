/**
 * One question, asked the same way for every agent: does this address reach
 * this machine and nothing else.
 *
 * It is asked where the address Connect served on is no longer known, so the
 * question cannot be "is this Connect". A detach has no live surface to compare
 * against, and the address is not kept anywhere a detach can read it. What is
 * left is the weaker question, and every caller must claim only that much.
 *
 * Both agents ask it, so it is written once. Two copies of a host list drift,
 * and the drift is silent: one adapter learns a spelling and the other keeps
 * calling the same file clean.
 */

/**
 * Whether an address reaches this machine.
 *
 * Only `http` and `https` are read. Those are the two schemes an agent will
 * actually call, and they are also the two the URL parser canonicalizes: it
 * lowercases the host and folds every legal spelling of an IPv4 address into
 * one dotted quad. Give it any other scheme and it hands the host back
 * untouched, so `foo://127.999.999.999` survives as written. An address the
 * agent cannot call is not an address on this machine.
 */
export const addressOnThisMachine = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try {
    const address = new URL(value);
    return (address.protocol === "http:" || address.protocol === "https:") && loopbackHost(address.hostname);
  } catch { return false; }
};

/**
 * The hosts that can only mean this machine. A name that resolves elsewhere is
 * not one of them.
 *
 * The whole 127.0.0.0/8 block is loopback, not 127.0.0.1 alone, so each octet
 * is read and range checked here rather than trusted to the parser. A trailing
 * dot writes the same name absolutely, so `localhost.` is `localhost`, and the
 * parser keeps that dot. IPv6 arrives in brackets, either as the loopback
 * address itself or as an IPv4 address mapped into IPv6 and written in
 * hexadecimal, where `::ffff:127.0.0.1` becomes `::ffff:7f00:1`, and the whole
 * mapped block is `::ffff:7f00:0/104`.
 *
 * The unspecified address counts too. `0.0.0.0` means "no address" when you
 * bind, but when you connect to it the system sends the request to this
 * machine, and it arrives at a service bound to loopback alone. `::` does the
 * same for a service bound to `::1`. Measured on macOS, both ways round: a
 * listener on 127.0.0.1 answers a request to 0.0.0.0, and a listener on ::1
 * answers a request to ::. Neither answers the other family, and neither
 * answers `::ffff:0:0`, so that spelling is left out.
 */
export const loopbackHost = (hostname: string): boolean => {
  const name = (hostname.endsWith(".") ? hostname.slice(0, -1) : hostname).toLowerCase();
  const host = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  if (host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0") return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host)) return true;
  const quad = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return quad !== null && quad.slice(1).every((octet) => Number(octet) <= 255);
};
