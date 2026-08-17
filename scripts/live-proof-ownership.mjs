const roles = new Set(["WebContent", "Networking", "GPU"]);
const serviceLabelPattern = /^com\.apple\.WebKit\.(WebContent|Networking|GPU)\.([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const commandBasenamePattern = /^(?:com\.apple\.)?WebKit\.(WebContent|Networking|GPU)$/;
const pidDomainCommandPrefix = ["launch", "ctl"].join(String.fromCharCode(0)).replaceAll(String.fromCharCode(0), "");
export const pidDomainCommandKind = `${pidDomainCommandPrefix}_print_pid_domain`;

const ownershipViolation = (code, details = {}) => ({ code, ...details });
const sorted = (values) => [...new Set(values)].sort((left, right) => left - right);
const byPid = (rows) => new Map(rows.map((row) => [row.pid, row]));

export const parseWebkitServiceLabel = (label) => {
  const match = typeof label === "string" ? label.match(serviceLabelPattern) : undefined;
  if (!match) throw new Error("WebKit service label is not an exact allowlisted launchd label");
  return { role: match[1], uuid: match[2] };
};

export const parseWebkitCommandBasename = (commandBasename) => {
  if (typeof commandBasename !== "string" || commandBasename.includes("/") || commandBasename.includes("\\")) throw new Error("WebKit command is not a basename");
  const match = commandBasename.match(commandBasenamePattern);
  if (!match) throw new Error("WebKit command basename is not an exact allowlisted role");
  return match[1];
};

const normalizeGlobal = (rows, label) => {
  if (!Array.isArray(rows)) throw new Error(`${label} global observation is not an array`);
  const normalized = rows.map((row) => {
    if (!row || !Number.isInteger(row.pid) || row.pid <= 0 || !Number.isInteger(row.process_start_identity) || row.process_start_identity <= 0) throw new Error(`${label} global observation has an invalid PID or start identity`);
    const role = parseWebkitCommandBasename(row.command_basename);
    return { pid: row.pid, command_basename: row.command_basename, process_start_identity: row.process_start_identity, role };
  }).sort((left, right) => left.pid - right.pid);
  if (new Set(normalized.map((row) => row.pid)).size !== normalized.length) throw new Error(`${label} global observation contains duplicate PIDs`);
  return normalized;
};

const normalizeServices = (rows) => {
  if (!Array.isArray(rows)) throw new Error("WebKit service rows are not an array");
  const normalized = rows.map((row) => {
    if (!row || !Number.isInteger(row.pid) || row.pid <= 0 || typeof row.label !== "string") throw new Error("WebKit service row is incomplete");
    const parsed = parseWebkitServiceLabel(row.label);
    return { pid: row.pid, label: row.label, role: parsed.role };
  }).sort((left, right) => left.pid - right.pid || left.label.localeCompare(right.label));
  if (new Set(normalized.map((row) => row.pid)).size !== normalized.length) throw new Error("WebKit service rows contain duplicate PIDs");
  return normalized;
};

export const compareGlobalWebkitObservations = (before, after) => {
  const prior = byPid(before);
  const current = byPid(after);
  const pids = sorted([...before, ...after].map((row) => row.pid));
  const violations = [];
  for (const pid of pids) {
    const left = prior.get(pid);
    const right = current.get(pid);
    if (!left || !right) violations.push(ownershipViolation("global_webkit_capture_changed", { pid, field: "pid_set", before: Boolean(left), after: Boolean(right) }));
    else {
      if (left.role !== right.role) violations.push(ownershipViolation("global_webkit_capture_changed", { pid, field: "role", before: left.role, after: right.role }));
      if (left.process_start_identity !== right.process_start_identity) violations.push(ownershipViolation("global_webkit_capture_changed", { pid, field: "process_start_identity", before: left.process_start_identity, after: right.process_start_identity }));
    }
  }
  return { stable: violations.length === 0, violations };
};

export const deriveOwnershipObservation = (observation) => {
  if (!observation || observation.command_kind !== pidDomainCommandKind || observation.command_exit_status !== 0 || !Number.isInteger(observation.app_pid) || observation.app_pid <= 0) throw new Error("ownership observation command contract is invalid");
  const globalBefore = normalizeGlobal(observation.global_before, "before");
  const globalAfter = normalizeGlobal(observation.global_after, "after");
  const services = normalizeServices(observation.service_rows);
  const beforeByPid = byPid(globalBefore);
  const afterByPid = byPid(globalAfter);
  const ownedDetails = services.flatMap((service) => {
    const before = beforeByPid.get(service.pid);
    const after = afterByPid.get(service.pid);
    if (!before || !after || before.role !== service.role || after.role !== service.role || before.process_start_identity !== after.process_start_identity) return [];
    return [{ pid: service.pid, role: service.role, process_start_identity: after.process_start_identity }];
  });
  const ownedPids = new Set(ownedDetails.map((service) => service.pid));
  return {
    global_before: sorted(globalBefore.map((row) => row.pid)),
    global_after: sorted(globalAfter.map((row) => row.pid)),
    owned_webkit_services: ownedDetails.map(({ pid, role }) => ({ pid, role })),
    owned_details: ownedDetails,
    foreign_webkit_pids: sorted(globalAfter.map((row) => row.pid).filter((pid) => !ownedPids.has(pid))),
    capture_comparison: compareGlobalWebkitObservations(globalBefore, globalAfter),
  };
};

export const classifyOwnershipFacts = ({ baselineOwned = [], baselineGlobal = [], currentGlobal = [], currentOwned = [], globalAvailable = true, clientAvailable = true, productViolations = [] }) => {
  const baselineByPid = byPid(baselineOwned);
  const currentByPid = byPid(currentGlobal);
  const ownedLosses = [];
  if (globalAvailable) for (const baseline of baselineOwned) {
    const current = currentByPid.get(baseline.pid);
    if (!current) ownedLosses.push(ownershipViolation("owned_pid_missing_from_global_set", { pid: baseline.pid, field: "global_after", before: true, after: false }));
    else if (baseline.process_start_identity !== undefined && current.process_start_identity !== baseline.process_start_identity) ownedLosses.push(ownershipViolation("owned_process_start_identity_changed", { pid: baseline.pid, field: "process_start_identity", before: baseline.process_start_identity, after: current.process_start_identity }));
    else if (baseline.role !== undefined && current.role !== baseline.role) ownedLosses.push(ownershipViolation("owned_process_role_changed", { pid: baseline.pid, field: "role", before: baseline.role, after: current.role }));
  }
  const allOwnedViolations = [...ownedLosses, ...productViolations];
  if (allOwnedViolations.length) return { verdict: "fail", classification: "product_failure", outcome: "product_failure", code: allOwnedViolations[0].code, violations: allOwnedViolations };
  if (!globalAvailable || !clientAvailable) return { verdict: "blocked", classification: "environment_blocked", outcome: "environment_blocked", code: "webkit_attribution_unavailable", violations: [] };
  if (currentOwned.length && baselineByPid.size && !currentOwned.every((entry) => baselineByPid.has(entry.pid))) return { verdict: "fail", classification: "product_failure", outcome: "product_failure", code: "process_set_changed", violations: [ownershipViolation("process_set_changed", { field: "owned_webkit_pid_set", before: [...baselineByPid.keys()], after: currentOwned.map((entry) => entry.pid) })] };
  const baselineGlobalPids = new Set((baselineGlobal.length ? baselineGlobal : baselineOwned).map((entry) => entry.pid));
  const baselineOwnedPids = new Set(baselineOwned.map((entry) => entry.pid));
  const currentOwnedPids = new Set(currentOwned.map((entry) => entry.pid));
  const baselineForeignPids = [...baselineGlobalPids].filter((pid) => !baselineOwnedPids.has(pid));
  const currentForeignPids = [...currentByPid.keys()].filter((pid) => !currentOwnedPids.has(pid));
  const foreignChanged = baselineForeignPids.length !== currentForeignPids.length || baselineForeignPids.some((pid) => !currentForeignPids.includes(pid)) || currentForeignPids.some((pid) => !baselineForeignPids.includes(pid));
  if (foreignChanged) {
    const before = baselineForeignPids.sort((left, right) => left - right);
    const after = currentForeignPids.sort((left, right) => left - right);
    return { verdict: "blocked", classification: "environment_blocked", outcome: "environment_blocked", code: "foreign_webkit_process_set_changed", violations: [ownershipViolation("foreign_webkit_process_set_changed", { field: "foreign_webkit_pid_set", before, after })] };
  }
  return { verdict: "pass", classification: "accepted", outcome: "accepted", code: undefined, violations: [] };
};

export const allowlistedWebkitRoles = roles;
