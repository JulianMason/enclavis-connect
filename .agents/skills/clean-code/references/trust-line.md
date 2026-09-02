# Trust-Line Decision Guide

## Classify the guarantee before deleting a check

| Observation | Required response |
| --- | --- |
| HTTP body, file, environment value, queue payload, plugin result, foreign-process output, or raw storage not already decoded by a trusted typed adapter enters | Decode at the ingress/adapter owner into a precise owner type. Map representation failures there. |
| A caller already receives that owner type | Carry it through the internal interface. Do not parse, reflect, clone, serialize, or widen it merely to distrust it again. |
| A value crosses serialization, an independently versioned protocol, a foreign callback, uncontrolled mutation, or untrusted storage | Treat the returned representation as a new ingress and decode at its new owner. |
| A selected business branch needs a stricter invariant | Refine once when the branch is selected, return the stronger type, and carry that result. |
| A command changes domain state | Enforce the state-transition invariant at the entity/value-object/command owner even when the command shape was decoded earlier. |
| A sensitive effect occurs | Resolve current authority, policy, idempotency, concurrency, and recovery rules at the effect owner. These facts may change after decoding. |
| Two checks reach the same safe outcome through independent failure detection or owners | Keep both until evidence shows they cover the same trigger and failure trajectory. Defense-in-depth is not duplicate shape validation. |
| A value is a typed domain union | Narrow or exhaustively switch on its discriminant. This is domain control flow, not representation decoding. |
| A helper only rechecks, rewraps, or forwards a typed value or parser options | Inline/delete it, or deepen the actual owner if it is leaking knowledge to callers. Do not replace it with another abstraction. |

## What counts as a precise domain type

The type must preserve the information gained by decoding or construction. Prefer product,
sum/discriminated-union, and collection types when their structure already makes the invalid state
unrepresentable. Use an owner-controlled opaque/branded value or smart constructor only for a real
invariant that structure cannot express, such as a normalized identifier or bounded quantity.

A renamed dictionary, DTO, or alias to `unknown` is not a domain type. Neither is a mutable object
whose invariant can be broken by arbitrary callers. Keep invariant-changing mutation behind the
owner or return a new valid value.

## Fail these lineage smells

- The same schema/parser is called in consecutive internal layers.
- A successful validation returns `void`/`boolean`, or its refined result is discarded.
- A decoded value is widened to `unknown`, `object`, `Record<string, unknown>`, a generic payload,
  or JSON and then recovered later.
- A generic predicate produces `T & primitive`, or `tagOf`/reflection substitutes for a legitimate
  decoder to satisfy lint.
- Every layer adds optional-field checks to the same broad payload.
- A loop repeatedly parses a configuration or domain object that did not cross a trust line.
- Callers must supply parser options, storage representation, ordering steps, or error-normalization
  details one owner could hide.

## Sources

- Parsing should return and preserve a refined value; checking raw data and continuing with the raw
  representation discards the proof and leads to repeated or "shotgun" validation.
  [Parse, don't validate](https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/)
- TypeScript flow analysis narrows values already represented by compatible types. A type predicate
  is not runtime proof that an arbitrary foreign representation satisfies a full domain contract.
  [TypeScript narrowing handbook](https://www.typescriptlang.org/docs/handbook/2/narrowing)
- Deep modules hide knowledge behind a small interface; pass-through layers and information leakage
  make every caller learn more.
  [Stanford modular-design notes](https://web.stanford.edu/~ouster/cgi-bin/cs190-winter18/lecture.php%3Ftopic%3DmodularDesign)

These principles never license removing a distinct security, policy, freshness, concurrency, or
domain-transition guarantee.
