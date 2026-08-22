/** Closed JSON value used at model-protocol boundaries after JSON parsing. */
export type WireValue = string | number | boolean | null | WireObject | readonly WireValue[];
export interface WireObject { [key: string]: WireValue | undefined }

export type WireInput = string | number | boolean | null | WireInputObject | readonly WireInput[] | undefined;
export interface WireInputObject { readonly [key: string]: WireInput }
const wireTag = (value: WireInput): string => Object.prototype.toString.call(value);

export const parseWireValue = (value: WireInput): WireValue | undefined => {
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

export const parseWireObject = (value: WireInput): WireObject | undefined => {
  const parsed = parseWireValue(value);
  return isWireObject(parsed) ? parsed : undefined;
};

export const isWireObject = (value: WireValue | undefined): value is WireObject => Object.prototype.toString.call(value) === "[object Object]";
export const isWireArray = (value: WireValue | undefined): value is readonly WireValue[] => Array.isArray(value);
export const isWireText = (value: WireValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
export const isWireNumber = (value: WireValue | undefined): value is number => Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(Number(value));
export const isWireBoolean = (value: WireValue | undefined): value is boolean => Object.prototype.toString.call(value) === "[object Boolean]";
