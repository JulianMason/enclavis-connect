/* The one rule for an address that arrives from the public catalogue rather
   than from the owner's own typing. The catalogue is other people's data, so
   an address from it may only point at a public https host on the standard
   port: no user info, no template marks (as written or once decoded), no
   trailing dot, no special use name, no address on this Mac or on the local
   network. scripts/catalogue-addresses.mjs runs the same rule when it
   writes the list, and the app runs it again when a row is used. An address
   the owner types into the add sheet keeps the daemon's own rules, so a
   server on this Mac can still be added by hand. */
const MARKS = /[{}$<>\s"'`\\^|]/;
/* Once decoded, a %20 is a plain space in a file name, but a template mark or
   a control character is still what it was. */
const DECODED_MARKS = /[{}$<>\u0000-\u001f\u007f]/;
/* Names set aside for local, private, test or other special use (RFC 6761,
   6762, 7686, 8375 and their kin). Each is refused as itself and with any name
   under it. */
const SPECIAL_NAMES = ["local", "localhost", "internal", "lan", "home.arpa", "arpa", "test", "invalid", "example", "onion"];

export const hostOfAddress = (address: string): string | undefined => {
  try { return new URL(address).hostname.toLowerCase().replace(/\.$/, ""); } catch { return undefined; }
};

export const catalogueAddress = (address: string | null | undefined): string | undefined => {
  if (!address || address.length > 2048 || MARKS.test(address)) return undefined;
  /* A mark written as %7B is the same mark once the address is read, so the
     address is checked decoded too, and one that does not decode is refused. */
  try { if (DECODED_MARKS.test(decodeURIComponent(address))) return undefined; } catch { return undefined; }
  let url: URL;
  try { url = new URL(address); } catch { return undefined; }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return undefined;
  /* A name that ends on a dot is the same host spelled so that a plain
     ending test misses it, so it is refused rather than tidied. */
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".")) return undefined;
  /* The URL parser has already turned every spelling of an IPv4 address
     (hex, octal, a bare number) into dotted decimal, and keeps IPv6 in
     brackets, so these two tests catch every IP literal. */
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return undefined;
  if (!host.includes(".")) return undefined;
  if (SPECIAL_NAMES.some((name) => host === name || host.endsWith(`.${name}`))) return undefined;
  return address;
};

/** Whether an address lives at the service's own domain or under it. */
export const atOwnDomain = (host: string, domain: string): boolean => {
  const own = domain.toLowerCase().replace(/^www\./, "");
  return host === own || host.endsWith(`.${own}`);
};
