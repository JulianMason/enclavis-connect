import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { desktopBuildCommand } from "./desktop-build-command.mjs";

// What this module deliberately does NOT do.
// It does not close the Cargo manifest's table set: that breaks ordinary work
// ([dev-dependencies], [lints], a new platform table) and buys little once the
// shipping marker exists.
// It does not try to prove a build script's behaviour from its source text: a
// build script writes bytes to stdout at runtime, so source text is a heuristic,
// not a proof, and Step 1 (the shipping feature) removes the reason to care
// because an injected cfg no longer disarms anything.
// It does not pretend an in repository guard is a trust boundary against someone
// who can edit the guard in the same commit: that needs CODEOWNERS and branch
// protection, which are repository settings, not code.
// It does not verify the shipped artifact: that is the next slice, building
// through the real driver in CI and proving the binary does not carry the
// webdriver server.

// realpathIfExists mirrors scripts/compile-fail-probe.mjs: realpathSync is
// canonical (it resolves symlinks) where node:path resolve is lexical.  Return
// null when the path is absent so a missing file is refused rather than
// crashing.  Step 5 uses the same realpath comparison the compile fail probe
// uses for the library target.
const realpathIfExists = (p) => { try { return realpathSync(p); } catch { return null; } };

// stripComments removes line comments and block comments from JavaScript source
// while preserving newlines so line numbers in the stripped code match the
// original.  String literals are preserved unchanged: a token inside a string
// is not a code token.  The data module's prose legitimately contains words
// such as "process" (in "packaging process"), so stripping comments first is
// the reason the identifier rules below can be strict on the code that is left.
const stripComments = (src) => {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && next !== undefined) { out += next; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; out += ch; i += 1; continue; }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
};

// stripStrings removes string literal contents from comment stripped source so
// an identifier scan cannot match a token that lives inside a string.  Double
// and single quoted strings are blanked entirely (quotes included).  Template
// literals blank their static text but keep ${...} expression contents as code,
// so an identifier inside a template expression is still seen.  Newlines are
// preserved so line numbers match the original.  The data module's buildArgs
// array legitimately contains the string "exec" (the pnpm subcommand), which is
// not a spawn identifier, so stripping strings first is the reason the spawn
// identifier rule can be strict on the code that is left.
const stripStrings = (src) => {
  let out = "";
  let i = 0;
  const ctx = [];
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    const top = ctx[ctx.length - 1];
    if (top !== undefined && top.expr) {
      if (ch === '"' || ch === "'" || ch === "`") { ctx.push({ q: ch }); out += " "; i += 1; continue; }
      if (ch === "{") { top.depth += 1; out += ch; i += 1; continue; }
      if (ch === "}") {
        top.depth -= 1;
        if (top.depth < 0) { ctx.pop(); out += " "; i += 1; continue; }
        out += ch; i += 1; continue;
      }
      out += ch; i += 1; continue;
    }
    if (top !== undefined && top.q !== undefined) {
      if (ch === "\\" && next !== undefined) { out += " "; out += next === "\n" ? "\n" : " "; i += 2; continue; }
      if (top.q === "`" && ch === "$" && next === "{") { ctx.push({ expr: true, depth: 0 }); out += "  "; i += 2; continue; }
      if (ch === top.q) { ctx.pop(); out += " "; i += 1; continue; }
      out += ch === "\n" ? "\n" : " "; i += 1; continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { ctx.push({ q: ch }); out += " "; i += 1; continue; }
    out += ch; i += 1;
  }
  return out;
};

export function checkDesktopShippingRules(root, read, rootPackage) {
  const failures = [];
  const fail = (message) => failures.push(message);

  // Step 3: the shipping command, as data rather than as text.
  // The guard imports the same module the build imports and asserts the real
  // values.  Formatting, quoting and line wrapping are irrelevant, because the
  // guard reads the values the build actually spreads into execFileSync, not a
  // string.  An honest reformat cannot fail the gate.
  {
    const args = desktopBuildCommand.buildArgs(root);
    if (!Array.isArray(args)) {
      fail(`scripts/desktop-build-command.mjs: buildArgs(root) must return an array (found ${typeof args}); the shipping command is data the guard asserts`);
    } else {
      const featuresIndex = args.indexOf("--features");
      if (featuresIndex === -1 || args[featuresIndex + 1] !== "shipping") {
        fail(`scripts/desktop-build-command.mjs: the shipping build argument array must contain "--features" immediately followed by "shipping" (found "--features" at index ${featuresIndex} followed by ${JSON.stringify(args[featuresIndex + 1] ?? null)}); the shipping feature keys the backstop at apps/desktop/src-tauri/src/lib.rs:1, so a shipping build that does not enable it leaves the backstop inert, and the wdio feature must never be enabled instead`);
      }
      if (args.includes("-f")) {
        fail(`scripts/desktop-build-command.mjs: the shipping build argument array must not contain "-f" (the short form of --features); the short form is easily confused with other flags and the guard checks the long form explicitly, so add "--features" "shipping" rather than "-f"`);
      }
      const wdioElement = args.find((a) => typeof a === "string" && a.includes("wdio"));
      if (wdioElement != null) {
        fail(`scripts/desktop-build-command.mjs: the shipping build argument array must not contain any element mentioning "wdio" (found ${JSON.stringify(wdioElement)}); the shipping build must not enable the wdio feature, and a wdio token in the arguments is how it would be enabled, so remove it`);
      }
    }

    const allowlist = desktopBuildCommand.envAllowlist;
    if (JSON.stringify([...allowlist]) !== JSON.stringify(["CARGO_ENCODED_RUSTFLAGS"])) {
      fail(`scripts/desktop-build-command.mjs: the shipping build environment allowlist must be exactly ["CARGO_ENCODED_RUSTFLAGS"] (found ${JSON.stringify([...allowlist])}); widening the allowlist lets the build pass other rustflags or profile variables that can switch debug_assertions on and disarm the backstop, so keep the allowlist at one entry`);
    }

    // The value the build sets is produced by buildEnv(cargoHome).  cargoHome is
    // a path and the only dynamic input, so calling buildEnv with a sample
    // cargoHome reproduces the structure the real build uses.  Assert exactly
    // one --remap-path-prefix= unit, no U+001F separators, no -A, no --cap-lints.
    // A second unit could carry -C debug-assertions=on and disarm the backstop.
    const sampleCargoHome = join(root, ".cache", "guard-sample-cargo-home");
    const env = desktopBuildCommand.buildEnv(sampleCargoHome);
    const value = env?.CARGO_ENCODED_RUSTFLAGS;
    if (typeof value !== "string") {
      fail(`scripts/desktop-build-command.mjs: buildEnv must set CARGO_ENCODED_RUSTFLAGS as a string (found ${typeof value}); the shipping build sets this one variable and the guard asserts its structure`);
    } else {
      if (!value.startsWith("--remap-path-prefix=")) {
        fail(`scripts/desktop-build-command.mjs: the shipping build CARGO_ENCODED_RUSTFLAGS value must start with "--remap-path-prefix=" (found ${JSON.stringify(value)}); a different first unit could carry -C debug-assertions=on, so the value must be a single remap path prefix unit`);
      }
      const unitCount = value.split("--remap-path-prefix=").length - 1;
      if (unitCount !== 1) {
        fail(`scripts/desktop-build-command.mjs: the shipping build CARGO_ENCODED_RUSTFLAGS value must contain exactly one "--remap-path-prefix=" unit (found ${unitCount}); zero means the value is not a remap and more than one is suspicious, so keep exactly one`);
      }
      if (value.includes("\x1f")) {
        fail(`scripts/desktop-build-command.mjs: the shipping build CARGO_ENCODED_RUSTFLAGS value must not contain a U+001F unit separator (found ${JSON.stringify(value)}); CARGO_ENCODED_RUSTFLAGS separates units with U+001F, so a separator means a second unit that could carry -C debug-assertions=on, so remove the second unit`);
      }
      // Each unit is judged on its flag, not on its argument.  The remap unit's
      // argument is a filesystem path the build did not choose, so scanning the
      // whole value made an ordinary directory name holding the two characters
      // "-A" fail the gate.  Every other unit is scanned whole, because a unit
      // such as "-Awarnings" carries the flag and its argument together.
      const flagOf = (unit) => (unit.startsWith("--remap-path-prefix=") ? "--remap-path-prefix" : unit);
      const smuggled = value.split("\x1f").map(flagOf).find((flag) => flag.includes("-A") || flag.includes("--cap-lints"));
      if (smuggled !== undefined) {
        fail(`scripts/desktop-build-command.mjs: the shipping build CARGO_ENCODED_RUSTFLAGS value must not contain "-A" or "--cap-lints" (found ${JSON.stringify(smuggled)}); these are rustc flags a second unit could carry, and the value must be exactly one --remap-path-prefix= unit, so remove them`);
      }
    }
  }

  // Step 3 source purity: the data module must be incapable of varying, so the
  // value the guard reads is the only value that exists.  A function that reads
  // process.env can answer one thing to the guard (which runs without the
  // variable set) and another to the build (which sets it), so the source is
  // scanned for every channel by which the returned value could depend on
  // something other than the arguments.  Comments are stripped before scanning
  // so the file's prose cannot trip the rule.
  {
    const src = read("scripts/desktop-build-command.mjs");
    const stripped = stripComments(src);

    // Rule 2: refuse identifiers that let the returned value vary.  Report the
    // first match per line so a single modification that carries two refused
    // identifiers (such as process.env) produces one failure, not two.
    const refusedIdentifiers = ["process", "globalThis", "require", "eval", "Function", "Date", "Math", "argv", "env"];
    for (const [index, line] of stripped.split("\n").entries()) {
      let found = false;
      for (const name of refusedIdentifiers) {
        if (new RegExp(`\\b${name}\\b`).test(line)) {
          fail(`scripts/desktop-build-command.mjs:${index + 1}: the identifier "${name}" is not permitted in the data module (a function that reads ${name} can answer one thing to the guard and another to the build, so the returned value would depend on something other than the arguments); remove it`);
          found = true;
          break;
        }
      }
      if (!found && /\bimport\s*\(/.test(line)) {
        fail(`scripts/desktop-build-command.mjs:${index + 1}: a dynamic import call is not permitted in the data module (it can load a module that varies by environment, so the returned value would depend on something other than the arguments); remove it`);
      }
    }

    // Rule 3: refuse control-flow tokens that let one call site return a
    // different value from another.  Report the first match per line.
    const refusedControlFlow = [
      { token: "if", regex: /\bif\b/ },
      { token: "switch", regex: /\bswitch\b/ },
      { token: "while", regex: /\bwhile\b/ },
      { token: "for", regex: /\bfor\b/ },
      { token: "?", regex: /\?/ },
      { token: "&&", regex: /&&/ },
      { token: "||", regex: /\|\|/ },
      { token: "??", regex: /\?\?/ },
    ];
    for (const [index, line] of stripped.split("\n").entries()) {
      for (const { token, regex } of refusedControlFlow) {
        if (regex.test(line)) {
          fail(`scripts/desktop-build-command.mjs:${index + 1}: the control-flow token "${token}" is not permitted in the data module (it lets one call site return a different value from another, so the module could vary by environment); remove it`);
          break;
        }
      }
    }

    // Rule 4: the import list is exactly one entry: node:path importing join.
    {
      const importLines = [];
      for (const [index, line] of stripped.split("\n").entries()) {
        if (/^\s*import\b/.test(line) && !/^\s*import\s*\(/.test(line)) {
          const fromMatch = line.match(/from\s*["']([^"']*)["']/);
          const directMatch = !fromMatch ? line.match(/import\s*["']([^"']*)["']/) : null;
          const specifier = fromMatch ? fromMatch[1] : (directMatch ? directMatch[1] : null);
          const bindingsMatch = line.match(/\{([^}]*)\}/);
          const bindings = bindingsMatch ? bindingsMatch[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
          importLines.push({ line: index + 1, specifier, bindings, text: line.trim() });
        }
      }
      if (importLines.length !== 1) {
        fail(`scripts/desktop-build-command.mjs: the import list must be exactly one entry (found ${importLines.length}); the data module may import only node:path (for join), and any other import is a channel for a value that varies, so remove extra imports or add the missing import`);
      } else {
        const imp = importLines[0];
        if (imp.specifier !== "node:path") {
          fail(`scripts/desktop-build-command.mjs:${imp.line}: the import specifier must be "node:path" (found ${JSON.stringify(imp.specifier)}); any other module is a channel for a value that varies, so import only node:path`);
        }
        if (imp.bindings.length !== 1 || imp.bindings[0] !== "join") {
          fail(`scripts/desktop-build-command.mjs:${imp.line}: the import from node:path must name only "join" (found ${JSON.stringify(imp.bindings)}); any other binding is a channel for a value that varies, so import only join`);
        }
      }
    }

    // Rule 5: every element of the buildArgs array literal is a plain double
    // quoted string or the single permitted join(root, "...") call.  Parse the
    // text between the opening Object.freeze([ and its matching ]).
    {
      const marker = "Object.freeze([";
      const buildArgsIdx = stripped.indexOf("buildArgs");
      const freezeStart = stripped.indexOf(marker, buildArgsIdx);
      if (freezeStart === -1) {
        fail(`scripts/desktop-build-command.mjs: the buildArgs array literal (Object.freeze([ ... ])) was not found; the data module must define buildArgs as Object.freeze([ ... ]), so restore it`);
      } else {
        let depth = 1;
        let pos = freezeStart + marker.length;
        let q = null;
        while (pos < stripped.length && depth > 0) {
          const ch = stripped[pos];
          if (q !== null) {
            if (ch === "\\") { pos += 2; continue; }
            if (ch === q) q = null;
            pos += 1;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") { q = ch; pos += 1; continue; }
          if (ch === "[") depth++;
          else if (ch === "]") depth--;
          pos += 1;
        }
        if (depth !== 0) {
          fail(`scripts/desktop-build-command.mjs: the matching ]) for the buildArgs Object.freeze([ was not found; the array literal must be balanced, so restore it`);
        } else {
          const arrayContent = stripped.substring(freezeStart + marker.length, pos - 1);
          const elements = [];
          {
            let current = "";
            let d2 = 0;
            let q2 = null;
            let escaped = false;
            for (const ch of arrayContent) {
              if (escaped) { current += ch; escaped = false; continue; }
              if (q2 !== null) {
                current += ch;
                if (ch === "\\") { escaped = true; continue; }
                if (ch === q2) q2 = null;
                continue;
              }
              if (ch === '"' || ch === "'" || ch === "`") { q2 = ch; current += ch; continue; }
              if (ch === "(" || ch === "[") { d2++; current += ch; continue; }
              if (ch === ")" || ch === "]") { d2--; current += ch; continue; }
              if (ch === "," && d2 === 0) {
                if (current.trim()) elements.push(current.trim());
                current = "";
                continue;
              }
              current += ch;
            }
            if (current.trim()) elements.push(current.trim());
          }
          const plainStringRegex = /^"(?:[^"\\]|\\.)*"$/;
          const joinCallRegex = /^join\(\s*root\s*,\s*"(?:[^"\\]|\\.)*"\s*\)$/;
          for (const element of elements) {
            if (!plainStringRegex.test(element) && !joinCallRegex.test(element)) {
              fail(`scripts/desktop-build-command.mjs: a buildArgs array element is not a plain double quoted string or a join(root, "...") call (found ${JSON.stringify(element)}); every element must be one or the other, so the array is data the guard can pin, and a non literal element is how a varying value would enter, so replace it with a string literal or join(root, "...")`);
            }
          }
        }
      }
    }
  }

  // Step 3 spawn bound over scripts/build-desktop.mjs: the data module cannot
  // be sidestepped.  The file is bounded to exactly two execFileSync call sites,
  // one passing scripts/verify-node-runtime.mjs and one spreading
  // desktopBuildCommand.buildArgs, and every other spawn identifier is refused,
  // so a third spawn of any shape fails on the count alone whatever it names and
  // however it builds its array.  Comments are stripped before scanning so the
  // file's prose cannot trip the rule.  The bound is closed one level down in
  // the rule after this one: the two data modules the file imports carry no
  // spawn identifier at all.
  {
    const buildDesktop = read("scripts/build-desktop.mjs");
    const stripped = stripComments(buildDesktop);
    const lines = stripped.split("\n");

    // Rule 1: the node:child_process import names exactly execFileSync and
    // nothing else.  Fail naming the extra binding.
    {
      let childImport = null;
      for (const [index, line] of lines.entries()) {
        if (!/^\s*import\b/.test(line) || /^\s*import\s*\(/.test(line)) continue;
        const fromMatch = line.match(/from\s*["']([^"']*)["']/);
        if (!fromMatch || fromMatch[1] !== "node:child_process") continue;
        const bindingsMatch = line.match(/\{([^}]*)\}/);
        const bindings = bindingsMatch ? bindingsMatch[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
        childImport = { line: index + 1, bindings, text: line.trim() };
        break;
      }
      if (childImport === null) {
        fail(`scripts/build-desktop.mjs: the file must import execFileSync from node:child_process (the import was not found); the shipping spawn is the bound execFileSync, so restore the import`);
      } else {
        for (const name of childImport.bindings) {
          if (name !== "execFileSync") {
            fail(`scripts/build-desktop.mjs:${childImport.line}: the node:child_process import must name only "execFileSync" (found extra binding "${name}"); any extra binding is a second spawn channel the guard does not pin, so import only execFileSync`);
            break;
          }
        }
      }
    }

    // Rule 2: refuse spawn identifiers and dynamic constructs anywhere in the
    // stripped code body.  execFileSync is the bound spawn and is allowed; every
    // other spawn identifier is refused.  Import statements are skipped here
    // because rules 1 and 4 govern imports, so a binding such as spawnSync on
    // the node:child_process import line is reported once by rule 1.  Report the
    // first match per line.
    {
      const refused = ["spawnSync", "spawn", "execSync", "execFile", "fork", "require", "eval", "Function"];
      for (const [index, line] of lines.entries()) {
        if (/^\s*import\b/.test(line) && !/^\s*import\s*\(/.test(line)) continue;
        let found = false;
        for (const name of refused) {
          if (new RegExp(`\\b${name}\\b`).test(line)) {
            fail(`scripts/build-desktop.mjs:${index + 1}: the identifier "${name}" is not permitted in build-desktop.mjs (it is a second spawn channel the guard does not pin, and the file is bounded to execFileSync alone); remove it`);
            found = true;
            break;
          }
        }
        if (!found && /\bimport\s*\(/.test(line)) {
          fail(`scripts/build-desktop.mjs:${index + 1}: a dynamic import call is not permitted in build-desktop.mjs (it can load a module that spawns, so remove it)`);
        }
      }
    }

    // Rule 3: exactly two execFileSync( call sites, no more and no fewer.  One
    // must pass scripts/verify-node-runtime.mjs.  One must pass
    // desktopBuildCommand.buildArgs.  The count is checked first and alone, so a
    // third spawn of any shape fails on the count alone whatever it names and
    // however it builds its array.  When the count is exactly two, the buildArgs
    // call (the kept rule) and the verify node runtime call are pinned.
    {
      let execFileSyncCallCount = 0;
      let buildArgsCallCount = 0;
      let verifyRuntimeCallCount = 0;
      for (const line of lines) {
        if (!/\bexecFileSync\s*\(/.test(line)) continue;
        execFileSyncCallCount++;
        if (/desktopBuildCommand\.buildArgs\b/.test(line)) buildArgsCallCount++;
        if (/verify-node-runtime\.mjs\b/.test(line)) verifyRuntimeCallCount++;
      }
      if (execFileSyncCallCount !== 2) {
        fail(`scripts/build-desktop.mjs: the file must contain exactly two execFileSync call sites (found ${execFileSyncCallCount}); one must pass scripts/verify-node-runtime.mjs and one must spread desktopBuildCommand.buildArgs(root), so a third spawn of any shape fails on the count alone whatever it names and however it builds its array`);
      } else if (buildArgsCallCount !== 1) {
        fail(`scripts/build-desktop.mjs: exactly one of the two execFileSync call sites must use desktopBuildCommand.buildArgs (found ${buildArgsCallCount}); the shipping command lives in scripts/desktop-build-command.mjs as data, and build-desktop.mjs must spread it into its single execFileSync rather than naming the Tauri CLI inline, so the guard asserts the real values the build uses; add the data module import and use desktopBuildCommand.buildArgs(root)`);
      } else if (verifyRuntimeCallCount !== 1) {
        fail(`scripts/build-desktop.mjs: exactly one of the two execFileSync call sites must pass scripts/verify-node-runtime.mjs (found ${verifyRuntimeCallCount}); the second call site is the node runtime verifier, so restore it`);
      }
    }

    // Rule 4: pin the import specifier list to exactly the six the file imports
    // today.  A new import is a new place for a side effect to spawn.
    {
      const allowedSpecifiers = ["node:fs", "node:child_process", "node:path", "node:os", "./ui-build-digest.mjs", "./desktop-build-command.mjs"];
      const importLines = [];
      for (const [index, line] of lines.entries()) {
        if (!/^\s*import\b/.test(line) || /^\s*import\s*\(/.test(line)) continue;
        const fromMatch = line.match(/from\s*["']([^"']*)["']/);
        const directMatch = !fromMatch ? line.match(/import\s*["']([^"']*)["']/) : null;
        const specifier = fromMatch ? fromMatch[1] : (directMatch ? directMatch[1] : null);
        importLines.push({ line: index + 1, specifier, text: line.trim() });
      }
      const specifiers = importLines.map((imp) => imp.specifier);
      const expected = [...allowedSpecifiers].sort();
      const actual = [...specifiers].sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        fail(`scripts/build-desktop.mjs: the import specifier list must be exactly ${JSON.stringify(allowedSpecifiers)} (found ${JSON.stringify(specifiers)}); a new import is a new place for a side effect to spawn, so keep the list at these six`);
      }
    }

    // Rule 5: close the bound one level down.  ui-build-digest.mjs and
    // desktop-build-command.mjs must contain no spawn identifier at all,
    // including execFileSync.  ui-build-digest.mjs has its import list pinned to
    // node:crypto here; desktop-build-command.mjs has its import list pinned by
    // the data module rule above, so reuse that and do not duplicate it.
    {
      const spawnIdentifiers = ["execFileSync", "spawnSync", "execSync", "execFile", "spawn", "exec", "fork"];
      const checkNoSpawn = (rel, src) => {
        const s = stripStrings(stripComments(src));
        for (const [index, line] of s.split("\n").entries()) {
          for (const name of spawnIdentifiers) {
            if (new RegExp(`\\b${name}\\b`).test(line)) {
              fail(`${rel}:${index + 1}: a spawn identifier "${name}" is not permitted in ${rel} (the data module the build imports must not spawn, so remove it)`);
              break;
            }
          }
        }
      };
      checkNoSpawn("scripts/ui-build-digest.mjs", read("scripts/ui-build-digest.mjs"));
      checkNoSpawn("scripts/desktop-build-command.mjs", read("scripts/desktop-build-command.mjs"));

      const uiStripped = stripComments(read("scripts/ui-build-digest.mjs"));
      const uiImports = [];
      for (const [index, line] of uiStripped.split("\n").entries()) {
        if (!/^\s*import\b/.test(line) || /^\s*import\s*\(/.test(line)) continue;
        const fromMatch = line.match(/from\s*["']([^"']*)["']/);
        const directMatch = !fromMatch ? line.match(/import\s*["']([^"']*)["']/) : null;
        const specifier = fromMatch ? fromMatch[1] : (directMatch ? directMatch[1] : null);
        const bindingsMatch = line.match(/\{([^}]*)\}/);
        const bindings = bindingsMatch ? bindingsMatch[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
        uiImports.push({ line: index + 1, specifier, bindings, text: line.trim() });
      }
      if (uiImports.length !== 1) {
        fail(`scripts/ui-build-digest.mjs: the import list must be exactly one entry (found ${uiImports.length}); the data module may import only node:crypto (for createHash), so remove extra imports or add the missing import`);
      } else {
        const imp = uiImports[0];
        if (imp.specifier !== "node:crypto") {
          fail(`scripts/ui-build-digest.mjs:${imp.line}: the import specifier must be "node:crypto" (found ${JSON.stringify(imp.specifier)}); any other module is a channel for a spawn or a varying value, so import only node:crypto`);
        }
        if (imp.bindings.length !== 1 || imp.bindings[0] !== "createHash") {
          fail(`scripts/ui-build-digest.mjs:${imp.line}: the import from node:crypto must name only "createHash" (found ${JSON.stringify(imp.bindings)}); any other binding is a channel for a varying value, so import only createHash`);
        }
      }
    }
  }

  // Step 4: every Tauri configuration file.
  // The Tauri CLI merges platform specific configuration automatically, so a
  // new file named tauri.macos.conf.json is an input even though nothing
  // references it.  Enumerate tauri*.conf.* and allow exactly the two canonical
  // names.  In every allowed file, the keys under build must be a subset of
  // frontendDist, devUrl, removeUnusedCommands.  features enables cargo
  // features, runner selects the build binary, and beforeBuildCommand,
  // beforeDevCommand, beforeBundleCommand run an arbitrary command around the
  // build, which can create the .cargo/config.toml this guard refuses to find
  // at rest.
  {
    const tauriConfRelDir = "apps/desktop/src-tauri";
    const allowedTauriConfNames = new Set(["tauri.conf.json", "tauri.wdio.conf.json"]);
    const tauriConfFiles = readdirSync(join(root, tauriConfRelDir)).filter((name) => /^tauri.*\.conf\./.test(name));
    for (const name of tauriConfFiles) {
      if (!allowedTauriConfNames.has(name)) {
        fail(`apps/desktop/src-tauri/${name}: only tauri.conf.json and tauri.wdio.conf.json are permitted Tauri configuration files; the Tauri CLI merges platform specific configuration automatically, so a file such as tauri.macos.conf.json is an input even though nothing references it, and it can set build.features to enable cargo features, build.runner to select the build binary, or a before*Command to run an arbitrary command around the build that can create the .cargo/config.toml this guard refuses to find at rest, so delete the file or rename it to one of the two allowed names`);
      }
    }
    const buildKeyEffects = {
      features: "enables cargo features (the wdio feature must never be enabled in a shipping build)",
      runner: "selects the build binary",
      beforeBuildCommand: "runs an arbitrary command around the build, which can create the .cargo/config.toml this guard refuses to find at rest",
      beforeDevCommand: "runs an arbitrary command around the build, which can create the .cargo/config.toml this guard refuses to find at rest",
      beforeBundleCommand: "runs an arbitrary command around the build, which can create the .cargo/config.toml this guard refuses to find at rest",
    };
    const allowedBuildKeys = new Set(["frontendDist", "devUrl", "removeUnusedCommands"]);
    for (const name of tauriConfFiles) {
      if (!allowedTauriConfNames.has(name)) continue;
      let conf;
      try {
        conf = JSON.parse(read(`apps/desktop/src-tauri/${name}`));
      } catch (error) {
        fail(`apps/desktop/src-tauri/${name}: could not parse Tauri configuration as JSON (${error instanceof Error ? error.message : String(error)}); the guard reads every Tauri configuration file, so it must be valid JSON`);
        continue;
      }
      const buildKeys = Object.keys(conf.build ?? {});
      for (const key of buildKeys) {
        if (!allowedBuildKeys.has(key)) {
          const effect = buildKeyEffects[key] ?? "is not one of the allowed build keys (frontendDist, devUrl, removeUnusedCommands)";
          fail(`apps/desktop/src-tauri/${name}: build key '${key}' is not permitted under build; ${effect}. Allowed build keys are frontendDist, devUrl and removeUnusedCommands only, so remove the key or move the value into the manifest where the guard can see it`);
        }
      }
    }
  }

  // Step 5: the build script is the one on disk.
  // package.build inside [package] can point cargo at a different build script,
  // and that lives inside a table the manifest already has.  The guard already
  // runs cargo metadata, so assert from it that the desktop package has exactly
  // one target of kind custom-build, and that its realpathed src_path is
  // apps/desktop/src-tauri/build.rs.  Use the same realpath comparison the
  // compile fail probe uses for the library target.  Do not add a substring
  // blacklist over build.rs: a build script can write bytes to stdout at
  // runtime, so a source text rule is a heuristic, not a proof, and Step 1
  // removes the reason to care because an injected cfg no longer disarms
  // anything.
  if (rootPackage) {
    const customBuildTargets = rootPackage.targets.filter((t) => Array.isArray(t.kind) && t.kind.includes("custom-build"));
    if (customBuildTargets.length !== 1) {
      fail(`apps/desktop/src-tauri/Cargo.toml: the desktop package must have exactly one custom-build target; found ${customBuildTargets.length}. package.build inside [package] can point cargo at a different build script, and a second custom-build target (or none) is how that surfaces in cargo metadata, so set package.build to "build.rs" or remove the key so cargo uses build.rs by default`);
    } else {
      const expectedReal = realpathIfExists(join(root, "apps/desktop/src-tauri/build.rs"));
      const actualReal = realpathIfExists(customBuildTargets[0].src_path);
      if (expectedReal == null || actualReal == null || expectedReal !== actualReal) {
        const expectedText = expectedReal ?? "(missing apps/desktop/src-tauri/build.rs)";
        const actualText = actualReal ?? `(missing ${customBuildTargets[0].src_path})`;
        fail(`apps/desktop/src-tauri/build.rs: the package's custom-build target src_path must resolve to apps/desktop/src-tauri/build.rs; expected ${expectedText}, got ${actualText}. package.build inside [package] can point cargo at a different build script, so the guard asserts the build script on disk is the one cargo uses, using the same realpath comparison the compile fail probe uses for the library target; set package.build to "build.rs" or remove the key`);
      }
    }
  }

  return failures;
}
