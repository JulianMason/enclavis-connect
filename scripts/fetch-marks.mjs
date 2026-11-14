#!/usr/bin/env node
/* Finds a real mark for every catalogue service that has none, and for the
   harnesses and labs Connect lists outside the catalogue. Nothing is drawn or
   guessed: a mark is the icon integrations.sh names for the service, or else
   the icon the service's own home page declares, or else nothing and the row
   keeps its two letters.

   Every download is untrusted. Its type is read off its bytes, its size is
   capped, an SVG is parsed against an allow list and written out again from
   the parse, and a PNG is measured from its header. Only the registry's named
   icon or a file served from the service's own domain is taken. A file whose
   bytes several unrelated domains share is a host's default and is refused.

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
   up to a cap and cached by address. Nothing but the request line and a
   plain user agent leaves this machine. */
const get = async (url, { cap, allowed, page = false }) => {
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
      if (target.protocol !== "https:" || target.username || target.password) throw new Error("not plain https");
      if (!allowed(target.hostname)) throw new Error(`off domain: ${target.hostname}`);
      const response = await fetch(target, { redirect: "manual", headers: { "user-agent": UA, accept: page ? "text/html" : "image/svg+xml,image/png,*/*;q=0.5" }, signal: AbortSignal.timeout(TIMEOUT) });
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        await response.body?.cancel();
        if (hop >= 5) throw new Error("too many redirects");
        at = new URL(response.headers.get("location"), target).href;
        continue;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`status ${response.status}`); }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        chunks.push(chunk);
        size += chunk.length;
        if (page && Buffer.concat(chunks).includes("</head>")) break;
        if (size > cap) { if (page) break; throw new Error("too large"); }
      }
      outcome = { url: at, body: Buffer.concat(chunks).subarray(0, cap) };
      break;
    }
  } catch (error) {
    outcome = { url: at, error: String(error?.cause?.code ?? error?.message ?? error) };
  }
  writeFileSync(`${key}.json`, JSON.stringify({ url: outcome.url, ...(outcome.error ? { error: outcome.error } : {}) }));
  if (outcome.body) writeFileSync(key, outcome.body);
  return outcome;
};

/* An SVG is parsed against an allow list and written out again from the
   parse, so nothing the list does not name survives: no script, no foreign
   object, no handler, no outside reference, no entity, no doctype. Anything
   the tokenizer cannot read cleanly is refused rather than repaired. A file
   drawn with text or a picture inside it is refused too, because the first
   is a letter tile and the second cannot be shown without its outside part. */
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const ELEMENTS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "symbol", "pattern", "style", "filter", "feGaussianBlur", "feOffset", "feColorMatrix", "feBlend", "feFlood", "feComposite", "feMerge", "feMergeNode", "feMorphology", "feDropShadow"]);
const DRAWN = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "use"]);
const REFUSED = new Set(["text", "tspan", "textPath", "image"]);
const ATTRIBUTES = new Set(["id", "class", "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "width", "height", "viewBox", "preserveAspectRatio", "version", "fill", "fill-rule", "fill-opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity", "transform", "points", "offset", "stop-color", "stop-opacity", "gradientUnits", "gradientTransform", "spreadMethod", "clip-path", "clip-rule", "clipPathUnits", "mask", "maskUnits", "maskContentUnits", "patternUnits", "patternContentUnits", "patternTransform", "style", "color", "display", "visibility", "filter", "filterUnits", "primitiveUnits", "color-interpolation-filters", "in", "in2", "result", "stdDeviation", "dx", "dy", "values", "type", "mode", "operator", "k1", "k2", "k3", "k4", "flood-color", "flood-opacity", "radius", "href", "xlink:href", "xmlns", "xmlns:xlink"]);
const LOCAL_URLS = /url\(\s*(?!['"]?#[\w.:-]+['"]?\s*\))/i;
const BAD_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i;
const safeStyle = (css) => !LOCAL_URLS.test(css) && !/@import|expression\s*\(|javascript:|\\|</i.test(css);
const TOKEN = /<!--[\s\S]*?-->|<\?([\s\S]*?)\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!([^>]*)>|<\/\s*([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)((?:\s+[^\s=/>"']+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;

const cleanSvg = (source) => {
  const roots = [];
  const stack = [];
  let dropping = 0;
  let declared = false;
  for (const m of source.replace(/^﻿/, "").matchAll(TOKEN)) {
    const [whole, pi, cdata, bang, close, open, attrs, selfClose, text, stray] = m;
    if (stray !== undefined) return { error: "cannot be parsed" };
    if (bang !== undefined) return { error: "doctype or entity" };
    if (pi !== undefined) {
      if (declared || roots.length || stack.length || !/^xml\s/.test(pi)) return { error: "processing instruction" };
      declared = true;
      continue;
    }
    if (whole.startsWith("<!--")) continue;
    const top = stack.at(-1);
    if (text !== undefined || cdata !== undefined) {
      const body = text ?? cdata;
      if (dropping || !top || top.name !== "style") continue;
      if ((cdata !== undefined && /[&<]/.test(body)) || (text !== undefined && BAD_ENTITY.test(body)) || !safeStyle(body)) return { error: "unsafe style" };
      top.text = `${top.text ?? ""}${body.replace(/\s+/g, " ")}`;
      continue;
    }
    if (close !== undefined) {
      if (!stack.length || stack.at(-1).name !== close) return { error: "tags do not match" };
      const node = stack.pop();
      if (node.dropped) dropping -= 1;
      continue;
    }
    if (REFUSED.has(open)) return { error: `draws with <${open}>` };
    const keep = !dropping && ELEMENTS.has(open) && !(roots.length === 0 && stack.length === 0 && open !== "svg");
    if (roots.length === 0 && stack.length === 0 && open !== "svg") return { error: "root is not svg" };
    if (roots.length && !stack.length) return { error: "more than one root" };
    const node = { name: open, attrs: [], children: [], dropped: !keep };
    if (keep) {
      for (const [, name, value] of attrs.matchAll(/\s+([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g).map((a) => [a[0], a[1], a[2] ?? a[3]])) {
        if (!ATTRIBUTES.has(name)) continue;
        if (BAD_ENTITY.test(value) || /[<]|javascript:/i.test(value)) return { error: "unsafe attribute" };
        if ((name === "href" || name === "xlink:href") && !/^#[\w.:-]+$/.test(value)) continue;
        if (name === "style" && !safeStyle(value)) continue;
        if (name !== "style" && LOCAL_URLS.test(value)) continue;
        if (name === "xmlns" || name === "xmlns:xlink") continue;
        node.attrs.push([name, value]);
      }
      (top ? top.children : roots).push(node);
    } else if (!top) roots.push(node);
    if (!keep) dropping += 1;
    if (selfClose) { if (!keep) dropping -= 1; } else stack.push(node);
  }
  if (stack.length || roots.length !== 1 || roots[0].dropped) return { error: "cannot be parsed" };
  const root = roots[0];
  const has = (name) => root.attrs.some(([n]) => n === name);
  if (!has("viewBox") && !(has("width") && has("height"))) return { error: "no size" };
  let drawn = 0;
  let xlink = false;
  const write = (node) => {
    if (DRAWN.has(node.name)) drawn += 1;
    if (node.attrs.some(([n]) => n === "xlink:href")) xlink = true;
    const attrs = node.attrs.map(([n, v]) => ` ${n}="${v.replace(/"/g, "&quot;").replace(/\s+/g, " ").trim()}"`).join("");
    const inner = node.name === "style" ? (node.text ?? "").trim() : node.children.map(write).join("");
    return inner ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs}/>`;
  };
  const body = write(root);
  if (!drawn) return { error: "nothing drawn" };
  return { text: body.replace(/^<svg/, `<svg xmlns="${SVG_NS}"${xlink ? ` xmlns:xlink="${XLINK_NS}"` : ""}`) };
};

/* What a download really is, read off its bytes. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const examine = (body) => {
  if (body.length >= 24 && body.subarray(0, 8).equals(PNG) && body.subarray(12, 16).toString("latin1") === "IHDR") {
    const width = body.readUInt32BE(16), height = body.readUInt32BE(20);
    const side = Math.min(width, height);
    if (side < 32) return { reason: "under 32 px" };
    if (Math.max(width, height) > side * 2) return { reason: "not a square icon" };
    return { kind: "png", side, rank: side >= 64 ? 1 : 2 };
  }
  const text = body.toString("utf8");
  if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/.test(text.replace(/^﻿/, ""))) {
    const svg = cleanSvg(text);
    return svg.error ? { reason: `svg: ${svg.error}` } : { kind: "svg", svg: svg.text, rank: 0 };
  }
  return { reason: "not svg or png" };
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
    if (!existsSync(saved)) writeFileSync(saved, Buffer.from(await (await fetch(REGISTRY_URL, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(60_000) })).arrayBuffer()));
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
