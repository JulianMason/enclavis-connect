const hostPathPattern = /\/(?:Users|private|var|tmp|Volumes|Applications|Library|System|opt|usr|bin|sbin)\S*/g;

export const containsHostPath = (value) => {
  hostPathPattern.lastIndex = 0;
  return hostPathPattern.test(typeof value === "string" ? value : JSON.stringify(value));
};
export const redactHostPaths = (value) => value.replace(hostPathPattern, "<absolute-path-redacted>");
