import { loopbackHost } from "../agents/adapters/local-address.js";
import { checkedAddressRefusal, OutboundTransportError, type OutboundRefusal } from "../upstream/http-request.js";
import { literalAddressIsPublic } from "../upstream/public-address.js";

export type Route = { readonly refusal: string } | { readonly requireCheckedAddress?: true | "when_direct" };

/**
 * How Connect may go on to an address a server named, from a call the owner
 * started at `start`: why it may not, or how the next call must connect.
 *
 * The same host is the owner's own choice, except from https down to plain
 * http. An address written as such, or a name for this machine, goes as it is.
 * Any other name is checked on every direct call, because its name server can
 * answer with another address after the owner added it. The source fetch has
 * no address check, so a call through the owner's proxy goes as that did.
 * Any other host must be https, and the call connects only to an address that
 * is public when it connects. That holds wherever the call started, so an API
 * on the owner's own network cannot send a call on to another machine there
 * either. The start is never looked up again.
 */
export const onward = (start: URL, to: URL): Route => {
  if (to.host === start.host) {
    if (start.protocol === "https:" && to.protocol !== "https:") return { refusal: "it drops https" };
    return literalAddressIsPublic(to.hostname) === undefined && !loopbackHost(to.hostname) ? { requireCheckedAddress: "when_direct" } : {};
  }
  if (to.protocol !== "https:") return { refusal: "it is not an https address" };
  return { requireCheckedAddress: true };
};
const notPublic = "it points at an address that is not public. Connect calls a server by name only at a public address, and calls another host only when that host is public, even when the API runs on your own network";
const because = (refusal: OutboundRefusal): string => refusal === "address_not_public" ? notPublic : "Connect cannot check this address through your proxy";

/** Why a checked call did not go out, when the address check stopped it. */
export const addressRefusal = (error: unknown): string | undefined =>
  error instanceof OutboundTransportError && error.refusal !== undefined ? because(error.refusal) : undefined;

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

/** The same route at list time, with a name resolved now by the call's own check. */
export const listedServerRoute = async (source: string, server: string): Promise<Route> => {
  const route = serverRoute(source, server);
  if (!("requireCheckedAddress" in route) || route.requireCheckedAddress === undefined) return route;
  const refusal = await checkedAddressRefusal(new URL(server), route.requireCheckedAddress);
  return refusal === undefined ? route : { refusal: because(refusal) };
};
export const serverRefused = (server: string, reason: string): string => `This API description names ${new URL(server).host} as its server, and Connect will not call it because ${reason}. Ask the API's owner for its https address. If the API runs on your own network, add the description from the server's own address, such as 192.168.1.20.`;
