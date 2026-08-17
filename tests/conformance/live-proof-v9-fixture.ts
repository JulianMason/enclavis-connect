import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pidDomainCommandKind } from "../../scripts/live-proof-ownership.mjs";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

export const passMeasurementV9 = (baseMeasurement: () => Record<string, any>) => {
  const measurement = baseMeasurement();
  const digest = (pid: number) => pid === 10 ? sha("app") : pid === 11 ? sha("sidecar") : sha("webkit");
  const starts = (pid: number) => pid === 12 ? 100 : 1;
  const serviceLabel = "com.apple.WebKit.WebContent.9A98D019-E266-4F9A-B01D-6CB88BE50752";
  const observation = (captureId: string) => ({ capture_id: captureId, captured_at: "2026-01-01T00:00:00.000Z", app_pid: 10, command_kind: pidDomainCommandKind, command_exit_status: 0, service_rows: [{ pid: 12, label: serviceLabel }], global_before: [{ pid: 12, command_basename: "WebKit.WebContent", process_start_identity: 100 }, { pid: 90, command_basename: "WebKit.WebContent", process_start_identity: 200 }], global_after: [{ pid: 12, command_basename: "WebKit.WebContent", process_start_identity: 100 }, { pid: 90, command_basename: "WebKit.WebContent", process_start_identity: 200 }], macos: { product_version: "14.0", build: "test" } });
  const endpoint = (captureId: string) => ({ observation: observation(captureId), global_before: [12, 90], global_after: [12, 90], owned_webkit_services: [{ pid: 12, role: "WebContent" }], tauri_descendant_pids: [], foreign_webkit_pids: [90], capture_comparison: { stable: true, violations: [] } });
  const comparison = { stable: true, violations: [] };
  const sample = (pid: number) => ({ pid, ppid: 1, rss_bytes: 1, cpu_percent: 0, process_start_identity: starts(pid), executable_sha256: digest(pid) });
  const before = [10, 11, 12].map(sample);
  const after = [10, 11, 12].map(sample);
  const rusageSamples = [10, 11, 12].map((pid) => ({ pid, process_start_identity: starts(pid), executable_sha256: digest(pid), phys_footprint_bytes: 1, disk_read_bytes: 0, disk_write_bytes: 0 }));
  measurement.schema = "C0IdleResourceMeasurementV2";
  delete measurement.webkit_child_pids;
  Object.assign(measurement, { owned_webkit_pids: [12], tauri_descendant_pids: [], roles: { "10": "tauri", "11": "connectd", "12": "webkit-webcontent" }, before, after });
  measurement.per_pid_deltas = [10, 11, 12].map((pid) => ({ pid, process_start_identity_before: starts(pid), process_start_identity_after: starts(pid), executable_sha256_before: digest(pid), executable_sha256_after: digest(pid), disk_read_bytes_before: 0, disk_read_bytes_after: 0, disk_read_bytes_delta: 0, disk_write_bytes_before: 0, disk_write_bytes_after: 0, disk_write_bytes_delta: 0 }));
  measurement.quiescence = { baseline_processes: [], baseline_rusage: { available: true, samples: rusageSamples, by_pid: Object.fromEntries(rusageSamples.map((entry) => [entry.pid, entry])) }, streak_ms: 5000, outcome: "accepted" };
  measurement.footprint = { available: true, samples: rusageSamples.map(({ pid, process_start_identity, phys_footprint_bytes }) => ({ pid, process_start_identity, phys_footprint_bytes })), total_phys_footprint_bytes: 3 };
  measurement.network = { available: true, count: 0, observed_count: 1, allowed_loopback_count: 1, connections: ["pid=11 loopback=true listening=true"], observations: [{ pid: 11, loopback: true, listening: true }] };
  measurement.process_attribution = { method: "launchd_pid_domain", status: "attributed", before: endpoint("before"), after: endpoint("after"), owned_comparison: comparison, foreign_comparison: comparison, outcome: "accepted" };
  measurement.window_comparison = comparison;
  return measurement;
};

export const makeCurrentV9RichPass = (makeCurrentRichPass: () => { bundle: string }) => {
  const fixture = makeCurrentRichPass();
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const measurement = passMeasurementV9(() => manifest.resource_measurement);
  manifest.schema = "LiveProofV9";
  delete manifest.resource_measurement;
  writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), `${JSON.stringify(measurement)}\n`);
  const acceptancePath = join(fixture.bundle, "evidence/acceptance-observations.json");
  const acceptance = JSON.parse(readFileSync(acceptancePath, "utf8"));
  acceptance.listener_observations.initial = { ...acceptance.listener_observations.initial, ...measurement.network };
  manifest.acceptance_observations = acceptance;
  writeFileSync(acceptancePath, `${JSON.stringify(acceptance)}\n`);
  const digest = (path: string) => sha(readFileSync(join(fixture.bundle, path)).toString());
  manifest.evidence_files = manifest.evidence_files.map((entry: { path: string }) => ["evidence/resource-measurement.json", "evidence/acceptance-observations.json"].includes(entry.path) ? { ...entry, sha256: digest(entry.path) } : entry);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return fixture;
};
