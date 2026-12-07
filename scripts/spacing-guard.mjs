// Keeps spacing in the web UI on the token scale in apps/web/src/styles/tokens.css.
// A raw length in a spacing declaration fails with file:line. A line that carries
// `/* layout-ok: reason */` is a reviewed exception. See docs/design/layout-system.md.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const stylesDir = join(root, "apps/web/src/styles");
const srcDir = join(root, "apps/web/src");

const cssProperty = /^(padding|margin)(-[a-z-]+)?$|^(gap|row-gap|column-gap)$|^inset(-[a-z-]+)?$|^(top|right|bottom|left)$/;
const rawLength = /(?<![\w.])-?(\d*\.?\d+)(px|rem|em)\b/g;
const exception = /\/\*\s*layout-ok:\s*\S.*?\*\//;
const inlineSpacing = /\b(padding|margin)[A-Za-z]*\s*:\s*(-?\d|["'`][^"'`]*?\d(px|rem|em)?)|\b(gap|rowGap|columnGap)\s*:\s*(-?\d|["'`][^"'`]*?\d(px|rem|em)?)/;

export function checkCss(text, file) {
  const failures = [];
  let exceptions = 0;
  text.split("\n").forEach((line, index) => {
    const allowed = exception.test(line);
    const code = line.replace(/\/\*.*?\*\//g, "");
    for (const part of code.split(/[;{}]/)) {
      const match = part.match(/^\s*([a-z-]+)\s*:\s*(.+)$/);
      if (!match || !cssProperty.test(match[1])) continue;
      const raw = [...match[2].matchAll(rawLength)].filter((length) => Number(length[1]) !== 0);
      if (raw.length === 0) continue;
      if (allowed) { exceptions += 1; continue; }
      failures.push(`${file}:${index + 1}: ${match[1]}: ${match[2].trim()} uses a raw length; use a token`);
    }
  });
  return { failures, exceptions };
}

export function checkTsx(text, file) {
  const failures = [];
  for (const block of text.matchAll(/style=\{\{([\s\S]*?)\}\}/g)) {
    if (!inlineSpacing.test(block[1])) continue;
    const line = text.slice(0, block.index).split("\n").length;
    failures.push(`${file}:${line}: inline style sets spacing with a number; use a class and a token`);
  }
  return failures;
}

function selfTest() {
  const badCss = ".card { padding: 10px; }\n.row { margin: 0 var(--space-8) 6px; }\n.x { top: 3px; }\n.bleed { margin: 0 -14px; }";
  const goodCss = ".card { padding: var(--pad-card); margin: 0; gap: 0px; }\n.knob { left: 2px; } /* layout-ok: thumb travel */";
  const badTsx = "<div style={{ padding: 6 }} />\n<p style={{ marginTop: \"4px\" }} />";
  const goodTsx = "<div style={{ width: 4, opacity: 0 }} />";
  const bad = checkCss(badCss, "bad.css").failures.length === 4 && checkTsx(badTsx, "bad.tsx").length === 2;
  const good = checkCss(goodCss, "good.css").failures.length === 0 && checkCss(goodCss, "good.css").exceptions === 1
    && checkTsx(goodTsx, "good.tsx").length === 0;
  if (!bad || !good) {
    console.error(`spacing-guard self test failed: known bad caught ${bad}, known good passed ${good}`);
    process.exit(1);
  }
}

selfTest();
if (process.argv.includes("--self-test")) {
  console.log("spacing-guard self test passed");
  process.exit(0);
}

const failures = [];
let exceptions = 0;
for (const name of readdirSync(stylesDir).filter((file) => file.endsWith(".css") && file !== "tokens.css")) {
  const result = checkCss(readFileSync(join(stylesDir, name), "utf8"), relative(root, join(stylesDir, name)));
  failures.push(...result.failures);
  exceptions += result.exceptions;
}
for (const file of readdirSync(srcDir, { recursive: true }).filter((file) => file.endsWith(".tsx"))) {
  failures.push(...checkTsx(readFileSync(join(srcDir, file), "utf8"), relative(root, join(srcDir, file))));
}
console.log(`spacing-guard: ${exceptions} layout-ok exceptions`);
if (failures.length > 0) {
  console.error(failures.join("\n"));
  console.error(`spacing-guard: ${failures.length} raw spacing values`);
  process.exit(1);
}
console.log("spacing-guard: passed");
