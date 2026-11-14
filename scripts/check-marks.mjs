#!/usr/bin/env node
/* Runs the safety checks again over every SVG and PNG already on disk in
   apps/web/assets/marks, so a rule made stricter applies to what was fetched
   before it. The size rules a new download must meet are not applied here;
   they choose between candidates, they do not make a file safe. An SVG that
   passes is rewritten from its parse; a file that fails is moved out to the
   cache, loses its entry in scripts/marks-manifest.json, and its catalogue row
   goes back to two letters. JPEG and ICO files came with the registry's own
   vendored set and are only checked for their signature.

   node scripts/check-marks.mjs [--cache dir] */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { cleanSvg, decodePng } from "./mark-checks.mjs";

const root = new URL("..", import.meta.url).pathname;
const MARKS = join(root, "apps/web/assets/marks");
const VENDOR = join(root, "apps/web/vendor/integrations.js");
const MANIFEST = join(root, "scripts/marks-manifest.json");
const at = process.argv.indexOf("--cache");
const REFUSED = join(at > 0 ? process.argv[at + 1] : join(homedir(), ".cache/enclavis-marks"), "refused");
mkdirSync(REFUSED, { recursive: true });

const SIGNATURES = { jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, ico: (b) => b.readUInt32BE(0) === 0x00000100 };
const refused = [];
const rewritten = [];
const odd = [];
for (const file of readdirSync(MARKS).sort()) {
  const kind = file.slice(file.lastIndexOf(".") + 1);
  const path = join(MARKS, file);
  const body = readFileSync(path);
  if (kind in SIGNATURES) { if (body.length < 4 || !SIGNATURES[kind](body)) odd.push(file); continue; }
  if (kind !== "svg" && kind !== "png") { odd.push(file); continue; }
  const seen = kind === "svg" ? cleanSvg(body.toString("utf8")) : decodePng(body);
  if (seen.error) {
    refused.push({ file, reason: seen.error });
    renameSync(path, join(REFUSED, file));
    continue;
  }
  if (kind === "svg" && seen.text !== body.toString("utf8")) {
    writeFileSync(path, seen.text);
    rewritten.push(file);
  }
}

if (refused.length) {
  const gone = new Set(refused.map((r) => r.file));
  const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : {};
  for (const file of gone) delete manifest[file];
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  let text = readFileSync(VENDOR, "utf8");
  for (const file of gone) text = text.replaceAll(`],${JSON.stringify(file)},`, "],0,");
  const marked = (text.match(/^ {2}\["(?:[^"\\]|\\.)*","(?:[^"\\]|\\.)*",\[[\d, ]+\],"/gm) ?? []).length;
  text = text.replace(/\d[\d,]* of them wear a mark of their own/, `${marked} of them wear a mark of their own`);
  writeFileSync(VENDOR, text);
}

console.log(JSON.stringify({ refused, rewritten, odd }, null, 2));
