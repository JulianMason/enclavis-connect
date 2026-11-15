import { loopbackHost } from "../agents/adapters/local-address.js";
import { OutboundTransportError } from "../upstream/http-request.js";
import { literalAddressIsPublic } from "../upstream/public-address.js";

export type Route = { readonly refusal: string } | { readonly requireCheckedAddress?: true };

/**
 * How Connect may go on to an address a server named, from a call the owner
 * started at `start`: why it may not, or how the next call must connect.
 *
 * The same host is the owner's own choice and goes as it is, except from https
 * down to plain http. Any other host must be https, and the call connects only
 * to an address that is public when it connects. That holds wherever the call
 * started, so an API on the owner's own network cannot send a call on to
 * another machine there either. The start is never looked up again.
 */
export const onward = (start: URL, to: URL): Route => {
  if (to.host === start.host) return start.protocol === "https:" && to.protocol !== "https:" ? { refusal: "it drops https" } : {};
  if (to.protocol !== "https:") return { refusal: "it is not an https address" };
  return { requireCheckedAddress: true };
};
const notPublic = "it points at an address that is not public. Connect sends a call on to another host only when that host is public, even when the API runs on your own network";

/** Why a checked call did not go out, when the address check stopped it. */
export const addressRefusal = (error: unknown): string | undefined => {
  if (!(error instanceof OutboundTransportError) || error.refusal === undefined) return undefined;
  return error.refusal === "address_not_public" ? notPublic : "Connect cannot check this address through your proxy";
};

/**
 * A fetched API description names the server its calls go to, so the first
 * call there is a hop from the description's own address. Two loopback hosts
 * are both the owner's machine.
 */
export const serverRoute = (source: string, server: string): Route => {
  const start = new URL(source);
  const to = new URL(server);
  if (loopbackHost(start.hostname) && loopbackHost(to.hostname)) return {};
  const route = onward(start, to);
  return "requireCheckedAddress" in route && literalAddressIsPublic(to.hostname) === false ? { refusal: notPublic } : route;
};
export const serverRefused = (server: string, because: string): string => `This API description names ${new URL(server).host} as its server, and Connect will not call it because ${because}. Ask the API's owner for its https address, or add the description from the same host as the server.`;
