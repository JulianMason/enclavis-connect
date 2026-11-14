#!/usr/bin/env node
/* Carries each catalogue service's own words from integrations.sh into
   apps/web/vendor/integrations.js: its display name and the line it writes
   about itself, both in the registry's own letter case, and the name the
   registry gives the one address the row opens. Run it after
   scripts/catalogue-addresses.mjs, which writes that address bare.

   The first snapshot lowered every line and cut it at 76 characters, and named
   most services from their domain, so a row read "Legalzoom" and "into
   claude". This puts back what the registry publishes.

   A name built from the domain gives way to the registry's display name when
   that name is plainly the same service: the same letters with their own case
   and spaces, a name that holds the squashed domain word, or a domain word
   that holds the name's first word. A hyphenated host word, such as a
   preview address, is no name at all, so any display name beats it. A domain word that is already a whole
   word of the display name stays, so Microsoft does not become Microsoft
   Learn. A name the app names anywhere in its own source stays too, because
   that is how a hand written entry finds its row.

   A line loses any markup the registry left in it, and a line that opens on
   a plain word such as "the" has that letter raised; a brand written in lower
   case keeps it. A line keeps whole sentences up to about 220 characters. A first sentence
   longer than that is cut at a word and ends on an ellipsis. A line that
   opens on a date stamp, or that the registry cut short (ending on "e.g." or
   a comma, with no whole sentence before it), is dropped, and the app writes
   a plain line from how the service speaks and where it lives.

   The address a row opens is often one product of a larger brand: the
   Microsoft row opens Microsoft Learn. The registry names an MCP server for
   the product it serves, and where that name is a fit one and not the row's
   own, the address carries it, so a connection added from the row is named
   for what it reaches. An OpenAPI or GraphQL address is named from its spec's
   title, such as "API v1" or "Endpoints", which names no product, so it
   carries none.

   node scripts/catalogue-words.mjs [path to a saved api.json] */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { publicGet, readCapped } from "./public-fetch.mjs";

const vendorPath = new URL("../apps/web/vendor/integrations.js", import.meta.url);
const sourceDir = new URL("../apps/web/src/", import.meta.url).pathname;
const registryUrl = "https://integrations.sh/api.json";

const registry = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], "utf8"))
  : JSON.parse(await readCapped(await publicGet(registryUrl, { timeout: 30_000 }), 64 * 1024 * 1024));
const { SERVICES } = await import(`${vendorPath.href}?at=${Date.now()}`);

const byDomain = new Map();
const byName = new Map();
const byAddress = new Map();
for (const surface of registry.data) {
  byAddress.set(surface.connectUrl, [...(byAddress.get(surface.connectUrl) ?? []), surface]);
  byDomain.set(surface.domain, [...(byDomain.get(surface.domain) ?? []), surface]);
  const name = surface.name.toLowerCase();
  byName.set(name, [...(byName.get(name) ?? []), surface]);
}

/* Every string the app writes in its own source, so a row it names by hand
   keeps the name it is found by. */
const named = new Set();
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      for (const [, text] of readFileSync(path, "utf8").matchAll(/"((?:[^"\\\n]|\\.)+)"/g)) named.add(text);
    }
  }
};
walk(sourceDir);

const squash = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
const label = (domain) => domain.replace(/^www\./, "").split(".")[0];
const builtFromDomain = (name, domain) => {
  const word = label(domain);
  return name === word.toUpperCase() || name === word.charAt(0).toUpperCase() + word.slice(1);
};
const fitName = (name) => name.length <= 40 && !/[a-z0-9-]\.[a-z]{2,}\b/i.test(name) && !/\s[–—-]\s/.test(name);
/* A lower case word such as "clickup20" is the registry's file name, not a name. */
const SLUG = /^[a-z0-9-]+$/;
const sameService = (current, display) => {
  const mine = squash(current);
  const words = display.split(/\s+/).map(squash).filter(Boolean);
  if (squash(display) === mine) return true;
  if (words.includes(mine)) return false;
  if (squash(display).includes(mine)) return true;
  const first = words[0] ?? "";
  return first.length >= 4 && mine.includes(first);
};

const ABBREVIATIONS = new Set(["e.g", "i.e", "etc", "vs", "inc", "ltd", "co", "corp", "mr", "dr", "st", "no", "approx"]);
const HANGS = /\s+(?:and|or|to|the|a|an|of|in|on|for|with|from|by|as|at|that|which|you|your|so|but|it|its|is|are|be|can|will|into|via|per|if|when|this|these|those)$/i;
const DATED = /^(?:last\s+(?:modified|updated)|updated\b|generated\b|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})/i;
const CAP = 220;

const sentenceEnds = (text) => {
  const ends = [];
  for (const match of text.matchAll(/[.!?](?=["”’)]?(?:\s|$))/g)) {
    const before = text.slice(0, match.index).match(/(\S+)$/)?.[1] ?? "";
    const word = before.toLowerCase().replace(/^[("“]+/, "");
    if (match[0] === "." && (ABBREVIATIONS.has(word) || /^[a-z]$/i.test(word) || /^(?:[a-z]\.)+[a-z]$/i.test(word))) continue;
    ends.push(match.index + 1);
  }
  return ends;
};

/** The registry's own line, tidied for one row, or "" when it is junk. */
const lineOf = (description) => {
  const text = String(description ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim()
    .replace(/^(?:the|a|an|this|these|our|your)\b/, (word) => word.charAt(0).toUpperCase() + word.slice(1));
  if (text.length < 12 || DATED.test(text)) return "";
  const ends = sentenceEnds(text);
  const whole = ends.filter((end) => end <= CAP).at(-1);
  if (whole !== undefined && whole >= 20) return text.slice(0, whole).trim();
  if (text.length <= CAP) {
    if (/(?:\be\.g|\bi\.e|\betc)\.?$|[,;:–—-]$/i.test(text)) return "";
    return /[.!?]["”’)]?$/.test(text) ? text : `${text}.`;
  }
  let cut = text.slice(0, CAP).replace(/\s+\S*$/, "");
  while (HANGS.test(cut)) cut = cut.replace(HANGS, "");
  cut = cut.replace(/[\s.,;:–—-]+$/, "");
  return cut.length < 20 ? "" : `${cut}…`;
};

const taken = new Set(SERVICES.map(([name]) => name));
let renamed = 0;
let fromDomain = 0;
let lined = 0;
let doorsNamed = 0;
let ownWord = 0;
const rows = SERVICES.map(([name, domain, counts, mark, hint, aisle, door]) => {
  const surfaces = byDomain.get(domain) ?? byName.get(name.toLowerCase()) ?? [];
  let next = name;
  if (builtFromDomain(name, domain) && !named.has(name)) {
    const tally = new Map();
    for (const s of surfaces) {
      const display = s.name.trim();
      if (fitName(display) && (label(domain).includes("-") || sameService(name, display))) tally.set(display, (tally.get(display) ?? 0) + 1);
    }
    let pick = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
    /* A preview host whose display name another row already holds is that
       brand's other way in, so it says which way. */
    if (pick && pick !== name && taken.has(pick) && label(domain).includes("-")) pick = `${pick} ${["MCP", "API", "GraphQL", "CLI"][counts.findIndex((n) => n > 0)]}`;
    if (pick && pick !== name && !taken.has(pick)) {
      taken.delete(name);
      taken.add(pick);
      next = pick;
      renamed += 1;
    }
  }
  if (builtFromDomain(next, domain)) {
    fromDomain += 1;
    if (surfaces.some((s) => squash(s.name) === squash(next))) ownWord += 1;
  }
  /* The line comes from the surface the snapshot first read it from, then
     from the surface the name came from, then from any that says something. */
  const lowered = squash(hint).slice(0, 40);
  const source = surfaces.find((s) => lowered && squash(s.description ?? "").startsWith(lowered))
    ?? surfaces.find((s) => s.name.trim() === next)
    ?? surfaces.find((s) => lineOf(s.description));
  const line = source ? lineOf(source.description) : "";
  if (line) lined += 1;
  const fit = door?.[0] === "mcp" && (byAddress.get(door[1]) ?? []).map((s) => s.name.trim()).find((n) => fitName(n) && !SLUG.test(n));
  const reached = fit && fit !== next ? [fit] : [];
  doorsNamed += reached.length;
  return [next, domain, counts, mark, line, aisle, door && [door[0], door[1], ...reached]];
});

const write = ([name, domain, counts, mark, hint, aisle, door]) =>
  `  [${[JSON.stringify(name), JSON.stringify(domain), `[${counts.join(", ")}]`, JSON.stringify(mark), JSON.stringify(hint), aisle,
    ...(door ? [JSON.stringify(door)] : [])].join(",")}],`;
const text = await readFile(vendorPath, "utf8");
const start = text.indexOf("export const SERVICES = [\n");
const end = text.lastIndexOf("];");
await writeFile(vendorPath, `${text.slice(0, start)}export const SERVICES = [\n${rows.map(write).join("\n")}\n${text.slice(end)}`);
console.log(`${renamed} names taken from the registry; ${fromDomain} of ${SERVICES.length} keep the domain word (${ownWord} of them because the registry's own name is that word); ${lined} carry the registry's own line; ${doorsNamed} addresses carry the name the registry gives them`);
