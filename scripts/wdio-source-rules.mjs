// The wdio source rules are pure text over two files (lib.rs and main.rs)
// and depend only on `read` and `fail`.  They were extracted from
// scripts/lightweight-guard.mjs at the seam between the cargo metadata block
// (process execution, workspace identity, shared state) and the UI rules.
//
// Three claims, stated separately because only together are they worth anything:
//
//   the source rule    the backstop is PRESENT, CANONICAL and AT BYTE ZERO,
//                      so nothing encloses it
//   the probe          the build with the feature on actually FAILS, which is
//                      liveness, not origin
//   still open         the build INPUTS are not yet pinned, so a proc macro can
//                      still forge the probe's record and a manifest can still
//                      add code to the compilation.  That is the next slice.

export function checkWdioSourceRules(root, read) {
  const failures = [];
  const fail = (message) => failures.push(message);

  // The registration rule reads both src/lib.rs and src/main.rs directly (the
  // probe says nothing about registrations: it runs feature-on, never the
  // shipping build).  main.rs is two lines today, but an ungated plugin call
  // added there passes the lib.rs-only scan; it would still fail to compile in
  // a feature-off release, so severity is low -- a blind file, not a silent ship.
  // Fix 2: the non-blank line immediately above each gate attribute must not
  // start with `#`, `/` or `*`, and must not end with `]` (covers #[, # [, //,
  // ///, /*, */, a `*` block-comment body, and the closing `]` of a multi-line
  // attribute).  The previous `#[`-only rule was defeated by a // comment, a ///
  // doc, a space in # [cfg(any())], and a multi-line attribute -- each measured
  // in a scratch crate where the registration was removed while the guard stayed
  // clean.  Refuse the position rather than modelling comments (the next spelling
  // wins); this refuses a legitimate doc comment above a gate, because the guard
  // cannot tell a plain comment from one hiding an attribute.  The real file
  // passes: the lines above the two gates are let-builder assignments ending `;`.
  const stackedAttributeAbove = (lines, index) => {
    for (let j = index - 1; j >= 0; j--) {
      const trimmed = lines[j].trim();
      if (trimmed !== "") {
        if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("*") || trimmed.endsWith("]")) {
          return { line: j, text: trimmed };
        }
        return null;
      }
    }
    return null;
  };
  // 4b: this is a canonical-text policy over the source of one file, not proof
  // that no ungated use of tauri_plugin_wdio or tauri_plugin_wdio_webdriver
  // exists.  Every line matching the bare identifier
  // /\btauri_plugin_wdio(?:_webdriver)?\b/ must be exactly one of the two
  // canonical registration lines, compared as trimmed text, and its immediately
  // preceding non-blank line must be the canonical gate attribute
  // #[cfg(all(debug_assertions, feature = "wdio"))].  Whitespace is tolerated
  // around = and after the comma (rustfmt may re-space an attribute).  The
  // condition is not negotiable: debug_assertions is the point.  This is not a
  // count: a count breaks when a plugin call is added or removed, and does not
  // say what is wrong.  The old rule triggered on the literal adjacent text
  // tauri_plugin_wdio::, so a block comment between the identifier and the ::
  // compiled invisibly while the guard stayed clean.  Scanning for the bare
  // identifier and requiring the whole line to be canonical makes that
  // impossible: a non-canonical spelling is refused rather than ignored.  The
  // preceding-line rule is deliberately narrow: it refuses a correct file in
  // several ways, each a one-line reformat to satisfy, and never accepts a wrong
  // one.  The false rejections are: a rustfmt continuation line, a comment or
  // string containing the identifier, a use inside a gated mod, a reordered
  // all(...), and an attribute or comment placed between the cfg and the item.
  // Widening towards real Rust syntax would mean a parser, and this guard's
  // whole shape is the opposite decision.  Fix 2: the non-blank line above each
  // gate attribute must not start with `#`, `/` or `*` or end with `]` -- a
  // stacked #[cfg(any())] disables the item while the guard still finds the gate
  // and registration text.  A reviewer raised a gated alias import with an
  // ungated call (use tauri_plugin_wdio::init as wdio_init; then wdio_init()).
  // Two independent facts close it: in an ordinary release build (feature off)
  // the gated import is compiled out, so the ungated call fails error[E0425]
  // (cargo exit 101); and the guard separately rejects the use line because it
  // contains tauri_plugin_wdio and fails the canonical-line check below.  The
  // earlier wording framed the compiled-out import as the guard's mechanism --
  // the wrong mechanism (the guard reads text), though it is the real cause of
  // the E0425.  Both hold, independently.
  const gateAttr = /^#\[\s*cfg\s*\(\s*all\s*\(\s*debug_assertions\s*,\s*feature\s*=\s*"wdio"\s*\)\s*\)\s*\]\s*$/;
  const canonicalRegistrationLines = new Set([
    "let builder = builder.plugin(tauri_plugin_wdio::init());",
    "let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());",
  ]);
  for (const rustFile of ["apps/desktop/src-tauri/src/lib.rs", "apps/desktop/src-tauri/src/main.rs"]) {
    const rustLines = read(rustFile).split("\n");
    for (let i = 0; i < rustLines.length; i++) {
      if (!/\btauri_plugin_wdio(?:_webdriver)?\b/.test(rustLines[i])) continue;
      const trimmed = rustLines[i].trim();
      let prevNonBlank = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (rustLines[j].trim() !== "") { prevNonBlank = j; break; }
      }
      if (!canonicalRegistrationLines.has(trimmed)) {
        fail(`${rustFile}:${i + 1}: a line naming tauri_plugin_wdio or tauri_plugin_wdio_webdriver is not one of the two canonical registration lines ('${trimmed}'); the registration must be written in the canonical single-line form directly under the gate (let builder = builder.plugin(tauri_plugin_wdio::init()); or the _webdriver variant); a non-canonical spelling is refused rather than ignored, because the old trigger on the literal adjacent text tauri_plugin_wdio:: missed a block comment between the identifier and the ::`);
      } else if (prevNonBlank === -1 || !gateAttr.test(rustLines[prevNonBlank].trim())) {
        fail(`${rustFile}:${i + 1}: a canonical registration line is not on the line immediately after the #[cfg(all(debug_assertions, feature = "wdio"))] gate attribute; the registration must be written in the canonical single-line form directly under the gate, with the gate attribute as the immediately preceding non-blank line`);
      } else {
        const stackedGate = stackedAttributeAbove(rustLines, prevNonBlank);
        if (stackedGate) {
          fail(`${rustFile}:${prevNonBlank + 1}: the non-blank line immediately above the #[cfg(all(debug_assertions, feature = "wdio"))] gate attribute starts with '#', '/' or '*' or ends with ']' ('${stackedGate.text}'); a stacked cfg attribute can disable the item (e.g. #[cfg(any())] is always false, so Rust removes the registration while the guard still finds the gate and the canonical line), and the guard cannot tell a comment that is only a comment from a comment that hides an attribute above it, so it refuses the shape`);
        }
      }
    }
  }

  // The backstop position rule reads apps/desktop/src-tauri/src/lib.rs directly.
  // The compile-fail probe in scripts/compile-fail-probe.mjs is a liveness
  // check, not an authentication control (a proc macro in the same unit can
  // write a record onto cargo's JSON stdout), so the source question is asked
  // here.  The rule is: line 1 equals the gate line exactly, line 2 equals the
  // const line exactly, and the const name appears exactly once in the whole
  // file.  No searching, no previous-non-blank walk, no stacked-attribute
  // helper for the backstop, no depth counting, no mask.  Nothing can precede
  // byte zero, so nothing can enclose the backstop: not an opening brace
  // (vector 1), not a block comment (vector 3), not a raw string (vector 4),
  // not a discard macro (vector 5), not an inner attribute (vector 6).  The
  // const uses `()` and a string literal, both primitives that go through
  // neither the extern prelude nor any macro, so a manifest rename of `core`
  // (vector 2) cannot shadow them.  The backstop is compared byte for byte at
  // line 1 and line 2, so a CRLF checkout would fail the gate for a reason the
  // old message did not name; the .gitattributes rule at the repository root
  // pins line endings to LF so a CRLF checkout cannot happen, and the byte zero
  // failure below now says which of the three cases it is (a byte order mark, a
  // carriage return, or genuinely different text) instead of one message for
  // all three.  This does not stop debug_assertions being switched on, which
  // would leave the backstop present but inert: the manifest route
  // ([profile.release]) and the environment route (the rustflags variables
  // refused by presence in the lightweight guard) are covered by other rules,
  // and the shipping command route (scripts/build-desktop.mjs setting its own
  // CARGO_ENCODED_RUSTFLAGS on the tauri build child) is covered by
  // scripts/desktop-shipping-rules.mjs.
  const backstopGateLine = '#[cfg(all(feature = "wdio", any(feature = "shipping", not(debug_assertions))))]';
  const backstopConstLine = 'const WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD: () = "the wdio test feature must never be enabled in a shipping or non-debug build";';
  const backstopConstName = "WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD";
  {
    const rustFile = "apps/desktop/src-tauri/src/lib.rs";
    const rustLines = read(rustFile).split("\n");
    if (rustLines[0] !== backstopGateLine) {
      const firstLine = rustLines[0] ?? "";
      let classification;
      if (firstLine.startsWith("\uFEFF")) {
        classification = "a byte order mark (U+FEFF) at byte zero before the backstop";
      } else if (firstLine.endsWith("\r")) {
        classification = "a carriage return at the end of line 1 (CRLF line endings; the .gitattributes rule pins line endings to LF so a CRLF checkout cannot fail this gate silently, but the backstop is compared byte for byte and a CR is not part of the gate line)";
      } else {
        classification = `genuinely different text (expected '${backstopGateLine}', got '${firstLine}')`;
      }
      fail(`${rustFile}:1: line 1 must be the backstop gate attribute exactly; the mismatch is ${classification}; the backstop must be at byte zero so nothing can enclose it (an opening brace, a block comment, a raw string, a discard macro or an inner attribute above it would all disable it while the text remains)`);
    }
    if (rustLines[1] !== backstopConstLine) {
      fail(`${rustFile}:2: line 2 must be the backstop const line exactly ('${backstopConstLine}'); the backstop uses () and a string literal, both primitives that go through neither the extern prelude nor any macro, so a manifest rename of core cannot shadow them`);
    }
    const nameCount = rustLines.filter((line) => line.includes(backstopConstName)).length;
    if (nameCount !== 1) {
      fail(`${rustFile}: the backstop const name '${backstopConstName}' appears ${nameCount} times; it must appear exactly once (in the const declaration at line 2), so a decoy declaration or a reference elsewhere is refused`);
    }
  }

  return failures;
}
