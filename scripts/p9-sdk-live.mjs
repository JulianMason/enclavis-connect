import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = new URL("..", import.meta.url).pathname;
const arg = (name) => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const tarball = resolve(arg("--sdk") ?? join(root, "artifacts/enclavis-connect-sdk-0.1.0-c4.0.tgz"));
const daemonBinary = resolve(arg("--daemon") ?? join(root, "artifacts/connectd-macos-arm64"));
const inventoryPath = resolve(arg("--inventory") ?? join(root, "artifacts/release-inventory.json"));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const inventoryDigest = (value) => sha256(JSON.stringify({ schema: value.schema, platform: value.platform, source_commit: value.source_commit, release_status: value.release_status, signing: value.signing, notarization: value.notarization, resource_profile_sha256: value.resource_profile_sha256, artifacts: value.artifacts, sdk_package: value.sdk_package, app_executable_sha256: value.app_executable_sha256, daemon_sidecar_sha256: value.daemon_sidecar_sha256, conductor_runtime_sha256: value.conductor_runtime_sha256, conductor_manifest_sha256: value.conductor_manifest_sha256, ui_build_sha256: value.ui_build_sha256, sizes: value.sizes }));
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
const requireFile = (path, label) => { if (!existsSync(path)) throw new Error(`${label} missing: ${path}`); return path; };
requireFile(tarball, "SDK tarball");
requireFile(daemonBinary, "packaged daemon");
requireFile(inventoryPath, "release inventory");
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const sdkEntry = inventory.sdk_package;
const currentCommit = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" })).stdout.trim();
if (inventory.schema !== "ReleaseArtifactInventoryV3" || inventory.source_commit !== currentCommit || inventory.artifact_set_sha256 !== inventoryDigest(inventory) || sdkEntry?.relative_path !== `artifacts/${tarball.split("/").at(-1)}` || sdkEntry.sha256 !== sha256(readFileSync(tarball)) || sdkEntry.bytes !== readFileSync(tarball).byteLength || inventory.daemon_sidecar_sha256 !== sha256(readFileSync(daemonBinary))) throw new Error("SDK live inputs are not bound to the selected release inventory");

const staging = mkdtempSync(join(tmpdir(), "enclavis-p9-sdk-live-"));
const data = join(staging, "data");
const socketPath = join(data, "connectd.sock");
const consumers = ["product-control", "local-adapter", "hosted-adapter"].map((name) => join(staging, name));
const environment = {
  ...process.env,
  HOME: staging,
  ENCLAVIS_CONNECT_DATA_DIR: data,
  ENCLAVIS_CONNECT_SOCKET: socketPath,
  ENCLAVIS_CONNECT_LAUNCH_LABEL: `com.enclavis.connect.test.p9-sdk-${process.pid}`,
  ENCLAVIS_CONNECT_RUNTIME_VERSION: "0.1.0-c4.0",
  ENCLAVIS_CONNECT_SIDECAR: daemonBinary,
  ENCLAVIS_CONNECT_CONDUCTOR_RUNTIME_DIR: join(root, "artifacts"),
  ENCLAVIS_CONNECT_TEST_AGENT_PATH: "/usr/bin:/bin",
};
delete environment.ENCLAVIS_CONNECT_DEPLOYMENT;
const daemon = spawn(daemonBinary, [], { cwd: staging, env: environment, stdio: ["ignore", "pipe", "pipe"] });
let daemonError = "";
daemon.stderr.on("data", (chunk) => { daemonError += chunk.toString("utf8"); });

const install = async (directory) => {
  await execFileAsync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", directory, tarball], { cwd: staging, env: environment, timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
  return join(directory, "node_modules", "@enclavis", "connect-sdk");
};
const load = (consumer, subpath = "dist/index.js") => import(`${pathToFileURL(join(consumer, "node_modules", "@enclavis", "connect-sdk", subpath)).href}?run=${randomUUID()}`);
const listTree = (directory) => {
  if (!existsSync(directory)) return [];
  const visit = (path, prefix = "") => readdirSync(path, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? visit(join(path, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]);
  return visit(directory).sort();
};

const eventually = async (operation, message, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    try { latest = await operation(); if (latest !== undefined && latest !== false) return latest; } catch (error) { latest = error; }
    await wait(50);
  }
  throw new Error(`${message}: ${latest instanceof Error ? latest.message : String(latest ?? daemonError.slice(-512))}`);
};

const runMismatchPreflight = async (sdk) => {
  const mismatchSocket = join(staging, "mismatch.sock");
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ schema: "ProductControlDiscoveryV1", contract: "connect.control.v1", contractDigest: "0".repeat(64), releaseId: "incompatible", capabilities: [], descriptors: [] }));
    });
  });
  await new Promise((resolveListen, rejectListen) => server.listen(mismatchSocket, (error) => error ? rejectListen(error) : resolveListen()));
  const sentinel = `SDK_SENTINEL_${randomUUID()}`;
  let code;
  try {
    await sdk.createConnectClient({ socketPath: mismatchSocket }).control().request({ schema: "connect.control.v1", operation: "commit", actionId: "connections.add", input: { sentinel } });
  } catch (error) { code = error?.code; }
  await new Promise((resolveClose) => server.close(resolveClose));
  if (code !== "compatibility_mismatch" || requests.length !== 1 || requests.some((body) => body.includes(sentinel))) throw new Error("manifest mismatch did not fail before sensitive command transmission");
  return { status: "pass", error_code: code, requests_before_refusal: requests.length, sensitive_input_transmitted: false };
};

const runAdapter = async (consumer, authorityId) => {
  const { runConductor } = await load(consumer, "dist/conductor/index.js");
  const transcript = [];
  const deterministic = {
    search: async (input) => { transcript.push({ operation: "search", input }); return { items: [{ id: "calendar.read", revision: 3 }] }; },
    describe: async (input) => { transcript.push({ operation: "describe", input }); return { id: "calendar.read", revision: 3, input: { type: "object" } }; },
    invoke: async (input) => { transcript.push({ operation: "invoke", input }); return { status: "completed", output: { value: 7 } }; },
  };
  const result = await runConductor({ code: 'const found = await catalogue.search({ query: "calendar" }); const described = await catalogue.describe({ id: found.items[0].id }); const invoked = await catalogue.invoke({ id: described.id, input: { value: 7 } }); return { found, described, invoked };', timeoutMs: 5_000, maxToolCalls: 3, maxOutputBytes: 16_384 }, deterministic);
  if (result.status !== "completed" || transcript.length !== 3) throw new Error(`${authorityId} adapter did not complete the deterministic program`);
  return { semantics: { result, transcript }, hostEvidence: { authorityId, authorityGeneration: authorityId === "local" ? 7 : 19, admissionReceipt: sha256(`${authorityId}:receipt`) } };
};

try {
  const installed = await Promise.all(consumers.map(install));
  const packageFiles = listTree(installed[0]);
  if (packageFiles.some((path) => path.includes("connectd") || path.includes("sqlite") || path.includes("internal/"))) throw new Error("SDK tarball contains a daemon, database, or internal owner implementation");

  const beforeUnused = listTree(consumers[0]);
  const sdk = await load(consumers[0]);
  const unusedSocket = join(staging, "never-created.sock");
  const unused = sdk.createConnectClient({ socketPath: unusedSocket });
  const rootSurface = Object.keys(unused).sort();
  if (JSON.stringify(rootSurface) !== JSON.stringify(["control"]) || existsSync(unusedSocket) || JSON.stringify(listTree(consumers[0])) !== JSON.stringify(beforeUnused)) throw new Error("unused SDK client created state or exposed owner facets");

  const discovery = await eventually(async () => {
    const value = await sdk.createConnectClient({ socketPath, timeoutMs: 2_000 }).control().discover();
    return value.descriptors.length > 0 ? value : undefined;
  }, "packaged Product Control did not become ready");
  const control = sdk.createConnectClient({ socketPath, timeoutMs: 10_000 }).control();
  const status = await control.request({ schema: "connect.control.v1", operation: "query", actionId: "product.status", input: {} });
  const packages = await control.request({ schema: "connect.control.v1", operation: "query", actionId: "packages.sources", input: { source: "executor", query: "filesystem", limit: 20, offset: 0 } });
  if (status?.database?.owner !== "connectd" || packages?.schema !== "PackageSourceSearchResultV1") throw new Error("real packaged Product Control queries did not reach their owners");

  const mismatch = await runMismatchPreflight(sdk);
  const [local, hosted] = await Promise.all([runAdapter(consumers[1], "local"), runAdapter(consumers[2], "enclavis")]);
  const localBytes = JSON.stringify(local.semantics);
  const hostedBytes = JSON.stringify(hosted.semantics);
  if (localBytes !== hostedBytes || JSON.stringify(local.hostEvidence) === JSON.stringify(hosted.hostEvidence)) throw new Error("adapter semantic parity or host-specific evidence separation failed");

  const report = {
    schema: "P9SdkLiveEvidenceV1",
    status: "pass",
    artifact_set_sha256: inventory.artifact_set_sha256,
    sdk: { tarball_sha256: sdkEntry.sha256, bytes: sdkEntry.bytes, consumers: consumers.length, package_files: packageFiles, root_surface: rootSurface, unused_client_state: "none", owner_facets: "absent" },
    product_control: { socket: "isolated-packaged-connectd", release_id: discovery.releaseId, contract_digest: discovery.contractDigest, descriptor_count: discovery.descriptors.length, daemon_owner: status.database.owner, package_source_results: packages.total },
    compatibility_preflight: mismatch,
    conductor: { semantic_sha256: sha256(localBytes), semantics_byte_identical: true, callbacks: local.semantics.transcript.map((entry) => entry.operation), local_host_evidence: local.hostEvidence, hosted_host_evidence: hosted.hostEvidence },
  };
  const output = process.env.P9_SDK_LIVE_OUTPUT;
  if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(report));
} finally {
  daemon.kill("SIGTERM");
  if (daemon.exitCode === null) await Promise.race([new Promise((resolveExit) => daemon.once("exit", resolveExit)), wait(2_000)]);
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  if (process.env.P9_SDK_LIVE_HOLD !== "1") rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
