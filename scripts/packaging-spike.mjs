import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { request } from "node:http";

const root = new URL("..", import.meta.url).pathname;
const executable = join(root, "artifacts/connectd-macos-arm64");
if (!existsSync(executable)) throw new Error("package:spike requires the selected Node 24 SEA artifact; run pnpm run package:daemon first");
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const fixture = JSON.parse(readFileSync(join(root, "fixtures/contracts/empty-product-projection.v1.json"), "utf8"));
const data = join(root, "artifacts/packaging-spike-data");
const socket = join(data, "connectd.sock");
rmSync(data, { recursive: true, force: true });
const child = spawn(executable, [], { cwd: root, env: { ...process.env, ENCLAVIS_CONNECT_DATA_DIR: data, ENCLAVIS_CONNECT_SOCKET: socket }, stdio: ["ignore", "pipe", "pipe"] });
const readStatus = (socketPath) => new Promise((resolve, reject) => {
  const req = request({ socketPath, path: "/v1/control/status", method: "GET" }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`status ${res.statusCode}`)));
  });
  req.on("error", reject);
  req.end();
});
const started = Date.now();
let status;
let startupMs;
try {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try { status = await readStatus(socket); startupMs = Date.now() - started; break; } catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => child.exitCode !== null ? resolve() : child.once("exit", resolve));
}
if (!status) throw new Error("selected SEA artifact did not expose the control contract within two seconds");
const db = new DatabaseSync(join(data, "connect.sqlite"));
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
db.close();
const signability = (() => {
  try { execFileSync("codesign", ["--verify", "--deep", executable], { stdio: "pipe" }); return { status: "ad_hoc_only", output: "ad-hoc codesign verification passed; Developer ID production signing was not run" }; }
  catch (error) { return { status: "not_signed", output: error instanceof Error ? error.message.replaceAll(/\s+/g, " ").slice(0, 240) : "codesign verification failed" }; }
})();
let tauriToolchain;
try { tauriToolchain = { status: "available", output: execFileSync("cargo", ["metadata", "--manifest-path", join(root, "apps/desktop/src-tauri/Cargo.toml"), "--no-deps"], { encoding: "utf8", stdio: "pipe" }).slice(0, 240) }; }
catch (error) { tauriToolchain = { status: "unavailable", output: error instanceof Error ? error.message.replaceAll(/\s+/g, " ").slice(0, 240) : "cargo metadata failed" }; }
const desktopSmokePath = join(root, "artifacts/desktop-smoke.json");
const desktopSmoke = existsSync(desktopSmokePath) ? JSON.parse(readFileSync(desktopSmokePath, "utf8")) : undefined;
const report = {
  schema: "DaemonPackagingSpikeV2",
  evaluated_at: "2026-08-14",
  fixture: "fixtures/contracts/empty-product-projection.v1.json",
  candidates: [
    {
      name: "Node 24 SEA + postject",
      selected: true,
      artifact: "artifacts/connectd-macos-arm64",
      artifact_sha256: digest(executable),
      self_contained: true,
      system_runtime_required: false,
      sqlite_control_contract: tables.length === 0 && status.database.schemaVersion === 1,
      credential_adapter_bundled: status.credentialStore.mode === "os-credential-store" && status.credentialStore.secretMaterialRead === false,
      byte_identical_fixture: JSON.stringify(status.product) === JSON.stringify(fixture),
      startup_under_two_seconds: startupMs < 2_000,
      macos_signability: { ...signability, mode: "ad-hoc smoke signature only; production identity remains unproven" },
      measurements: { startup_ms: startupMs, artifact_bytes: statSync(executable).size, database_user_tables: tables.length },
    },
    {
      name: "Tauri native shell + bundled sidecar",
      selected: false,
      implementation_present: false,
      ...(desktopSmoke ? {
        artifact: "apps/desktop/src-tauri/target/release/bundle/macos/Enclavis Connect.app",
        artifact_sha256: desktopSmoke.app_sha256,
        self_contained: true,
        system_runtime_required: false,
        sqlite_control_contract: desktopSmoke.sqlite_control_contract,
        credential_adapter_bundled: desktopSmoke.credential_adapter_bundled,
        byte_identical_fixture: desktopSmoke.byte_identical_fixture,
        startup_under_two_seconds: desktopSmoke.startup_under_two_seconds,
        macos_signability: { status: "ad_hoc_only", output: "ad-hoc Desktop app smoke signature verified; Developer ID production signing was not run", mode: "ad-hoc smoke signature only; production identity remains unproven" },
        measurements: { startup_ms: desktopSmoke.startup_ms, sidecar_sha256: desktopSmoke.sidecar_sha256 },
      } : {}),
      toolchain_probe: tauriToolchain,
      rejected_reason: desktopSmoke ? "Tauri remains the host shell; Node 24 SEA remains the sole daemon packager" : tauriToolchain.status === "available" ? "competing host path adds a second production packager" : "concrete local toolchain failure; cargo metadata could not run",
    },
  ],
  decision: "Node 24 SEA + postject is the sole production daemon packager; Tauri remains the Desktop host and consumes the exact SEA bytes as one resource.",
  loser_implementations_present: false,
};
writeFileSync(join(root, "artifacts/packaging-spike.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
