export const parseProcessTable = (text) => text.split("\n").map((line) => {
  const fields = line.trim().split(/\s+/);
  if (fields.length < 7 || !/^\d+$/.test(fields[0])) return undefined;
  return {
    pid: Number(fields[0]),
    startGeneration: fields.slice(1, 6).join(" "),
    executable: fields.slice(6).join(" "),
  };
}).filter(Boolean);

export const findTauriLease = (text, binary, realBinary = binary, pid) => {
  const candidates = new Set([binary, realBinary]);
  const entry = parseProcessTable(text).find((candidate) => (pid === undefined || candidate.pid === pid) && candidates.has(candidate.executable));
  if (!entry) return undefined;
  return { ...entry, serviceIdentity: `launch-services:${realBinary}` };
};

export const matchesTauriLease = (candidate, current) => current?.pid === candidate.pid && current?.executable === candidate.executable && current?.startGeneration === candidate.startGeneration && current?.serviceIdentity === candidate.serviceIdentity;
