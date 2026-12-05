import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CONNECT_CSS, KIT_CORE, firstInHead } from "../control/built-tool-screen-kit.js";

/*
 * A built tool's screen as an MCP App (io.modelcontextprotocol/ui, stable
 * 2026-01-26): one self-contained HTML document at ui://built-tools/<tool>
 * that a host which shows apps renders in its own sandbox. Its scripts and
 * styles from ui/ are inlined, since the host gives it no origin to load
 * them from. It carries no session, address or key: connect.call becomes a
 * tools/call through the host, which reaches the tool by the same path as
 * any listed call, approval and ledger included; connect.query,
 * connect.kv and connect.events become a call of screen_data, which reads only this tool's data: the host says
 * nothing of which screen called, so each read of the document carries a pass Connect signs for
 * this harness, this tool and a day, and screen_data reads the tool the pass names. The content security
 * policy names no domain, so the host's default keeps it off every network.
 */
export const appMimeType = "text/html;profile=mcp-app";
export const appUri = (name: string): string => `ui://built-tools/${name}`;
export const appNameOf = (uri: string): string | undefined => /^ui:\/\/built-tools\/([a-z][a-z0-9_]{0,62})$/.exec(uri)?.[1];
export const appMeta = { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, prefersBorder: true } };

/* A screen's pass: its tool, until when, and a signature over the harness too, with a key that lives
   as long as this Connect does. It names no key, address, port or socket; a pass from another harness,
   past its day or from before a restart reads nothing, and the host reads the document again. */
const passKey = randomBytes(32);
const passLifetimeMs = 24 * 60 * 60_000;
const passSignature = (attachmentId: string, name: string, until: string): Buffer =>
  createHmac("sha256", passKey).update(`${attachmentId}\0${name}\0${until}`).digest();
export const screenPass = (attachmentId: string, name: string, now = Date.now()): string => {
  const until = String(now + passLifetimeMs);
  return `${name}.${until}.${passSignature(attachmentId, name, until).toString("base64url")}`;
};
/** The tool a pass lets this harness's screen read now, or undefined. */
export const passTool = (attachmentId: string, pass: unknown, now = Date.now()): string | undefined => {
  const [name, until, signature, extra] = typeof pass === "string" ? pass.split(".") : [];
  if (name === undefined || until === undefined || signature === undefined || extra !== undefined || !/^[a-z][a-z0-9_]{0,62}$/.test(name) || !/^[0-9]{1,16}$/.test(until) || Number(until) <= now) return undefined;
  const given = Buffer.from(signature, "base64url");
  const expected = passSignature(attachmentId, name, until);
  return given.length === expected.length && timingSafeEqual(given, expected) ? name : undefined;
};

/** Whether a client said it shows apps: in initialize capabilities, or per request as revision 2026-07-28 sends them. */
export const showsApps = (params: Record<string, unknown>): boolean => {
  const meta = params._meta as Record<string, { extensions?: Record<string, { mimeTypes?: unknown }> }> | undefined;
  const ui = ((params.capabilities as { extensions?: Record<string, { mimeTypes?: unknown }> } | undefined) ?? meta?.["io.modelcontextprotocol/clientCapabilities"])?.extensions?.["io.modelcontextprotocol/ui"];
  return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(appMimeType);
};

/* connect.js for a host: the same window.connect, spoken as MCP App messages to the host. MCP Apps
   has no push from a server to an app, so live, watch and on hear a change when the host passes on
   a tool result and after each call the screen makes. */
const shim = (name: string, path: string, pass: string): string => `(() => {
  if (window.connect !== undefined) return;
  const theme = (value) => { if (value === "light" || value === "dark") document.documentElement.dataset.theme = value; };
  const waiting = new Map(); const results = new Set(); let next = 1;
  const send = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const ask = (method, params) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { resolve, reject }); send({ id, method, params }); });
  addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== parent || message === null || typeof message !== "object" || message.jsonrpc !== "2.0") return;
    if (message.method === undefined) { const asked = waiting.get(message.id); if (asked === undefined) return; waiting.delete(message.id); if (message.error) asked.reject(new Error(message.error.message || "The host refused this.")); else asked.resolve(message.result); return; }
    if (message.method === "ui/resource-teardown" || message.method === "ping") send({ id: message.id, result: {} });
    if (message.method === "ui/notifications/host-context-changed") theme(message.params?.theme);
    if (message.method === "ui/notifications/tool-result") for (const fn of results) fn();
  });
  const ready = ask("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: ${JSON.stringify(name)}, version: "1" }, appCapabilities: {} })
    .then((result) => { theme(result?.hostContext?.theme); send({ method: "ui/notifications/initialized", params: {} }); });
  (${KIT_CORE})({
    call: async (input, step) => {
      await ready;
      const ran = await ask("tools/call", { name: step === undefined ? ${JSON.stringify(path)} : ${JSON.stringify(path)} + "." + step, arguments: input });
      if (ran?.isError) throw new Error(ran.structuredContent?.message || ran.content?.[0]?.text || "The run did not finish.");
      return ran?.structuredContent?.output;
    },
    read: async (asked) => {
      await ready;
      const ran = await ask("tools/call", { name: "screen_data", arguments: { ...asked, pass: ${JSON.stringify(pass)} } });
      if (ran?.isError) throw new Error(ran.content?.[0]?.text || "Connect could not read this tool's data.");
      return ran?.structuredContent;
    },
    listen: (fn) => { results.add(fn); },
  });
})();`;

const fileAt = (files: Readonly<Record<string, string>>, reference: string): string | undefined => {
  const path = reference.split(/[?#]/)[0]!.replace(/^(\.\/|\/)+/, "");
  return path.split("/").includes("..") ? undefined : files[`ui/${path}`];
};

/** ui/index.html with its own scripts and styles inlined and Connect's kit first in its head. */
export const appDocument = (name: string, path: string, files: Readonly<Record<string, string>>, pass: string): string => {
  const inlined = (files["ui/index.html"] ?? "")
    .replace(/<script\b([^>]*?)\s+src=["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (tag, before: string, src: string, after: string) => {
      const text = fileAt(files, src);
      return text === undefined ? tag : `<script${before}${after}>${text.replace(/<\/script/gi, "<\\/script")}</script>`;
    })
    .replace(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi, (tag) => {
      const href = /\bhref=["']([^"']+)["']/i.exec(tag)?.[1];
      const text = href === undefined ? undefined : fileAt(files, href);
      return text === undefined ? tag : `<style>${text.replace(/<\/style/gi, "<\\/style")}</style>`;
    });
  return firstInHead(inlined, `<style>${CONNECT_CSS}</style><script>${shim(name, path, pass)}</script>`);
};
