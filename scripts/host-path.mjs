const hostPathPattern = /\/(?:Users|private|var|tmp|Volumes|Applications|Library|System|opt|usr|bin|sbin)\S*/g;
const serialiseForSearch = (value) => JSON.stringify(value) ?? String(value);

export const containsHostPath = (value) => {
  hostPathPattern.lastIndex = 0;
  return hostPathPattern.test(serialiseForSearch(value));
};
export const redactHostPaths = (value) => value.replace(hostPathPattern, "<absolute-path-redacted>");
