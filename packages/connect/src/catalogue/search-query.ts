import type { ResourceKindV1 } from "../contracts/types.js";
import { isWireObject, isWireText, type WireObject, type WireValue } from "../internal/agents/wire-value.js";

export interface CatalogueSearchQueryV1 {
  readonly text?: string;
  readonly resourceKind?: ResourceKindV1;
  readonly sourceLabel?: string;
  readonly cursor?: string;
}
type MutableCatalogueSearchQueryV1 = { -readonly [Key in keyof CatalogueSearchQueryV1]: CatalogueSearchQueryV1[Key] };

const exact = (value: WireObject, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

/** Canonical public Product Control parser; attachment-scoped search stays owner-internal. */
export const parseCatalogueSearchQuery = (value: WireValue | undefined): CatalogueSearchQueryV1 | undefined => {
  if (!isWireObject(value) || !exact(value, ["text", "resourceKind", "sourceLabel", "cursor"])) return undefined;
  if ((value.text !== undefined && !isWireText(value.text)) || (value.resourceKind !== undefined && value.resourceKind !== "model" && value.resourceKind !== "tool") || (value.sourceLabel !== undefined && !isWireText(value.sourceLabel)) || (value.cursor !== undefined && !isWireText(value.cursor))) return undefined;
  const query: MutableCatalogueSearchQueryV1 = {};
  if (value.text !== undefined) query.text = value.text;
  if (value.resourceKind !== undefined) query.resourceKind = value.resourceKind;
  if (value.sourceLabel !== undefined) query.sourceLabel = value.sourceLabel;
  if (value.cursor !== undefined) query.cursor = value.cursor;
  return query;
};
