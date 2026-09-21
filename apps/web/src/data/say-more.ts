/** A person reads the host, not the whole address. */
export const hostOf = (address?: string | null): string =>
  String(address ?? "").replace(/^https?:\/\//, "").split("/")[0] || "the endpoint";

/** Some words in a flow depend on what was picked a step ago, so a title may
 *  be a sentence or a way of writing one. */
export const say = <T, V>(what: T | ((value: V) => T), value?: V): T =>
  (typeof what === "function" ? (what as (v: V) => T)(value as V) : what);
