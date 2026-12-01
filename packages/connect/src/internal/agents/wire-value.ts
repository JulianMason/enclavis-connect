/** Closed JSON value used at model-protocol boundaries after JSON parsing. */
export type WireValue = string | number | boolean | null | WireObject | readonly WireValue[];
export interface WireObject { [key: string]: WireValue | undefined }

export type WireInput = string | number | boolean | null | WireInputObject | readonly WireInput[] | undefined;
export interface WireInputObject { readonly [key: string]: WireInput }
const wireTag = (value: unknown): string => Object.prototype.toString.call(value);

export const parseWireValue = (value: unknown): WireValue | undefined => {
  if (value === null) return null;
  const tag = wireTag(value);
  if (tag === "[object String]") return String(value);
  if (tag === "[object Number]") return Number.isFinite(Number(value)) ? Number(value) : undefined;
  if (tag === "[object Boolean]") return Boolean(value);
  if (Array.isArray(value)) {
    const parsed: WireValue[] = [];
    for (const item of value) {
      const next = parseWireValue(item);
      if (next === undefined) return undefined;
      parsed.push(next);
    }
    return parsed;
  }
  if (tag !== "[object Object]") return undefined;
  const parsed: WireObject = {};
  // SAFETY: the tag check above establishes an object before its JSON members are read.
  const input = value as WireInputObject;
  for (const key of Object.keys(input)) {
    const next = parseWireValue(input[key]);
    if (next === undefined) return undefined;
    parsed[key] = next;
  }
  return parsed;
};

export const parseWireObject = (value: unknown): WireObject | undefined => {
  const parsed = parseWireValue(value);
  return isWireObject(parsed) ? parsed : undefined;
};

export const isWireObject = (value: WireValue | undefined): value is WireObject => Object.prototype.toString.call(value) === "[object Object]";
export const isWireArray = (value: WireValue | undefined): value is readonly WireValue[] => Array.isArray(value);
export const isWireText = (value: WireValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
export const isWireNumber = (value: WireValue | undefined): value is number => Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(Number(value));
export const isWireBoolean = (value: WireValue | undefined): value is boolean => Object.prototype.toString.call(value) === "[object Boolean]";

/** The image in a Chat image_url part: the media type and base64 bytes of a data URL, or any other address as it is. */
export const chatImage = (part: WireObject): { readonly mediaType: string; readonly data: string } | { readonly url: string } | undefined => {
  const url = isWireObject(part.image_url) ? part.image_url.url : part.image_url;
  if (part.type !== "image_url" || !isWireText(url)) return undefined;
  const inline = /^data:([^;,]+);base64,/.exec(url);
  return inline === null ? { url } : { mediaType: inline[1]!, data: url.slice(inline[0].length) };
};
