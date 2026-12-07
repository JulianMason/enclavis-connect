// Keeps the web UI on the tokens in apps/web/src/styles/tokens.css. A raw length in a
// spacing, radius or font size declaration, or in the height of a button, input or tab,
// fails with file:line. So does a raw width on a button: buttons take their width from
// .act-row and .act-col, never one of their own. A line that carries `/* layout-ok: reason */` is a reviewed
// exception. See docs/design/layout-system.md.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const stylesDir = join(root, "apps/web/src/styles");
const srcDir = join(root, "apps/web/src");

const spacing = /^(padding|margin)(-[a-z-]+)?$|^(gap|row-gap|column-gap)$|^inset(-[a-z-]+)?$|^(top|right|bottom|left)$/;
const radius = /^border(-[a-z]+)*-radius$/;
const type = /^font(-size)?$/;
const height = /^(min-)?height$/;
const control = /^(button|input|select|textarea)\b|\.(btn|pill|chip|cta|add|get|dot|step|tab|sel|seg)\b|\[role="?tab/;
const width = /^(min-)?(width|inline-size)$/;
const button = /^button\b|\.(btn|pill|chip|cta|add|get|a-more|see-all|field-act|danger)\b|\[role="?button/;
const rawLength = /(?<![\w.])-?(\d*\.?\d+)(px|rem|em)\b/g;
const exception = /\/\*\s*layout-ok:\s*\S.*?\*\//;
const inlineSpacing = /\b(padding|margin)[A-Za-z]*\s*:\s*(-?\d|["'`][^"'`]*?\d(px|rem|em)?)|\b(gap|rowGap|columnGap)\s*:\s*(-?\d|["'`][^"'`]*?\d(px|rem|em)?)/;

// The last compound of each selector in a list names the element the rule styles.
const styles = (pattern) => (selector) => selector.split(",").some((part) => pattern.test(part.trim().split(/[\s>+~]+/).pop()));
const stylesControl = styles(control);
const stylesButton = styles(button);

function rule(property, selector) {
  if (spacing.test(property)) return "spacing";
  if (radius.test(property)) return "radius";
  if (type.test(property)) return "font size";
  if (height.test(property) && stylesControl(selector)) return "control height";
  if (width.test(property) && stylesButton(selector)) return "button width";
  return null;
}

export function checkCss(text, file) {
  const failures = [];
  let exceptions = 0;
  const lines = text.split("\n");
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  let selector = "";
  let buffer = "";
  let line = 0;
  for (const piece of code.split(/([;{}\n])/)) {
    if (piece === "\n") { line += 1; buffer += " "; continue; }
    if (piece === "{") { selector = buffer; buffer = ""; continue; }
    if (piece !== ";" && piece !== "}") { buffer += piece; continue; }
    const match = buffer.match(/^\s*([a-z-]+)\s*:\s*(.+)$/);
    buffer = "";
    if (piece === "}") selector = "";
    const kind = match && rule(match[1], selector);
    if (!kind) continue;
    // `calc(var(--radius-md) - 1px)` sits a corner inside a 1px border.
    const value = kind === "radius" ? match[2].replace(/-\s*1px\)/g, ")") : match[2];
    if (![...value.matchAll(rawLength)].some((length) => Number(length[1]) !== 0)) continue;
    if (exception.test(lines[line])) { exceptions += 1; continue; }
    const fix = kind === "button width" ? "put the buttons in an .act-row or .act-col" : "use a token";
    failures.push(`${file}:${line + 1}: ${match[1]}: ${match[2].trim()} uses a raw ${kind}; ${fix}`);
  }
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
  const badCss = ".card { padding: 10px; }\n.row { margin: 0 var(--space-8) 6px; }\n.x { top: 3px; }\n.bleed { margin: 0 -14px; }"
    + "\n.card { border-radius: 10px; }\n.hint { font-size: 11.5px; }\n.row button.go,\n.tab {\n  min-height: 30px; }"
    + "\n.acts .btn { min-width: 96px; }\n.foot > button.cta { inline-size: 12rem; }";
  const goodCss = ".card { padding: var(--pad-card); margin: 0; gap: 0px; }\n.knob { left: 2px; } /* layout-ok: thumb travel */"
    + "\n.rows > li { border-radius: calc(var(--radius-md) - 1px); font: var(--text-body)/1.6 mono; }\n.btn .icon { height: 14px; }"
    + "\n.btn .icon { width: 14px; }\n.act-row > .btn { inline-size: auto; }\n.dot { width: var(--h-control); }";
  const badTsx = "<div style={{ padding: 6 }} />\n<p style={{ marginTop: \"4px\" }} />";
  const goodTsx = "<div style={{ width: 4, opacity: 0 }} />";
  const bad = checkCss(badCss, "bad.css").failures.length === 9 && checkTsx(badTsx, "bad.tsx").length === 2;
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
  console.error(`spacing-guard: ${failures.length} raw values`);
  process.exit(1);
}
console.log("spacing-guard: passed");
