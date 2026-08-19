/**
 * One JSON spelling for one value.
 *
 * A result is identified by the digest of its bytes, so the same answer must
 * always produce the same bytes. Object key order is not meaningful in JSON but
 * is meaningful to a hash, so keys are sorted here.
 *
 * Anything JSON cannot carry honestly is refused rather than coerced: an
 * infinite number would be written as `null`, and a stored `null` claiming to
 * be a number is a lie about what the source said.
 */
const encode = (value: unknown): string | undefined => {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const encoded = encode(item);
      if (encoded === undefined) return undefined;
      items.push(encoded);
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const encoded = encode((value as Record<string, unknown>)[key]);
      // A missing member is left out, exactly as `JSON.stringify` leaves it out.
      if (encoded === undefined) { if ((value as Record<string, unknown>)[key] === undefined) continue; return undefined; }
      parts.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${parts.join(",")}}`;
  }
  return undefined;
};

export const canonicalJson = (value: unknown): string | undefined => encode(value);
