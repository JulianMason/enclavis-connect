import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { Agent as InsecureAgent } from "node:http";
import { Agent as SecureAgent } from "node:https";
import { join } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";

/** The owner's proxy for outbound calls. It replaces HTTPS_PROXY, HTTP_PROXY and NO_PROXY when set. */
export interface OutboundProxySettingV1 { readonly proxy: string; readonly bypass?: string }
export interface OutboundProxyStatusV1 {
  readonly schema: "OutboundProxyStatusV1";
  readonly source: "setting" | "environment" | "none";
  readonly httpsProxy?: string;
  readonly httpProxy?: string;
  readonly bypass?: string;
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

/** A proxy address is an http or https origin with no path and no sign in details. */
export const parseOutboundProxySetting = (value: unknown): OutboundProxySettingV1 | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if (!Object.keys(item).every((key) => key === "proxy" || key === "bypass") || typeof item.proxy !== "string" || (item.bypass !== undefined && (typeof item.bypass !== "string" || item.bypass.length > 2048 || /[\r\n]/.test(item.bypass)))) return undefined;
  let address: URL;
  try { address = new URL(item.proxy); } catch { return undefined; }
  if ((address.protocol !== "http:" && address.protocol !== "https:") || address.username !== "" || address.password !== "" || (address.pathname !== "/" && address.pathname !== "") || address.search !== "" || address.hash !== "") return undefined;
  return { proxy: address.origin, ...(typeof item.bypass === "string" && item.bypass.trim().length > 0 ? { bypass: item.bypass.trim() } : {}) };
};

let setting: OutboundProxySettingV1 | undefined;
let loaded = false;
let agents: { readonly key: string; readonly http: InsecureAgent; readonly https: SecureAgent } | undefined;

const currentSetting = (): OutboundProxySettingV1 | undefined => {
  if (loaded) return setting;
  loaded = true;
  try { setting = existsSync(settingPath()) ? parseOutboundProxySetting(JSON.parse(readFileSync(settingPath(), "utf8"))) : undefined; } catch { setting = undefined; }
  return setting;
};

const proxyEnvironment = (): Readonly<Record<string, string>> | undefined => {
  const owned = currentSetting();
  if (owned !== undefined) return { HTTPS_PROXY: owned.proxy, HTTP_PROXY: owned.proxy, ...(owned.bypass === undefined ? {} : { NO_PROXY: owned.bypass }) };
  const https = environmentValue("HTTPS_PROXY");
  const http = environmentValue("HTTP_PROXY");
  if (https === undefined && http === undefined) return undefined;
  const bypass = environmentValue("NO_PROXY");
  return { ...(https === undefined ? {} : { HTTPS_PROXY: https }), ...(http === undefined ? {} : { HTTP_PROXY: http }), ...(bypass === undefined ? {} : { NO_PROXY: bypass }) };
};

/** The agent an outbound call uses, or undefined for a direct call. */
export const outboundAgent = (protocol: "http:" | "https:"): InsecureAgent | SecureAgent | undefined => {
  const environment = proxyEnvironment();
  if (environment === undefined) return undefined;
  const key = JSON.stringify(environment);
  if (agents?.key !== key) {
    agents?.http.destroy();
    agents?.https.destroy();
    agents = { key, http: new InsecureAgent({ proxyEnv: environment }), https: new SecureAgent({ proxyEnv: environment }) };
  }
  return protocol === "https:" ? agents.https : agents.http;
};

const withoutSignIn = (value: string): string => {
  try { const address = new URL(value); address.username = ""; address.password = ""; return address.origin; } catch { return "an address that is not valid"; }
};

export const outboundProxyStatus = (): OutboundProxyStatusV1 => {
  const owned = currentSetting();
  if (owned !== undefined) return { schema: "OutboundProxyStatusV1", source: "setting", httpsProxy: owned.proxy, httpProxy: owned.proxy, ...(owned.bypass === undefined ? {} : { bypass: owned.bypass }) };
  const environment = proxyEnvironment();
  if (environment === undefined) return { schema: "OutboundProxyStatusV1", source: "none" };
  return { schema: "OutboundProxyStatusV1", source: "environment", ...(environment.HTTPS_PROXY === undefined ? {} : { httpsProxy: withoutSignIn(environment.HTTPS_PROXY) }), ...(environment.HTTP_PROXY === undefined ? {} : { httpProxy: withoutSignIn(environment.HTTP_PROXY) }), ...(environment.NO_PROXY === undefined ? {} : { bypass: environment.NO_PROXY }) };
};

/** Saves or clears the owner's proxy. It applies to the next outbound call. */
export const setOutboundProxySetting = (value: OutboundProxySettingV1 | undefined): OutboundProxyStatusV1 => {
  const path = settingPath();
  if (value === undefined) { if (existsSync(path)) unlinkSync(path); }
  else writePrivateFile(dataDirectory(), "network.json", `${JSON.stringify(value)}\n`, 0o600);
  setting = value;
  loaded = true;
  return outboundProxyStatus();
};
