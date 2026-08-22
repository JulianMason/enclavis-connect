/** Closed JSON value used at model-protocol boundaries after JSON parsing. */
export type WireValue = string | number | boolean | null | WireObject | readonly WireValue[];
export interface WireObject { readonly [key: string]: WireValue | undefined }

export const isWireObject = (value: WireValue | undefined): value is WireObject => Object.prototype.toString.call(value) === "[object Object]";
export const isWireArray = (value: WireValue | undefined): value is readonly WireValue[] => Array.isArray(value);
export const isWireText = (value: WireValue | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";
export const isWireNumber = (value: WireValue | undefined): value is number => Object.prototype.toString.call(value) === "[object Number]" && Number.isFinite(Number(value));
export const isWireBoolean = (value: WireValue | undefined): value is boolean => Object.prototype.toString.call(value) === "[object Boolean]";
