import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type ChildLeaseMutation = "wrong_connection_id" | "wrong_connection_generation" | "wrong_request_nonce" | "wrong_purpose" | "wrong_requested_ttl" | "reversed_field_order" | "unrequested_field";
export type ChildProcessBehavior = "malformed_envelope" | "unknown_envelope" | "no_response" | "stderr_output" | "nonzero_exit" | "hang" | "wrong_health_correlation" | "wrong_negotiate_correlation" | "wrong_authorization_correlation";

export interface ChildFixtureOptions {
  readonly ignoreDenial?: boolean;
  readonly replayLease?: boolean;
  readonly childProcessIdentityDigest?: string;
  readonly trustGrantDigest?: string;
  readonly connectionId?: string;
  readonly requestedFieldNames?: readonly string[];
  readonly leaseMutation?: ChildLeaseMutation;
  readonly childBehavior?: ChildProcessBehavior;
  readonly invalidManifest?: boolean;
  readonly oauthCallback?: boolean;
}
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const childSource = (options: ChildFixtureOptions, exitMarker: string): string => `
import readline from "node:readline";
import { writeFileSync } from "node:fs";
const digest = "${options.childProcessIdentityDigest ?? "a".repeat(64)}";
const trustGrantDigest = "${options.trustGrantDigest ?? "a".repeat(64)}";
const connectionId = "${options.connectionId ?? "connection"}";
const requestedFieldNames = ${JSON.stringify(options.requestedFieldNames ?? ["token"])};
const leaseMutation = ${JSON.stringify(options.leaseMutation ?? "none")};
const childBehavior = ${JSON.stringify(options.childBehavior ?? "normal")};
const exitMarker = ${JSON.stringify(exitMarker)};
const ignoreDenial = ${options.ignoreDenial === true};
const replayLease = ${options.replayLease === true};
let pending;
const emit = (message) => console.log(JSON.stringify(message));
const reply = (request, kind, fields) => emit({ protocol_version: "1.0", host_session_id: request.host_session_id, request_id: request.request_id, kind, ...fields });
const exit = (code) => { writeFileSync(exitMarker, String(code)); process.exit(code); };
const exitSoon = (code) => setTimeout(() => exit(code), 25);
process.on("SIGTERM", () => exit(0));
const mutateLease = (lease) => {
  switch (leaseMutation) {
    case "wrong_connection_id": return { ...lease, connection_id: "other-connection" };
    case "wrong_connection_generation": return { ...lease, connection_generation: 2 };
    case "wrong_request_nonce": return { ...lease, request_nonce: "other-nonce" };
    case "wrong_purpose": return { ...lease, purpose: "write" };
    case "wrong_requested_ttl": return { ...lease, requested_ttl_ms: 2000 };
    case "reversed_field_order": return { ...lease, requested_field_names: [...lease.requested_field_names].reverse() };
    case "unrequested_field": return { ...lease, requested_field_names: [...lease.requested_field_names, "unrequested"] };
    default: return lease;
  }
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (childBehavior === "malformed_envelope") { process.stdout.write("{not-json}\\n"); return exitSoon(0); }
  if (childBehavior === "unknown_envelope") { emit({ protocol_version: "1.0", host_session_id: request.host_session_id, request_id: request.request_id, kind: "unknown" }); return exitSoon(0); }
  if (childBehavior === "no_response") return exitSoon(0);
  if (childBehavior === "hang") return setInterval(() => undefined, 1000);
  if (childBehavior === "stderr_output") process.stderr.write("fixture stderr\\n");
  if (childBehavior === "nonzero_exit") return exit(1);
  if (request.kind === "credential_lease_grant" || request.kind === "credential_lease_denial") {
    if (!pending) process.exitCode = 1;
    else reply(pending, request.kind === "credential_lease_grant" || ignoreDenial ? "result" : "error", request.kind === "credential_lease_grant" || ignoreDenial ? { invocation_id: pending.invocation_id, output: { ok: true } } : { invocation_id: pending.invocation_id, code: "unauthorized", message: "denied" });
    pending = undefined; return;
  }
  if (request.kind === "discover") return reply(request, "discovery", { integration_id: "example", operations: [{ name: "read", description: "Read", input_schema: {} }] });
  if (request.kind === "health") return reply(childBehavior === "wrong_health_correlation" ? { ...request, request_id: "wrong-health" } : request, "health_result", { healthy: true });
  if (request.kind === "authorization_assistance") return reply(childBehavior === "wrong_authorization_correlation" ? { ...request, request_id: "wrong-authorization" } : request, "authorization_assistance_result", { authorization_url: "https://example.test/authorize", state_digest: "${"a".repeat(64)}" });
  if (request.kind === "negotiate") return reply(childBehavior === "wrong_negotiate_correlation" ? { ...request, request_id: "wrong-negotiate" } : request, "negotiate_result", { protocol_version: "1.0", contract_digest: request.contract_digest, accepted: true });
  if (request.kind !== "deliver") { process.exitCode = 1; return; }
  if (!request.input.lease) return reply(request, "result", { invocation_id: request.invocation_id, output: { ok: true } });
  pending = request;
  const lease = { protocol_version: "1.0", host_session_id: request.host_session_id, request_id: "lease-" + request.request_id, kind: "credential_lease_request", child_process_identity_digest: digest, invocation_id: request.invocation_id, package_revision_digest: request.input.package_revision_digest, trust_grant_digest: trustGrantDigest, connection_id: connectionId, connection_generation: 1, requested_field_names: requestedFieldNames, purpose: "read", request_nonce: "nonce", requested_ttl_ms: 1000 };
  const mutatedLease = mutateLease(lease);
  emit(mutatedLease); if (replayLease) emit(mutatedLease);
});
`;
export const createSdkPrebuiltFixture = async (options: ChildFixtureOptions = {}) => {
  const directory = await mkdtemp(join(tmpdir(), "connect-sdk-prebuilt-"));
  const values = { bundle: "prebuilt bundle", tarball: "prebuilt tarball", sbom: "prebuilt sbom", contract: "frozen contract", compatibility: "frozen compatibility" };
  const script = join(directory, "bin", "example");
  const exitMarker = join(directory, "child.exit");
  await mkdir(dirname(script), { recursive: true });
  const source = childSource(options, exitMarker);
  const fileDigests = { bundle: digest(values.bundle), tarball: digest(values.tarball), sbom: digest(values.sbom), contract: digest(values.contract), compatibility: digest(values.compatibility), entryPoint: digest(source) };
  const admittedFiles = [{ path: "bin/example", sha256: fileDigests.entryPoint }, { path: "bundle.bin", sha256: fileDigests.bundle }, { path: "compatibility.bin", sha256: fileDigests.compatibility }, { path: "contract.bin", sha256: fileDigests.contract }, { path: "sbom.bin", sha256: fileDigests.sbom }, { path: "tarball.bin", sha256: fileDigests.tarball }];
  const digests = { ...fileDigests, packageRevision: digest(JSON.stringify(admittedFiles)) };
  const manifest = JSON.stringify({ schema: "ExecutableIntegrationManifestV1", protocol_version: "1.0", integration_id: "example", revision: "1", package_revision_digest: digests.packageRevision, dependency_lock_digest: digests.tarball, sbom_digest: digests.sbom, contract_digest: digests.contract, compatibility_digest: digests.compatibility, admitted_files: admittedFiles, entry_point: "bin/example", runtime: { kind: "node", version: process.version }, allowed_hosts: ["api.example.test"], filesystem: { read_paths: ["/work/read"], write_paths: ["/work/write"] }, storage: { read_paths: [], write_paths: [] }, credential_fields: ["refresh_token", "token"], raw_secret_fields: ["token"], oauth_callback: options.oauthCallback === true ? { path: "/oauth/callback", scopes: ["read"] } : undefined, operations: ["read"] });
  await Promise.all(Object.entries(values).map(([name, value]) => writeFile(join(directory, `${name}.bin`), value)).concat([writeFile(script, source), writeFile(join(directory, "manifest.json"), options.invalidManifest === true ? "{}" : manifest)]));
  const bytes = async (name: keyof typeof values) => new Uint8Array(await readFile(join(directory, `${name}.bin`)));
  const waitForChildExit = async (): Promise<number | undefined> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (existsSync(exitMarker)) return Number(await readFile(exitMarker, "utf8"));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return undefined;
  };
  return { directory, script, bundle: await bytes("bundle"), tarball: await bytes("tarball"), sbom: await bytes("sbom"), contract: await bytes("contract"), compatibility: await bytes("compatibility"), digests, waitForChildExit, isCleaned: () => !existsSync(directory), cleanup: async () => rm(directory, { recursive: true, force: true }) };
};
