#!/usr/bin/env node
/* Finds a real mark for every catalogue service that has none, and for the
   harnesses and labs Connect lists outside the catalogue. Nothing is drawn or
   guessed: a mark is the icon integrations.sh names for the service, or else
   the icon the service's own home page declares, or else nothing and the row
   keeps its two letters.

   Every download is untrusted. Its type is read off its bytes, its size is
   capped, an SVG is parsed against an allow list and written out again from
   the parse, and a PNG is decoded whole (see scripts/mark-checks.mjs). Only
   the registry's named icon or a file served from the service's own domain
   is taken. A file whose bytes several unrelated domains share is a host's
   default and is refused.

   Results land in apps/web/assets/marks as <domain>.svg or <domain>.png, each
   recorded in scripts/marks-manifest.json with where it came from and when.
   Catalogue rows gain their mark in apps/web/vendor/integrations.js.

   node scripts/fetch-marks.mjs [--registry saved-api.json] [--cache dir] */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { examine } from "./mark-checks.mjs";
import { catalogueAddress } from "../apps/web/src/data/catalogue-address.ts";
import { publicGet, readCapped } from "./public-fetch.mjs";

const root = new URL("..", import.meta.url).pathname;
const MARKS = join(root, "apps/web/assets/marks");
const VENDOR = join(root, "apps/web/vendor/integrations.js");
const MANIFEST = join(root, "scripts/marks-manifest.json");
const REGISTRY_URL = "https://integrations.sh/api.json";
const MAX_IMAGE = 200 * 1024;
const MAX_PAGE = 512 * 1024;
const TIMEOUT = 15_000;
const LANES = 8;
const MAX_PX = 128;
const UA = "Mozilla/5.0 (compatible; enclavis-connect-marks/1.0)";

/* Harnesses and labs Connect lists that the registry does not carry. Each
   domain is the vendor's own site, checked by hand. */
const EXTRA = [
  ["OpenClaw", "openclaw.ai"], ["Amp", "ampcode.com"], ["Continue", "continue.dev"], ["Aider", "aider.chat"],
  ["Goose", "goose-docs.ai"], ["Meta", "meta.com"], ["Reka AI", "reka.ai"],
  ["Liquid AI", "liquid.ai"], ["Ai2", "allenai.org"], ["Nous Research", "nousresearch.com"],
  ["Inception", "inceptionlabs.ai"], ["Upstage", "upstage.ai"], ["Aleph Alpha", "aleph-alpha.com"], ["TII", "tii.ae"],
  ["Baidu", "baidu.com"], ["ByteDance", "bytedance.com"], ["Tencent", "tencent.com"], ["StepFun", "stepfun.com"],
  ["01.AI", "01.ai"],
];

const arg = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const CACHE = arg("--cache") ?? join(homedir(), ".cache/enclavis-marks");
mkdirSync(join(CACHE, "raw"), { recursive: true });
const sha = (data) => createHash("sha256").update(data).digest("hex");

/* The registrable part of a host, close enough for a fixed list: two labels,
   or three under a country second level or a shared host. */
const SHARED = new Set(["github.io", "netlify.app", "vercel.app", "pages.dev", "workers.dev", "web.app", "herokuapp.com", "onrender.com", "fly.dev", "gitbook.io", "readthedocs.io", "notion.site"]);
const site = (host) => {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  const two = labels.slice(-2).join(".");
  const deep = SHARED.has(two) || /^(?:co|com|net|org|gov|ac|edu|or|ne|go|gob)\.[a-z]{2}$/.test(two);
  return labels.slice(deep ? -3 : -2).join(".");
};
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };

/* One GET, redirects followed by hand so every hop is checked, the body read
   up to a cap and cached by address. Each hop goes through publicGet, so an
   address that is not a public https host on port 443, or whose host resolves
   to anything but public addresses, is never asked. Nothing but the request
   line and a plain user agent leaves this machine. */
const get = async (url, { cap, allowed, page = false }) => {
  if (catalogueAddress(url) === undefined) return { url, error: "ENOTPUBLIC" };
  const key = join(CACHE, "raw", sha(url));
  if (existsSync(`${key}.json`)) {
    const meta = JSON.parse(readFileSync(`${key}.json`, "utf8"));
    return meta.error ? meta : { ...meta, body: readFileSync(key) };
  }
  let at = url;
  let outcome;
  try {
    for (let hop = 0; ; hop += 1) {
      const target = new URL(at);
      if (!allowed(target.hostname)) throw new Error(`off domain: ${target.hostname}`);
      const response = await publicGet(target.href, { headers: { "user-agent": UA, accept: page ? "text/html" : "image/svg+xml,image/png,*/*;q=0.5" }, timeout: TIMEOUT });
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.destroy();
        if (hop >= 5) throw new Error("too many redirects");
        at = new URL(response.headers.location, target).href;
        continue;
      }
      if (status < 200 || status >= 300) { response.destroy(); throw new Error(`status ${status}`); }
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        chunks.push(chunk);
        size += chunk.length;
        if (page && Buffer.concat(chunks).includes("</head>")) break;
        if (size > cap) { if (page) break; response.destroy(); throw new Error("too large"); }
      }
      response.destroy();
      outcome = { url: at, body: Buffer.concat(chunks).subarray(0, cap) };
      break;
    }
  } catch (error) {
    outcome = { url: at, error: String(error?.code ?? error?.cause?.code ?? error?.message ?? error) };
  }
  writeFileSync(`${key}.json`, JSON.stringify({ url: outcome.url, ...(outcome.error ? { error: outcome.error } : {}) }));
  if (outcome.body) writeFileSync(key, outcome.body);
  return outcome;
};

/* The icons a home page declares, best first: SVG, then PNG by declared
   size, then the conventional apple touch icon. Safari's mask icon is a one
   colour silhouette meant to be tinted, so it is not a logo here. */
const declared = (html, base) => {
  const head = html.split(/<\/head>/i)[0];
  const found = [];
  for (const tag of head.match(/<link\b[^>]*>/gi) ?? []) {
    const attr = (name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(1).find((v) => v !== undefined);
    const rel = (attr("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.some((r) => r === "icon" || r.startsWith("apple-touch-icon"))) continue;
    const href = attr("href");
    if (!href) continue;
    let url;
    try { url = new URL(href.replace(/&amp;/g, "&"), base).href; } catch { continue; }
    const type = (attr("type") ?? "").toLowerCase();
    const svg = type.includes("svg") || /\.svg(?:$|[?#])/i.test(url);
    const size = Math.max(0, ...(attr("sizes") ?? "").split(/\s+/).map((s) => Number.parseInt(s, 10) || 0));
    const touch = rel.some((r) => r.startsWith("apple-touch-icon"));
    found.push({ url, score: svg ? 10_000 : touch ? 1000 + (size || 180) : size || 16 });
  }
  found.sort((a, b) => b.score - a.score);
  return [...new Set([...found.map((f) => f.url), new URL("/apple-touch-icon.png", base).href])];
};

/* Every candidate for one item, in the order they are tried. */
const candidates = async (item) => {
  const out = item.named.map((url) => ({ url, from: "registry", allowed: (host) => host === hostOf(url) || site(host) === site(item.dom) }));
  const own = (host) => site(host) === site(item.dom);
  /* An API host often has no page of its own, so the home page of the
     domain it belongs to is tried after it. */
  const homes = [...new Set([item.dom, site(item.dom)])].flatMap((host) => [`https://${host}/`, ...(host.startsWith("www.") ? [] : [`https://www.${host}/`])]);
  let page;
  for (const home of homes) {
    page = await get(home, { cap: MAX_PAGE, allowed: own, page: true });
    if (!page.error) break;
  }
  if (page.error) return { out, miss: `home page: ${(await get(homes[0], { cap: MAX_PAGE, allowed: own, page: true })).error}` };
  for (const url of declared(page.body.toString("utf8"), page.url)) out.push({ url, from: "site", allowed: own });
  return { out };
};

const lanes = async (items, work) => {
  let next = 0;
  await Promise.all(Array.from({ length: LANES }, async () => { while (next < items.length) { const at = next++; await work(items[at], at); } }));
};

/* ---------------------------------------------------------------- run */
const registry = arg("--registry")
  ? JSON.parse(readFileSync(arg("--registry"), "utf8"))
  : await (async () => {
    const saved = join(CACHE, "api.json");
    if (!existsSync(saved)) writeFileSync(saved, await readCapped(await publicGet(REGISTRY_URL, { headers: { "user-agent": UA }, timeout: 60_000 }), 64 * 1024 * 1024));
    return JSON.parse(readFileSync(saved, "utf8"));
  })();
const { SERVICES } = await import(`${pathToFileURL(VENDOR).href}?at=${Date.now()}`);

const held = new Set(readdirSync(MARKS));
const fileFor = (dom) => [...held].find((file) => file.startsWith(`${dom}.`) && /^\.(svg|png|jpg|ico)$/.test(file.slice(dom.length)));

const byDomain = new Map();
const byName = new Map();
for (const surface of registry.data) {
  byDomain.set(surface.domain, [...(byDomain.get(surface.domain) ?? []), surface]);
  byName.set(surface.name.toLowerCase(), [...(byName.get(surface.name.toLowerCase()) ?? []), surface]);
}
const namedIcons = (name, dom) => [...new Set((byDomain.get(dom) ?? byName.get(name.toLowerCase()) ?? []).map((s) => s.icon).filter((icon) => typeof icon === "string" && icon.startsWith("https://")))];

const items = [
  ...SERVICES.filter((row) => !row[3]).map(([name, dom]) => ({ name, dom, group: "catalogue", named: namedIcons(name, dom) })),
  ...EXTRA.map(([name, dom]) => ({ name, dom, group: "extra", named: [] })),
].filter((item) => !fileFor(item.dom) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(item.dom));

/* Pass one tries each item's candidates in order and keeps every one that
   passes the checks, stopping at the first. A file whose bytes turn up for
   three or more unrelated sites is a host default; those items go round again
   without it, until no new default shows up. */
const misses = new Map();
const tried = new Map();
const pick = async (item, generic) => {
  const { out, miss } = tried.get(item) ?? await candidates(item);
  tried.set(item, { out, miss });
  const reasons = miss ? [miss] : [];
  for (const candidate of out) {
    const got = await get(candidate.url, { cap: MAX_IMAGE, allowed: candidate.allowed });
    if (got.error) { reasons.push(`${candidate.from}: ${got.error}`); continue; }
    const hash = sha(got.body);
    if (generic.has(hash)) { reasons.push(`${candidate.from}: shared default icon`); continue; }
    const seen = examine(got.body);
    if (seen.reason) { reasons.push(`${candidate.from}: ${seen.reason}`); continue; }
    return { ...seen, hash, url: candidate.url, from: candidate.from, body: got.body };
  }
  misses.set(item, reasons);
  return undefined;
};

const generic = new Set();
let chosen = new Map();
for (let round = 0; round < 4; round += 1) {
  const todo = round === 0 ? items : items.filter((item) => chosen.get(item) && generic.has(chosen.get(item).hash));
  await lanes(todo, async (item) => { misses.delete(item); chosen.set(item, await pick(item, generic)); });
  const sites = new Map();
  for (const [item, mark] of chosen) if (mark) sites.set(mark.hash, new Set([...(sites.get(mark.hash) ?? []), site(item.dom)]));
  const fresh = [...sites].filter(([hash, owners]) => owners.size >= 3 && !generic.has(hash)).map(([hash]) => hash);
  if (fresh.length === 0) break;
  for (const hash of fresh) generic.add(hash);
}

/* Write what was found. A PNG wider than it needs to be is brought down to
   128 pixels; an SVG has already been rewritten from its parse. */
const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : {};
const today = new Date().toISOString().slice(0, 10);
const added = [];
for (const item of items) {
  const mark = chosen.get(item);
  if (!mark) continue;
  const file = `${item.dom}.${mark.kind}`;
  const path = join(MARKS, file);
  if (mark.kind === "svg") writeFileSync(path, mark.svg);
  else {
    writeFileSync(path, mark.body);
    if (mark.side > MAX_PX) execFileSync("/usr/bin/sips", ["-Z", String(MAX_PX), path, "--out", path], { stdio: "ignore" });
  }
  held.add(file);
  manifest[file] = { name: item.name, source: mark.url, via: mark.from, fetched: today };
  added.push({ ...item, file });
}
writeFileSync(MANIFEST, `${JSON.stringify(Object.fromEntries(Object.entries(manifest).sort()), null, 2)}\n`);

/* Catalogue rows that had no mark now name theirs. Only those lines change. */
const text = readFileSync(VENDOR, "utf8");
const start = text.indexOf("export const SERVICES = [\n") + "export const SERVICES = [\n".length;
const end = text.lastIndexOf("];");
const lines = text.slice(start, end).replace(/\n$/, "").split("\n");
if (lines.length !== SERVICES.length) throw new Error("integrations.js no longer holds one row per line");
let marked = 0;
SERVICES.forEach((row, at) => {
  if (row[3]) { marked += 1; return; }
  const file = fileFor(row[1]);
  if (!file) return;
  marked += 1;
  const prefix = `  [${JSON.stringify(row[0])},${JSON.stringify(row[1])},[${row[2].join(", ")}],`;
  if (!lines[at].startsWith(prefix)) throw new Error(`row ${at} is not where it was expected`);
  const rest = lines[at].slice(prefix.length).replace(/^(?:0|null|"")/, "");
  lines[at] = `${prefix}${JSON.stringify(file)}${rest}`;
});
const head = text.slice(0, start).replace(/\d[\d,]* of them wear a mark of their own/, `${marked} of them wear a mark of their own`);
writeFileSync(VENDOR, `${head}${lines.join("\n")}\n${text.slice(end)}`);

const report = { added: added.length, catalogueMarked: marked, of: SERVICES.length, generic: generic.size, missing: [...misses].map(([item, reasons]) => ({ name: item.name, dom: item.dom, group: item.group, reasons })) };
writeFileSync(join(CACHE, "last-run.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(`added ${added.length} marks (${added.filter((a) => a.group === "extra").map((a) => a.file).join(", ") || "no extras"})`);
const missing = (group) => [...misses.keys()].filter((item) => item.group === group).length;
console.log(`${marked} of ${SERVICES.length} catalogue services wear a mark; ${missing("catalogue")} catalogue and ${missing("extra")} extra services still have none; see ${join(CACHE, "last-run.json")}`);
