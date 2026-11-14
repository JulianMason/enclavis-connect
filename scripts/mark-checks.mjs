/* The checks every downloaded mark must pass before it is kept, shared by
   scripts/fetch-marks.mjs, which applies them to each new download, and
   scripts/check-marks.mjs, which applies them again to every mark on disk.

   An SVG is parsed against an allow list and written out again from the
   parse, so nothing the list does not name survives: no script, no style
   sheet, no foreign object, no handler, no entity, no doctype, and a file
   that points outside itself is refused whole. Character references are
   decoded before any check, so an encoded word is checked as the word it
   becomes, and the output carries none. A style attribute keeps only plain
   colour and paint declarations. Anything the tokenizer cannot read cleanly
   is refused rather than repaired. A file drawn with text or a picture inside
   it is refused too, because the first is a letter tile and the second cannot
   be shown without its outside part.

   A PNG is decoded rather than measured: every chunk must be whole with a
   true checksum, the header must name a valid image, and the image data must
   inflate to exactly the rows the header promises, each row with a valid
   filter. Nothing may follow the end chunk. */
import { crc32, inflateSync } from "node:zlib";

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const ELEMENTS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "symbol", "pattern", "filter", "feGaussianBlur", "feOffset", "feColorMatrix", "feBlend", "feFlood", "feComposite", "feMerge", "feMergeNode", "feMorphology", "feDropShadow"]);
const DRAWN = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "use"]);
const REFUSED = new Set(["text", "tspan", "textPath", "image", "style", "script", "foreignObject"]);
const PAINT = ["fill", "fill-rule", "fill-opacity", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity", "stop-color", "stop-opacity", "clip-path", "clip-rule", "mask", "color", "display", "visibility", "filter", "color-interpolation-filters", "flood-color", "flood-opacity", "mix-blend-mode", "isolation"];
const ATTRIBUTES = new Set([...PAINT, "id", "class", "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "width", "height", "viewBox", "preserveAspectRatio", "version", "transform", "points", "offset", "gradientUnits", "gradientTransform", "spreadMethod", "clipPathUnits", "maskUnits", "maskContentUnits", "patternUnits", "patternContentUnits", "patternTransform", "style", "filterUnits", "primitiveUnits", "in", "in2", "result", "stdDeviation", "dx", "dy", "values", "type", "mode", "operator", "k1", "k2", "k3", "k4", "radius", "href", "xlink:href"]);
const LOCAL_REF = /^#[\w.:-]+$/;
const OUTSIDE_URL = /url\(\s*(?!['"]?#[\w.:-]+['"]?\s*\))/i;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
const REFERENCE = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi;
const ANY_AMP = /&/;

/* Turns every reference into the character it stands for. Anything that
   starts like a reference but is not one of these is refused by the caller,
   which sees the "&" left behind, so a reference that decodes to another
   reference is refused too. */
const decode = (text) => text.replace(REFERENCE, (whole, dec, hex, name) => {
  if (name) return NAMED[name.toLowerCase()];
  const code = dec ? Number(dec) : Number.parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
});

/* A style attribute is read as declarations and only plain paint survives:
   a property the attribute list already allows, and a value made of words,
   numbers, colours and the colour or local reference functions. */
const PLAIN_VALUE = /^(?:[\w\s#.,%+-]|(?:rgba?|hsla?)\([\w\s.,%+-]*\)|url\(\s*['"]?#[\w.:-]+['"]?\s*\))*$/i;
const cleanStyle = (css) => css.split(";").flatMap((declaration) => {
  const at = declaration.indexOf(":");
  if (at < 0) return [];
  const name = declaration.slice(0, at).trim().toLowerCase();
  const value = declaration.slice(at + 1).trim().replace(/\s*!important$/i, "");
  return PAINT.includes(name) && value && PLAIN_VALUE.test(value) ? [`${name}:${value.replace(/\s+/g, " ")}`] : [];
}).join(";");

const TOKEN = /<!--[\s\S]*?-->|<\?([\s\S]*?)\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!([^>]*)>|<\/\s*([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)((?:\s+[^\s=/>"']+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|(<)/g;

export const cleanSvg = (source) => {
  const roots = [];
  const stack = [];
  let dropping = 0;
  let declared = false;
  for (const m of source.replace(/^﻿/, "").matchAll(TOKEN)) {
    const [whole, pi, , bang, close, open, attrs, selfClose, , stray] = m;
    if (stray !== undefined) return { error: "cannot be parsed" };
    if (bang !== undefined) return { error: "doctype or entity" };
    if (pi !== undefined) {
      if (declared || roots.length || stack.length || !/^xml\s/.test(pi)) return { error: "processing instruction" };
      declared = true;
      continue;
    }
    /* Comments, text and character data are never written out: no element
       the list keeps draws with text. */
    if (whole.startsWith("<!--") || open === undefined && close === undefined) continue;
    if (close !== undefined) {
      if (!stack.length || stack.at(-1).name !== close) return { error: "tags do not match" };
      const node = stack.pop();
      if (node.dropped) dropping -= 1;
      continue;
    }
    if (REFUSED.has(open)) return { error: `holds <${open}>` };
    if (roots.length === 0 && stack.length === 0 && open !== "svg") return { error: "root is not svg" };
    if (roots.length && !stack.length) return { error: "more than one root" };
    const top = stack.at(-1);
    const keep = !dropping && ELEMENTS.has(open);
    const node = { name: open, attrs: [], children: [], dropped: !keep };
    if (keep) {
      for (const a of attrs.matchAll(/\s+([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const name = a[1];
        const raw = a[2] ?? a[3];
        if (!ATTRIBUTES.has(name)) continue;
        const value = decode(raw);
        if (ANY_AMP.test(value) || /[<>\\]|javascript:|@import|expression\s*\(/i.test(value)) return { error: "unsafe attribute" };
        if (OUTSIDE_URL.test(value) || ((name === "href" || name === "xlink:href") && !LOCAL_REF.test(value))) return { error: "outside reference" };
        if (name === "style") { const style = cleanStyle(value); if (style) node.attrs.push([name, style]); continue; }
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
    const inner = node.children.map(write).join("");
    return inner ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs}/>`;
  };
  const body = write(root);
  if (!drawn) return { error: "nothing drawn" };
  return { text: body.replace(/^<svg/, `<svg xmlns="${SVG_NS}"${xlink ? ` xmlns:xlink="${XLINK_NS}"` : ""}`) };
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const MAX_SIDE = 4096;

/* The bytes of one scanline with its filter undone (PNG spec, section 9). */
const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const unfilter = (kind, raw, previous, unit) => {
  const line = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const left = i >= unit ? line[i - unit] : 0;
    const up = previous ? previous[i] : 0;
    const corner = previous && i >= unit ? previous[i - unit] : 0;
    const guess = kind === 0 ? 0 : kind === 1 ? left : kind === 2 ? up : kind === 3 ? (left + up) >> 1 : paeth(left, up, corner);
    line[i] = (raw[i] + guess) & 0xff;
  }
  return line;
};

export const decodePng = (body) => {
  if (body.length < 8 || !body.subarray(0, 8).equals(PNG)) return { error: "not a png" };
  let at = 8;
  let header;
  let palette = 0;
  let ended = false;
  const data = [];
  while (!ended) {
    if (at + 12 > body.length) return { error: "cut short" };
    const length = body.readUInt32BE(at);
    const type = body.subarray(at + 4, at + 8).toString("latin1");
    if (!/^[A-Za-z]{4}$/.test(type) || at + 12 + length > body.length) return { error: "broken chunk" };
    if (crc32(body.subarray(at + 4, at + 8 + length)) !== body.readUInt32BE(at + 8 + length)) return { error: "bad checksum" };
    const chunk = body.subarray(at + 8, at + 8 + length);
    if (!header) {
      if (type !== "IHDR" || length !== 13) return { error: "no header first" };
      header = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8], colour: chunk[9], compression: chunk[10], filter: chunk[11], interlace: chunk[12] };
    } else if (type === "IHDR") return { error: "second header" };
    /* One palette, before the image data, of 1 to 256 whole colours. */
    else if (type === "PLTE") {
      if (palette || data.length || length % 3 !== 0 || length < 3 || length > 768) return { error: "invalid palette" };
      palette = length / 3;
    } else if (type === "IDAT") data.push(chunk);
    else if (type === "IEND") ended = true;
    else if (!(type.charCodeAt(0) & 0x20)) return { error: `unknown critical chunk ${type}` };
    at += 12 + length;
  }
  if (at !== body.length) return { error: "bytes after the end" };
  const { width, height, depth, colour, compression, filter, interlace } = header;
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) return { error: "size out of range" };
  if (!DEPTHS[colour]?.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) return { error: "invalid header" };
  if (colour === 3 && !palette) return { error: "no palette" };
  if (palette && (colour === 0 || colour === 4 || (colour === 3 && palette > 2 ** depth))) return { error: "invalid palette" };
  if (!data.length) return { error: "no image data" };
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  const rows = passes.flatMap(([x0, y0, dx, dy]) => {
    const across = width > x0 ? Math.ceil((width - x0) / dx) : 0;
    const down = height > y0 ? Math.ceil((height - y0) / dy) : 0;
    const size = 1 + Math.ceil((across * CHANNELS[colour] * depth) / 8);
    return across && down ? Array.from({ length: down }, (_, index) => ({ across, size, first: index === 0 })) : [];
  });
  const expected = rows.reduce((sum, row) => sum + row.size, 0);
  let pixels;
  try { pixels = inflateSync(Buffer.concat(data), { maxOutputLength: expected + 1 }); } catch { return { error: "image data does not inflate" }; }
  if (pixels.length !== expected) return { error: "image data is the wrong size" };
  /* Every row names a known filter, and in a palette image every sample
     names a colour the palette holds. */
  const unit = Math.max(1, Math.ceil((CHANNELS[colour] * depth) / 8));
  let row = 0;
  let previous;
  for (const { across, size, first } of rows) {
    const kind = pixels[row];
    if (kind > 4) return { error: "invalid row filter" };
    if (colour === 3) {
      const line = unfilter(kind, pixels.subarray(row + 1, row + size), first ? undefined : previous, unit);
      for (let x = 0; x < across; x += 1) {
        const bit = x * depth;
        if (((line[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)) >= palette) return { error: "palette index out of range" };
      }
      previous = line;
    }
    row += size;
  }
  return { width, height };
};

/* What a download really is, read off its bytes and decoded. */
export const examine = (body) => {
  if (body.length >= 8 && body.subarray(0, 8).equals(PNG)) {
    const png = decodePng(body);
    if (png.error) return { reason: `png: ${png.error}` };
    const side = Math.min(png.width, png.height);
    if (side < 32) return { reason: "under 32 px" };
    if (Math.max(png.width, png.height) > side * 2) return { reason: "not a square icon" };
    return { kind: "png", side, rank: side >= 64 ? 1 : 2 };
  }
  const text = body.toString("utf8");
  if (/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/.test(text.replace(/^﻿/, ""))) {
    const svg = cleanSvg(text);
    return svg.error ? { reason: `svg: ${svg.error}` } : { kind: "svg", svg: svg.text, rank: 0 };
  }
  return { reason: "not svg or png" };
};
