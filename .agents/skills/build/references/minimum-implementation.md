# Minimum implementation

Use this construction contract whenever `$build` or bounded `$clean-code` repair chooses an
implementation form. It minimizes the implementation that satisfies an accepted WriterPacket or
known owner-local repair; it never reopens, weakens, or silently narrows the required behaviour.

## Authority

The approved plan, WriterPacket, canonical owner, caller-to-visible path, named fault models, and
required correctness, security, policy, accessibility, recovery, performance, and evidence
obligations remain authoritative. Necessary explicit complexity stays explicit.

This is not a callable skill, mode, review stage, report, score, hook, or delivery artifact.

## Decision ladder

Trace the current owner and real execution path first. For every proposed function, branch, type,
module, dependency, state holder, compatibility path, fallback, or test seam, stop at the first
rung that fully satisfies the required semantics:

1. **Necessity.** Is the construct required by the accepted scope or a named obligation?
2. **Existing owner.** Can the canonical owner or an existing caller-to-visible path already
   express the behaviour without another state path or compatibility twin?
3. **Standard library.** Does the standard library provide the exact required semantics?
4. **Native platform.** Does an already-supported platform capability provide them without a new
   owner, portability layer, or weaker guarantee?
5. **Admitted dependency.** Does an already-installed, pinned, permitted dependency provide them
   without broadening authority, lifecycle, runtime, or failure behaviour?
6. **Direct owner-local expression.** Can the requirement remain clear inside the existing owner
   without a new abstraction or public interface?
7. **Minimum new implementation.** Only then add the smallest new code or abstraction that
   preserves every invariant and named fault model.

Partial reuse that requires an alternate owner, fallback implementation, or compatibility twin is
not reuse. An existing dependency is not automatically preferable to small owner-local code; it
must actually match the contract.

## Construction rules

- Fix repeated symptoms once at their deepest lawful owner.
- Prefer deletion before addition.
- Delete displaced implementations, aliases, fallbacks, exports, configuration, and obsolete
  tests in the same cutover.
- A new dependency or abstraction must hide meaningful complexity that would otherwise remain in
  at least two real callers, implementations, or adapters.
- Preserve distinct fault-model evidence. Do not replace several meaningful checks with one
  aggregate check merely because it is shorter.
- Do not optimize for one line, fewest files, raw lines of code, fewest tests, or one runnable
  check.
- Do not collapse explicit authority, security, policy, accessibility, recovery, concurrency, or
  terminal states to make the patch look smaller.
- Explain retained necessary complexity instead of hiding it behind generic dispatch, data tables,
  reflection, casts, wrappers, or helpers.

Record the selected rationale in the existing trace or OwnerPatch evidence when the change adds a
dependency, module, public or cross-owner interface, state holder, compatibility path, or retained
exception. Do not add another report or schema field.
