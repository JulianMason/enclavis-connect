---
name: code-hygiene
description: Coordinate the AIHero architecture survey, clean-code repair, and configured anti-slop lint for brittle or over-defensive code. Use the survey first when ownership or interface depth is unclear; route focused repairs directly to clean-code. Do not use for new feature design or security review.
---

# Code Hygiene

Keep code cleanup from becoming a choice between a shallow patch and an unbounded redesign. This
skill owns routing only: the AIHero architecture survey (`improve-codebase-architecture`) owns
deep-module exploration, `clean-code` owns selected owner-local repair and proof, and configured
anti-slop lint is the mechanical verification backstop.

## Route the request

1. Establish anti-slop readiness before repair. If it is configured, include its lint command in
   candidate verification. If it is missing, invoke `$install-anti-slop` only as its explicit
   one-time setup workflow, with authorization for dependency/configuration changes; do not
   silently install or upgrade it during cleanup.
2. For a purely mechanical request against already configured anti-slop rules, run the configured
   verification only. Do not add architecture or semantic cleanup ceremony.
3. Use `$clean-code` directly when the user names one owner-local path and its interface/seam is
   already clear, including duplication, needless abstraction, unnecessary dependencies,
   fallbacks, structural excess, or missing same-cutover deletion. It establishes the baseline,
   preserves trusted types and independent defenses, applies the canonical minimum-implementation
   contract, makes the smallest repair, and proves the candidate.
4. Use the AIHero architecture survey (`$improve-codebase-architecture`) first when the request
   is broad, repeated, involves many
   shallow modules or expanding interfaces, or cannot identify the correct owner/seam without
   exploration. Give it the narrowest named area or pain point available.
5. Respect the architecture skill's stop condition: after its report, ask the user which candidate
   to explore. Do not invent an interface or begin cleanup before a candidate is selected.
6. Once selected, invoke `$clean-code` with that module, seam, and intended outcome. The
   architecture report is a hypothesis, not proof that behaviour may change. Apply clean-code's
   baseline, type-lineage, risk, interaction, test-disposition, and candidate-proof requirements.
7. Run the configured anti-slop lint on the candidate alongside clean-code's typecheck and
   baseline/risk probes. Repair a slice-owned finding at its owning seam; do not use a cast,
   generic guard, comment, or wrapper to launder it.

## Guardrails

- Do not run an architecture survey as ritual for a clearly scoped repair; it adds context without
  leverage.
- Do not bypass the architecture survey when ownership or interface depth is genuinely unclear.
- The AIHero architecture survey is conditional, not ceremonial: use it before structural cleanup,
  not before an already owner-local repair or from inside `$build`.
- Anti-slop runs as configured candidate lint; `$install-anti-slop` remains its one-time setup
  workflow and is not re-run as an installer once configured.
- Minimum implementation is not a route or mode. Build applies it during ordinary implementation;
  Clean Code applies it during bounded repair and independently diagnoses it during package review.
  This routing skill does not own or reproduce the contract.
- Never merge the two owned workflows into a new checklist, wrapper abstraction, or duplicate
  proof system. This skill only makes the handoff explicit.

## Completion proof

Report the selected route, its scope, the architecture candidate if one was selected, the
owner-local cleanup evidence, and the exact before/after checks. For an architecture-first run,
the report-and-selection stop is a valid intermediate outcome; it is not permission to change
code.
