import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { Agent as InsecureAgent } from "node:http";
import { Agent as SecureAgent } from "node:https";
import { join } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { bypassed, proxyName, socksAgent } from "./socks-proxy.js";

/** The owner's proxy for outbound calls. It replaces HTTPS_PROXY, HTTP_PROXY, ALL_PROXY and NO_PROXY when set. */
export interface OutboundProxySettingV1 { readonly proxy: string; readonly bypass?: string }
/** A model connection that names its own proxy, or "direct" to skip the owner's. */
export interface ConnectionProxyStatusV1 { readonly connectionId: string; readonly label: string; readonly proxy: string }
export interface OutboundProxyStatusV1 {
  readonly schema: "OutboundProxyStatusV1";
  readonly source: "setting" | "environment" | "none";
  readonly httpsProxy?: string;
  readonly httpProxy?: string;
  readonly bypass?: string;
  /** Connections that use their own proxy instead of the one above. */
  readonly connections?: readonly ConnectionProxyStatusV1[];
  /** The port harnesses reach Connect at from the next start. Read and set through the same network action. */
  readonly harnessPort?: number;
  /** The control socket scripts on this Mac call; its API document is GET /v1/control/openapi.json on it. */
  readonly controlSocket?: string;
}

const settingPath = (): string => join(dataDirectory(), "network.json");
const environmentValue = (name: string): string | undefined => {
  const value = process.env[name] ?? process.env[name.toLowerCase()];
  return value === undefined || value.trim().length === 0 ? undefined : value.trim();
};

/**
 * An http, https, socks5 or socks5h proxy with no path and no sign in details,
 * written back as scheme, host and port. A socks5h proxy looks up the name
 * itself; a socks5 proxy is given the address Connect looked up.
 */
export const parseProxyAddress = (value: string): string | undefined => {
  let address: URL;
  try { address = new URL(value); } catch { return undefined; }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(address.protocol) || address.hostname === "" || address.username !== "" || address.password !== "" || (address.pathname !== "/" && address.pathname !== "") || address.search !== "" || address.hash !== "") return undefined;
  return proxyName(address);
};

/** A connection's own proxy: "direct", or a proxy address as above. */
export const parseConnectionProxy = (value: string): string | undefined => value === "direct" ? value : parseProxyAddress(value);

export const parseOutboundProxySetting = (value: unknown): OutboundProxySettingV1 | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (!Object.keys(item).every((key) => key === "proxy" || key === "bypass") || typeof item.proxy !== "string" || (item.bypass !== undefined && (typeof item.bypass !== "string" || item.bypass.length > 2048 || /[\r\n]/.test(item.bypass)))) return undefined;
  const proxy = parseProxyAddress(item.proxy);
  if (proxy === undefined) return undefined;
  return { proxy, ...(typeof item.bypass === "string" && item.bypass.trim().length > 0 ? { bypass: item.bypass.trim() } : {}) };
};

let setting: OutboundProxySettingV1 | undefined;
let loaded = false;
// ponytail: an agent stays cached after a connection stops naming its proxy, until the owner's setting changes or Connect restarts.
const agents = new Map<string, InsecureAgent | SecureAgent>();

const currentSetting = (): OutboundProxySettingV1 | undefined => {
  if (loaded) return setting;
  loaded = true;
  try { setting = existsSync(settingPath()) ? parseOutboundProxySetting(JSON.parse(readFileSync(settingPath(), "utf8"))) : undefined; } catch { setting = undefined; }
  return setting;
};

/** The proxy one call goes through: the connection's own, else the owner's setting, else the environment. */
const route = (protocol: "http:" | "https:", choice?: string): OutboundProxySettingV1 | undefined => {
  if (choice === "direct") return undefined;
  if (choice !== undefined) return { proxy: choice };
  const owned = currentSetting();
  if (owned !== undefined) return owned;
  const proxy = environmentValue(protocol === "https:" ? "HTTPS_PROXY" : "HTTP_PROXY") ?? environmentValue("ALL_PROXY");
  const bypass = environmentValue("NO_PROXY");
  return proxy === undefined ? undefined : { proxy, ...(bypass === undefined ? {} : { bypass }) };
};

const build = (protocol: "http:" | "https:", { proxy, bypass }: OutboundProxySettingV1): InsecureAgent | SecureAgent => {
  let address: URL | undefined;
  try { address = new URL(proxy); } catch { address = undefined; }
  if (address?.protocol === "socks5:" || address?.protocol === "socks5h:") return socksAgent(address, protocol === "https:", bypass);
  const proxyEnv = { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ...(bypass === undefined ? {} : { NO_PROXY: bypass }) };
  return protocol === "https:" ? new SecureAgent({ proxyEnv }) : new InsecureAgent({ proxyEnv });
};

/** The agent an outbound call uses, or undefined for a direct call. `choice` is the connection's own proxy, if it names one. */
export const outboundAgent = (protocol: "http:" | "https:", choice?: string): InsecureAgent | SecureAgent | undefined => {
  const chosen = route(protocol, choice);
  if (chosen === undefined) return undefined;
  const key = `${protocol} ${chosen.proxy} ${chosen.bypass ?? ""}`;
  const known = agents.get(key);
  if (known !== undefined) return known;
  const agent = build(protocol, chosen);
  agents.set(key, agent);
  return agent;
};

const withoutSignIn = (value: string): string => {
  try { return proxyName(new URL(value)); } catch { return "an address that is not valid"; }
};

/** The proxy a call to this host goes through, without sign in details, or undefined when it goes direct. */
export const outboundProxyName = (protocol: "http:" | "https:", hostname: string, port: number, choice?: string): string | undefined => {
  const chosen = route(protocol, choice);
  return chosen === undefined || bypassed(chosen.bypass, hostname, port) ? undefined : withoutSignIn(chosen.proxy);
};

export const outboundProxyStatus = (): OutboundProxyStatusV1 => {
  const owned = currentSetting();
  if (owned !== undefined) return { schema: "OutboundProxyStatusV1", source: "setting", httpsProxy: owned.proxy, httpProxy: owned.proxy, ...(owned.bypass === undefined ? {} : { bypass: owned.bypass }) };
  const https = route("https:");
  const http = route("http:");
  if (https === undefined && http === undefined) return { schema: "OutboundProxyStatusV1", source: "none" };
  const bypass = (https ?? http)?.bypass;
  return { schema: "OutboundProxyStatusV1", source: "environment", ...(https === undefined ? {} : { httpsProxy: withoutSignIn(https.proxy) }), ...(http === undefined ? {} : { httpProxy: withoutSignIn(http.proxy) }), ...(bypass === undefined ? {} : { bypass }) };
};

/** Saves or clears the owner's proxy. It applies to the next outbound call. */
export const setOutboundProxySetting = (value: OutboundProxySettingV1 | undefined): OutboundProxyStatusV1 => {
  const path = settingPath();
  if (value === undefined) { if (existsSync(path)) unlinkSync(path); }
  else writePrivateFile(dataDirectory(), "network.json", `${JSON.stringify(value)}\n`, 0o600);
  setting = value;
  loaded = true;
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
  return outboundProxyStatus();
};
