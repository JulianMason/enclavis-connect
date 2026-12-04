/** One trust setting as the Trust page shows it. A duration is milliseconds, a count a number, and null is Never or no limit. */
export type TrustValueV1 = boolean | number | null;
export interface TrustSettingV1 {
  readonly key: string;
  readonly label: string;
  readonly kind: "switch" | "duration" | "count";
  /** Connect's own default. */
  readonly value: TrustValueV1;
  readonly levels: readonly ("home" | "harness" | "connection" | "schedule")[];
  readonly looser: "off" | "on" | "longer" | "shorter" | "none";
  /** Kept by the Connect window itself, such as Touch ID. */
  readonly window?: true;
  /** The shortest and longest value allowed, when the key has its own bounds. */
  readonly min?: number;
  readonly max?: number;
  /** Never or no limit is not a choice for this key. */
  readonly required?: true;
  /** One line under the label that says what the choice does. */
  readonly help?: string;
}
/** A stored choice: the person's own, or what a harness's own setting says, at one level. */
export interface TrustRowV1 { readonly scope: string; readonly key: string; readonly origin: "person" | "harness"; readonly value: TrustValueV1; readonly note?: string; readonly updatedAt: string }
export interface TrustReadV1 {
  readonly schema: "TrustReadV1";
  readonly settings: readonly TrustSettingV1[];
  readonly presets: readonly string[];
  /** What each preset sets for every harness, so the page can show which one is in force. */
  readonly presetValues?: Readonly<Record<string, Readonly<Record<string, TrustValueV1>>>>;
  /** What is in force for every harness. */
  readonly home: Readonly<Record<string, TrustValueV1>>;
  readonly rows: readonly TrustRowV1[];
  readonly harnesses: readonly { readonly agentId: string; readonly label: string }[];
  readonly connections: readonly { readonly connectionId: string; readonly label: string }[];
  /** What a harness's own setting suggests and Connect has not applied: read only means only the tools that read, on every connection. */
  readonly suggestions?: readonly { readonly agentId: string; readonly kind: "read_only"; readonly text: string }[];
}
/** One change on the Trust page: a value at one level, "inherit" to clear the person's own choice there, or a preset. */
export type TrustChangeV1 = { readonly scope: string; readonly key: string; readonly value: TrustValueV1 | "inherit" } | { readonly preset: string };

/** "9 hours", "2 minutes" or "Never", for a duration in force. */
export const durationWords = (value: TrustValueV1): string => {
  if (typeof value !== "number") return "Never";
  const minute = 60_000;
  const [size, unit] = value % (24 * 60 * minute) === 0 ? [value / (24 * 60 * minute), "day"] : value % (60 * minute) === 0 ? [value / (60 * minute), "hour"] : value % minute === 0 ? [value / minute, "minute"] : [Math.round(value / 1000), "second"];
  return `${size} ${unit}${size === 1 ? "" : "s"}`;
};
