import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkDesktopShippingRules } from "../../scripts/desktop-shipping-rules.mjs";
import { applyCanaryResult } from "../../scripts/c3-packaged-matrix-smoke.mjs";
import { acquireOAuthListeningServer, oauthFailureBoundary, oauthLifecycleExitCode, settleOAuthFailure } from "../../scripts/oauth-browser-lifecycle-support.mjs";
import { absoluteDeadline, createLifecycleScope } from "../../scripts/bounded-io.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const stringSchema = z.string();
const runGuard = (script: string, cwd = repoRoot) => {
  try {
    const args = cwd === repoRoot ? [script] : [join(repoRoot, script), cwd];
    const output = execFileSync(process.execPath, args, { cwd, stdio: "pipe", encoding: "utf8" });
    return { status: 0, lines: output.trim().split("\n").filter(Boolean) };
  } catch (error) {
    // SAFETY: execFileSync errors expose status/stdout/stderr on the child-process error contract.
    const record = error as { status?: number; stderr?: string | Buffer; stdout?: string | Buffer };
    const output = [record.stderr, record.stdout].map((value) => { const decoded = stringSchema.safeParse(value); return decoded.success ? decoded.data : Buffer.isBuffer(value) ? value.toString("utf8") : ""; }).join("");
    return { status: record.status ?? 1, lines: output.trim().split("\n").filter(Boolean) };
  }
};
const architectureResidual = [
  "packages/connect/src/agent-access/local-owner.ts exceeds the 1,000-line source limit",
  "packages/connect/src/internal/agents/model-endpoint.ts exceeds the 1,000-line source limit",
  "packages/connect/src/internal/persistence/migrations.ts exceeds the 1,000-line source limit",
  "apps/desktop/src/app.js exceeds the 1,000-line source limit",
  "tests/conformance/agent-attachment.test.ts exceeds the 1,000-line source limit",
  "tests/conformance/agent-endpoint.test.ts exceeds the 1,000-line source limit",
];

describe("architecture and source guards", () => {
  it("settles an OAuth teardown fault through evidence, CLI and C3 boundaries", () => {
    type TerminalEvidence = { runnerStatus: string; summary: { live_stage: string; reason: string; teardown_failures: string[] } };
    let records = 0;
    const finishes: TerminalEvidence[] = [];
    const terminal = settleOAuthFailure({
      result: { schema: "OAuthBrowserLifecycleSmokeV1", status: "pass", attached_agents: ["Pi"] },
      liveStage: "oauth_teardown",
      primaryFailure: undefined,
      teardownFailures: [new Error("OAuth staging directory teardown failed")],
      evidence: { record: () => { records += 1; } },
      evidenceFinalized: false,
      finalizeEvidence: (entry: TerminalEvidence) => finishes.push(entry),
    });
    expect(records).toBe(1);
    expect(finishes).toEqual([{ runnerStatus: "fail", summary: { live_stage: "oauth_teardown", reason: "SMOKE_BOUNDARY_FAILURE", teardown_failures: ["OAuth staging directory teardown failed"] } }]);
    expect(terminal.result).toMatchObject({ schema: "OAuthBrowserLifecycleSmokeV1", status: "failed", live_stage: "oauth_teardown", reason: "SMOKE_BOUNDARY_FAILURE", cleanup_failures: ["OAuth staging directory teardown failed"] });
    expect(oauthLifecycleExitCode(terminal.result)).toBe(1);
    expect(applyCanaryResult([{ agentId: "pi", displayName: "Pi", status: "available" }], terminal.result)).toEqual([{ agentId: "pi", displayName: "Pi", status: "failed", executed: true, reason: "the packaged C3 agent canary did not complete" }]);
    const combined = settleOAuthFailure({ result: { schema: "OAuthBrowserLifecycleSmokeV1", status: "failed", live_stage: "oauth_authorization", failure: { live_stage: "oauth_authorization", reason: "SMOKE_BOUNDARY_FAILURE" } }, liveStage: "oauth_teardown", primaryFailure: new Error("OAuth authorization failed"), teardownFailures: [new Error("OAuth staging directory teardown failed")], evidenceFinalized: true, finalizeEvidence: () => undefined });
    expect(combined.result).toMatchObject({ status: "failed", live_stage: "oauth_authorization", failure: { live_stage: "oauth_authorization" }, cleanup_failures: ["OAuth staging directory teardown failed"] });
  });

  it("closes a real OAuth server when cancellation wins after bind and before readiness", async () => {
    const server = createServer((_request, response) => response.end("ready"));
    const scope = createLifecycleScope({ label: "OAuth bind cancellation", deadlineMs: absoluteDeadline(undefined, 2_000, "OAuth bind cancellation"), cleanupMs: 500, handleSignals: false });
    let port = 0;
    try {
      const acquisition = acquireOAuthListeningServer({
        scope,
        server,
        label: "OAuth bind cancellation server",
        beforeReady: () => { port = Number(server.address()?.port); void scope.cancel(new Error("cancel after bind")); },
      });
      await expect(acquisition).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
      await expect(scope.terminal()).resolves.toMatchObject({ quiescent: true });
      expect(port).toBeGreaterThan(0);
      expect(server.listening).toBe(false);
      await expect(new Promise<void>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => { socket.destroy(); reject(new Error("cancelled OAuth server remained reachable")); });
        socket.once("error", () => resolve());
      })).resolves.toBeUndefined();
    } finally {
      await scope.terminal().catch(() => undefined);
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("closes an OAuth server when cancellation wins before listen", async () => {
    const server = createServer((_request, response) => response.end("ready"));
    const scope = createLifecycleScope({ label: "OAuth pre-bind cancellation", deadlineMs: absoluteDeadline(undefined, 2_000, "OAuth pre-bind cancellation"), cleanupMs: 500, handleSignals: false });
    let closeCount = 0;
    try {
      const acquisition = acquireOAuthListeningServer({ scope, server, label: "OAuth pre-bind cancellation server", close: async () => { closeCount += 1; throw new Error("close failed"); } });
      await scope.cancel(new Error("cancel before listen"));
      await expect(acquisition).rejects.toMatchObject({ code: "ERR_BOUNDED_CANCELLED" });
      expect(closeCount).toBe(1);
      expect(server.listening).toBe(false);
    } finally {
      await scope.terminal().catch(() => undefined);
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves an OAuth boundary failure through cleanup and exit status", () => {
    const events: string[] = [];
    const boundary = oauthFailureBoundary({
      error: new Error("post-observer failure"),
      observer: {
        child: { exitCode: null, signalCode: "SIGTERM" },
        targetDetachments: [{}],
        requestTrace: { status: 7 },
      },
      liveStage: "oauth_authorization",
      releaseBinding: {},
      latestPrepareEvidence: undefined,
    });
    events.push("cleanup");
    let finishCount = 0;
    const terminal = settleOAuthFailure({
      result: boundary.result,
      liveStage: boundary.result.live_stage,
      primaryFailure: boundary.primaryFailure,
      teardownFailures: [new Error("observer cleanup failed")],
      evidence: { record: () => events.push("record") },
      evidenceFinalized: false,
      finalizeEvidence: () => {
        finishCount += 1;
        events.push("finish");
      },
    });
    expect(events).toEqual(["cleanup", "record", "finish"]);
    expect(finishCount).toBe(1);
    expect(terminal.result).toMatchObject({
      status: "failed",
      live_stage: "oauth_authorization",
      failure: {
        live_stage: "oauth_authorization",
        diagnostics: {
          browser_signal: "SIGTERM",
          detached_target_count: 1,
          status_request_count: 7,
        },
      },
    });
    expect(JSON.parse(JSON.stringify(terminal.result)).status).toBe("failed");
    expect(oauthLifecycleExitCode(terminal.result)).toBe(1);
  });

  it("reports exactly the known downstream architecture findings on the integrated C0 tree", () => {
    expect(runGuard("scripts/architecture-guard.mjs")).toEqual({ status: 1, lines: architectureResidual });
  });

  it("passes the lightweight guard on the integrated C0 tree", () => {
    execFileSync(process.execPath, ["scripts/lightweight-guard.mjs"], { stdio: "pipe" });
  }, 120_000);

  it("passes the source scan on the integrated C0 tree", () => {
    const result = runGuard("scripts/source-scan.mjs");
    expect(result.status).toBe(0);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatch(/^source scan clean: \d+ files$/);
  });

  const makeSourceTree = (name: string, file: string, content: string) => {
    const tree = mkdtempSync(join(tmpdir(), `enclavis-connect-source-${name}-`));
    mkdirSync(join(tree, "scripts"), { recursive: true });
    writeFileSync(join(tree, "scripts", file), content);
    execFileSync("git", ["init", "-q", tree]);
    execFileSync("git", ["-C", tree, "add", "."]);
    return tree;
  };

  it("fails closed when the sole composition path is deleted or duplicated", () => {
    const makeTree = () => {
      const tree = mkdtempSync(join(tmpdir(), "enclavis-connect-guard-"));
      const files = execFileSync("git", ["ls-files", "-z", "--", "packages", "apps", "scripts", "tests"], { encoding: "utf8" }).split("\0").filter(Boolean);
      for (const file of files) {
        const destination = join(tree, file);
        mkdirSync(dirname(destination), { recursive: true });
        cpSync(file, destination);
      }
      return tree;
    };
    const clean = makeTree();
    try { expect(runGuard("scripts/architecture-guard.mjs", clean)).toEqual({ status: 1, lines: architectureResidual }); }
    finally { rmSync(clean, { recursive: true, force: true }); }
    const deleted = makeTree();
    try {
      rmSync(join(deleted, "packages/connect/src/internal/composition/compose.ts"));
      expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", deleted], { stdio: "pipe" })).toThrow(/expected exactly one composition definition at packages\/connect\/src\/internal\/composition\/compose\.ts; found none/);
    } finally { rmSync(deleted, { recursive: true, force: true }); }
    const duplicated = makeTree();
    try {
      mkdirSync(join(duplicated, "packages/connect/src/internal/composition-copy"), { recursive: true });
      writeFileSync(join(duplicated, "packages/connect/src/internal/composition-copy/compose.ts"), "export const composeProductionHost = async () => { throw new Error('duplicate'); };\n");
      expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", duplicated], { stdio: "pipe" })).toThrow(/expected exactly one composition definition at packages\/connect\/src\/internal\/composition\/compose\.ts; found packages\/connect\/src\/internal\/composition\/compose\.ts, packages\/connect\/src\/internal\/composition-copy\/compose\.ts/);
    } finally { rmSync(duplicated, { recursive: true, force: true }); }
    const evasion = makeTree();
    writeFileSync(join(evasion, "scripts", "guard-evasion.js"), 'const registrations = join(home, "Library", ["Launch", "Agents"].join(""));\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", evasion], { stdio: "pipe" })).toThrow(/scripts\/guard-evasion\.js: host lifecycle ownership must remain in the packaged daemon lifecycle module/); }
    finally { rmSync(evasion, { recursive: true, force: true }); }
    const foreignLifecycle = makeTree();
    writeFileSync(join(foreignLifecycle, "scripts", "foreign-lifecycle.js"), 'const lifecycleCommand = "launchctl";\n');
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", foreignLifecycle], { stdio: "pipe" })).toThrow(/scripts\/foreign-lifecycle\.js: host lifecycle ownership must remain in the packaged daemon lifecycle module/); }
    finally { rmSync(foreignLifecycle, { recursive: true, force: true }); }
    const browserSuppression = makeTree();
    const suppressionName = ["ENCLAVIS_CONNECT_", "NO_BROWSER"].join("");
    writeFileSync(join(browserSuppression, "scripts", "fixture.js"), `const disabled = ${JSON.stringify(suppressionName)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/architecture-guard.mjs", browserSuppression], { stdio: "pipe" })).toThrow(new RegExp(`browser-open suppression is forbidden: ${suppressionName}`)); }
    finally { rmSync(browserSuppression, { recursive: true, force: true }); }
    const hostPath = "/" + "Users/someone/x";
    const pathTree = makeSourceTree("path", "fixture.js", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", pathTree], { stdio: "pipe" })).toThrow(); }
    finally { rmSync(pathTree, { recursive: true, force: true }); }
    const mjsTree = makeSourceTree("mjs", "fixture.mjs", `const path = ${JSON.stringify(hostPath)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", mjsTree], { stdio: "pipe" })).toThrow(/fixture\.mjs/); }
    finally { rmSync(mjsTree, { recursive: true, force: true }); }
    const actualHomeTree = makeSourceTree("actual-home", "fixture.ts", `const path = ${JSON.stringify(join("/Users", userInfo().username))};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", actualHomeTree], { stdio: "pipe" })).toThrow(/fixture\.ts/); }
    finally { rmSync(actualHomeTree, { recursive: true, force: true }); }
    const arbitraryHome = "/" + "Users/alice";
    const arbitraryHomeTree = makeSourceTree("arbitrary-home", "fixture.ts", `const path = ${JSON.stringify(arbitraryHome)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", arbitraryHomeTree], { stdio: "pipe" })).toThrow(/fixture\.ts/); }
    finally { rmSync(arbitraryHomeTree, { recursive: true, force: true }); }
    const unusualHome = "/" + "Users/Alice Smith/Library/Application Support/Enclavis [test]";
    const unusualHomeTree = makeSourceTree("unusual-home", "fixture.ts", `const path = ${JSON.stringify(unusualHome)};\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", unusualHomeTree], { stdio: "pipe" })).toThrow(/fixture\.ts/); }
    finally { rmSync(unusualHomeTree, { recursive: true, force: true }); }
    const urlPathTree = makeSourceTree("url-path", "fixture.html", "<a href=\"https://example.com/Users/alice\">public route</a>\n");
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", urlPathTree], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(urlPathTree, { recursive: true, force: true }); }
    const proseUrlTree = makeSourceTree("url-prose", "fixture.html", "Visit https://example.test/search?q=/Users/alice#fragment for details.\n");
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", proseUrlTree], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(proseUrlTree, { recursive: true, force: true }); }
    const publicUrlPath = "/" + "Users/alice";
    const publicUrlFragment = "#" + "fragment";
    const leakedPath = "/" + "Users/leaked";
    const urlAndLeakedPathTree = makeSourceTree("url-and-leaked-path", "fixture.html", "<a href=\"https://example.com/search?q=" + publicUrlPath + publicUrlFragment + "\">public route</a> " + leakedPath + "\n");
    try { expect(runGuard("scripts/source-scan.mjs", urlAndLeakedPathTree)).toEqual({ status: 1, lines: ["scripts/fixture.html: " + leakedPath] }); }
    finally { rmSync(urlAndLeakedPathTree, { recursive: true, force: true }); }
    const renderedPath = "/" + "Users/alice/Library/Application Support/Enclavis";
    const renderedPathTree = makeSourceTree("rendered-path", "fixture.html", `<p>${renderedPath}</p>\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", renderedPathTree], { stdio: "pipe" })).toThrow(/fixture\.html/); }
    finally { rmSync(renderedPathTree, { recursive: true, force: true }); }
    const fileUrlPath = "file://" + "/" + "Users/alice/Library/Application Support/Enclavis";
    const fileUrlTree = makeSourceTree("file-url-path", "fixture.html", `<a href="${fileUrlPath}">local path</a>\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", fileUrlTree], { stdio: "pipe" })).toThrow(/fixture\.html/); }
    finally { rmSync(fileUrlTree, { recursive: true, force: true }); }
    const accessTokenField = ["access", "_token"].join("");
    const refreshTokenField = ["refresh", "_token"].join("");
    const schemaTree = makeSourceTree("oauth-schema", "fixture.ts", `const secret = accessToken; const response = { ${accessTokenField}: secret, ${refreshTokenField}: request.refreshToken, ${accessTokenField}: "" };\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", schemaTree], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(schemaTree, { recursive: true, force: true }); }
    const computedAccessUse = "[" + "accessKey" + "]";
    const computedRefreshUse = "[" + "refreshKey" + "]";
    const computedSchemaTree = makeSourceTree("oauth-computed-schema", "fixture.ts", `const accessKey = ["access", "_token"].join(""); const refreshKey = "refresh" + "_token"; const response = { ${computedAccessUse}: "computed-secret", ${computedRefreshUse}: "computed-refresh" };\n`);
    try { expect(runGuard("scripts/source-scan.mjs", computedSchemaTree)).toEqual({ status: 1, lines: ["scripts/fixture.ts: [accessKey]: \"computed-secret\"", "scripts/fixture.ts: [refreshKey]: \"computed-refresh\""] }); }
    finally { rmSync(computedSchemaTree, { recursive: true, force: true }); }
    const directBracketTree = makeSourceTree("oauth-direct-bracket-assignment", "fixture.ts", `const response = {}; response[${JSON.stringify(accessTokenField)}] = "direct-secret";\n`);
    try { expect(runGuard("scripts/source-scan.mjs", directBracketTree)).toEqual({ status: 1, lines: [`scripts/fixture.ts: response["${accessTokenField}"] = "direct-secret"`] }); }
    finally { rmSync(directBracketTree, { recursive: true, force: true }); }
    const concatenatedBracketTree = makeSourceTree("oauth-concatenated-bracket-assignment", "fixture.ts", `const response = {}; response["access" + "_token"] = "concatenated-secret";\n`);
    try { expect(runGuard("scripts/source-scan.mjs", concatenatedBracketTree)).toEqual({ status: 1, lines: [`scripts/fixture.ts: response["access" + "_token"] = "concatenated-secret"`] }); }
    finally { rmSync(concatenatedBracketTree, { recursive: true, force: true }); }
    const dollarBoundTree = makeSourceTree("oauth-dollar-bound-assignment", "fixture.ts", `const $accessKey = "access" + "_token"; const response = {}; response[$accessKey] = "dollar-secret"; const object = { [$accessKey]: "dollar-object-secret" };\n`);
    try { expect(runGuard("scripts/source-scan.mjs", dollarBoundTree)).toEqual({ status: 1, lines: ["scripts/fixture.ts: response[$accessKey] = \"dollar-secret\"", "scripts/fixture.ts: [$accessKey]: \"dollar-object-secret\""] }); }
    finally { rmSync(dollarBoundTree, { recursive: true, force: true }); }
    const shadowedDollarTree = makeSourceTree("oauth-dollar-shadowing", "fixture.ts", `const $accessKey = "access" + "_token"; const block = () => { const $accessKey = getKey(); return { [$accessKey]: "shadowed-block-secret" }; }; const expression = ($accessKey) => ({ [$accessKey]: "shadowed-expression-secret" });\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", shadowedDollarTree], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(shadowedDollarTree, { recursive: true, force: true }); }
    const emptyOrVariableKeyTree = makeSourceTree("oauth-empty-variable-key", "fixture.ts", `const emptyKey = ""; const variableKey = getKey(); const response = { [emptyKey]: "empty-key-secret", [variableKey]: "variable-key-secret" };\n`);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", emptyOrVariableKeyTree], { stdio: "pipe" })).not.toThrow(); }
    finally { rmSync(emptyOrVariableKeyTree, { recursive: true, force: true }); }
    const multilineComputedSchemaTree = makeSourceTree("oauth-computed-schema-multiline", "fixture.ts", `const accessKey =\n  "access"\n  +\n  "_token"\nconst refreshKey = [\n  "refresh",\n  "_token"\n].join(\n  ""\n)\nconst response = {\n  [accessKey]: "computed-secret",\n  [refreshKey]: "computed-refresh",\n};\n`);
    try { expect(runGuard("scripts/source-scan.mjs", multilineComputedSchemaTree)).toEqual({ status: 1, lines: ["scripts/fixture.ts: [accessKey]: \"computed-secret\"", "scripts/fixture.ts: [refreshKey]: \"computed-refresh\""] }); }
    finally { rmSync(multilineComputedSchemaTree, { recursive: true, force: true }); }
    const shortSecretTree = makeSourceTree("oauth-short-secret", "fixture.ts", `const response = { ${accessTokenField}: "short" };\n`);
    try { expect(runGuard("scripts/source-scan.mjs", shortSecretTree)).toEqual({ status: 1, lines: [`scripts/fixture.ts: ${accessTokenField}: "short"`] }); }
    finally { rmSync(shortSecretTree, { recursive: true, force: true }); }
    const lowEntropySecretTree = makeSourceTree("oauth-low-entropy-secret", "fixture.ts", `const response = { ${refreshTokenField}: "aaaaaaaa" };\n`);
    try { expect(runGuard("scripts/source-scan.mjs", lowEntropySecretTree)).toEqual({ status: 1, lines: [`scripts/fixture.ts: ${refreshTokenField}: "aaaaaaaa"`] }); }
    finally { rmSync(lowEntropySecretTree, { recursive: true, force: true }); }
    const secretTree = makeSourceTree("oauth-secret", "fixture.ts", `const response = { ${accessTokenField}: "A7f9Q2mX4vL8cN1rT6yP3kW0sD5hJ8zR", ${refreshTokenField}: "rF4kT9vB2mQ7xL5nC8pS1dH6wY3zN0aE" };\n`);
    try {
      expect(runGuard("scripts/source-scan.mjs", secretTree)).toEqual({ status: 1, lines: [
        `scripts/fixture.ts: ${accessTokenField}: "A7f9Q2mX4vL8cN1rT6yP3kW0sD5hJ8zR"`,
        `scripts/fixture.ts: ${refreshTokenField}: "rF4kT9vB2mQ7xL5nC8pS1dH6wY3zN0aE"`,
      ] });
    }
    finally { rmSync(secretTree, { recursive: true, force: true }); }
    for (const packet of ["p0-writer-packet.json", "p1-writer-packet.json"]) {
      const traceTree = mkdtempSync(join(tmpdir(), `enclavis-connect-source-trace-${packet}-`));
      const tracePath = join(traceTree, "tasks", "traces", "20260901-100901-c1-c3-local-parity", packet);
      mkdirSync(dirname(tracePath), { recursive: true });
      writeFileSync(tracePath, readFileSync(join(repoRoot, "tasks", "traces", "20260901-100901-c1-c3-local-parity", packet)));
      execFileSync("git", ["init", "-q", traceTree]); execFileSync("git", ["-C", traceTree, "add", "."]);
      try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", traceTree], { stdio: "pipe" })).not.toThrow(); }
      finally { rmSync(traceTree, { recursive: true, force: true }); }
    }
    const historicalWorktree = "/" + "Users/any-user/Developer/example";
    const changedTraceTree = mkdtempSync(join(tmpdir(), "enclavis-connect-source-trace-changed-"));
    const changedTracePath = join(changedTraceTree, "tasks", "traces", "20260901-100901-c1-c3-local-parity", "p0-writer-packet.json");
    mkdirSync(dirname(changedTracePath), { recursive: true });
    const originalWorktree = "/" + "Users/jay/Developer/clavis-prod-worktrees/parity-p0-source-admission";
    const changedPacket = readFileSync(join(repoRoot, "tasks", "traces", "20260901-100901-c1-c3-local-parity", "p0-writer-packet.json"), "utf8").replace(originalWorktree, historicalWorktree);
    writeFileSync(changedTracePath, changedPacket);
    execFileSync("git", ["init", "-q", changedTraceTree]); execFileSync("git", ["-C", changedTraceTree, "add", "."]);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", changedTraceTree], { stdio: "pipe" })).toThrow(/p0-writer-packet\.json: \/Users\//); }
    finally { rmSync(changedTraceTree, { recursive: true, force: true }); }
    const tokenTraceTree = mkdtempSync(join(tmpdir(), "enclavis-connect-source-trace-token-"));
    const tokenTracePath = join(tokenTraceTree, "tasks", "traces", "20260901-100901-c1-c3-local-parity", "p0-writer-packet.json");
    mkdirSync(dirname(tokenTracePath), { recursive: true });
    const tokenReadField = ["access", "_token"].join("");
    const tokenReadValue = "A7f9Q2mX4vL8cN1rT6yP3kW0sD5hJ8zR";
    const tokenPrivatePath = "/" + "Users/any-user/Developer/example";
    writeFileSync(tokenTracePath, JSON.stringify({ schema_version: "autonomous-delivery.v1", kind: "writer_packet", artifact_id: "delivery:writer_packet:p0-source-admission", run_id: "20260901-100901-c1-c3-local-parity", trace_ref: "tasks/traces/20260901-100901-c1-c3-local-parity", lane: { worktree: tokenPrivatePath }, task: { read: [{ [tokenReadField]: tokenReadValue }] } }));
    execFileSync("git", ["init", "-q", tokenTraceTree]); execFileSync("git", ["-C", tokenTraceTree, "add", "."]);
    try { expect(runGuard("scripts/source-scan.mjs", tokenTraceTree)).toEqual({ status: 1, lines: [`tasks/traces/20260901-100901-c1-c3-local-parity/p0-writer-packet.json: ${tokenPrivatePath}`, `tasks/traces/20260901-100901-c1-c3-local-parity/p0-writer-packet.json: "${tokenReadField}":"${tokenReadValue}"`] }); }
    finally { rmSync(tokenTraceTree, { recursive: true, force: true }); }
    const unclassifiedTraceTree = mkdtempSync(join(tmpdir(), "enclavis-connect-source-trace-unclassified-"));
    const unclassifiedTracePath = join(unclassifiedTraceTree, "tasks", "traces", "20260901-100901-c1-c3-local-parity", "p0-writer-packet.json");
    mkdirSync(dirname(unclassifiedTracePath), { recursive: true });
    writeFileSync(unclassifiedTracePath, JSON.stringify({ schema_version: "autonomous-delivery.v1", kind: "writer_packet", artifact_id: "delivery:writer_packet:p0-source-admission", run_id: "20260901-100901-c1-c3-local-parity", trace_ref: "tasks/traces/20260901-100901-c1-c3-local-parity", lane: { worktree: "/" + "Users/any-user/Developer/example", extra_locator: "/" + "Users/any-user/Developer/private-secret" }, task: { read: [] } }));
    execFileSync("git", ["init", "-q", unclassifiedTraceTree]); execFileSync("git", ["-C", unclassifiedTraceTree, "add", "."]);
    try { expect(() => execFileSync(process.execPath, ["scripts/source-scan.mjs", unclassifiedTraceTree], { stdio: "pipe" })).toThrow(/p0-writer-packet\.json: \/Users\//); }
    finally { rmSync(unclassifiedTraceTree, { recursive: true, force: true }); }

    const sdkTree = makeTree();
    try {
      const sdkPath = join(sdkTree, "packages", "connect-sdk", "package.json");
      const sdkPackage = JSON.parse(readFileSync(sdkPath, "utf8"));
      sdkPackage.exports["./conductor"] = 42;
      writeFileSync(sdkPath, JSON.stringify(sdkPackage));
      expect(runGuard("scripts/architecture-guard.mjs", sdkTree)).toEqual({ status: 1, lines: [...architectureResidual, "SDK export ./conductor points outside the packaged dist boundary"] });
    } finally { rmSync(sdkTree, { recursive: true, force: true }); }
  }, 15_000);
});

describe("desktop shipping rules (slice 2c-1t part B)", () => {
  // The clean control: the new module returns no failures on a clean tree.  The
  // existing "passes the lightweight guard on the integrated C0 tree" test above
  // is the process level clean control; this one pins the module directly.
  const makeShippingTree = (prefix = "enclavis-shipping-") => {
    const tree = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(tree, "scripts"), { recursive: true });
    mkdirSync(join(tree, "apps", "desktop", "src-tauri"), { recursive: true });
    cpSync(join(repoRoot, "scripts", "build-desktop.mjs"), join(tree, "scripts", "build-desktop.mjs"));
    cpSync(join(repoRoot, "scripts", "desktop-build-command.mjs"), join(tree, "scripts", "desktop-build-command.mjs"));
    cpSync(join(repoRoot, "scripts", "ui-build-digest.mjs"), join(tree, "scripts", "ui-build-digest.mjs"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "tauri.conf.json"), join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "tauri.wdio.conf.json"), join(tree, "apps", "desktop", "src-tauri", "tauri.wdio.conf.json"));
    cpSync(join(repoRoot, "apps", "desktop", "src-tauri", "build.rs"), join(tree, "apps", "desktop", "src-tauri", "build.rs"));
    return tree;
  };
  const readFrom = (tree: string) => (p: string) => readFileSync(join(tree, p), "utf8");
  const fakeRootPackage = (tree: string, buildRs: string) => ({
    targets: [{ name: "build-script-build", kind: ["custom-build"], src_path: buildRs }],
  });

  // runGuardStderr runs scripts/lightweight-guard.mjs as a process against the
  // given tree and returns its stderr (or "" when it exits cleanly).  This
  // proves the wiring from `pnpm run guard` down to the new module: the guard
  // imports scripts/desktop-shipping-rules.mjs and emits the rule's message.
  const runGuardStderr = (cwd: string) => {
    try {
      execFileSync(process.execPath, ["scripts/lightweight-guard.mjs"], { stdio: "pipe", cwd, env: process.env, encoding: "utf8" });
      return "";
    } catch (error) {
      // SAFETY: execFileSync errors expose status/stdout/stderr on the child-process error contract.
      const e = error as { stderr?: string | Buffer; message: string };
      const decoded = stringSchema.safeParse(e.stderr);
      return decoded.success ? decoded.data : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : e.message;
    }
  };

  it("passes the desktop shipping rules on a clean tree", () => {
    const tree = makeShippingTree();
    try {
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures).toEqual([]);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // The same clean control with "-A" in the root path.  The shipping build's
  // CARGO_ENCODED_RUSTFLAGS value embeds the cargo home path, so scanning the
  // whole value for "-A" judged a directory name as a rustc flag.  Measured: a
  // macOS temporary directory such as enclavis-shipping-AH2r7s failed the gate
  // at random.  The remap unit's argument is a path the build did not choose.
  it("passes the desktop shipping rules when the root path contains -A", () => {
    const tree = makeShippingTree("enclavis-shipping-Applied-");
    try {
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures).toEqual([]);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 3, process based: ship args with "--features","shipping" removed.
  it("Step 3: refuses a shipping build argument array without --features shipping", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('  "--features", "shipping",\n', ""));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must contain "--features" immediately followed by "shipping"/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: ship args with "wdio" added.
  it("Step 3: refuses a shipping build argument array that mentions wdio", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('  "--config",', '  "wdio",\n  "--config",'));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain any element mentioning "wdio"/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: env allowlist widened.
  it("Step 3: refuses a widened shipping build environment allowlist", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace('const ENV_ALLOWLIST = Object.freeze(["CARGO_ENCODED_RUSTFLAGS"]);', 'const ENV_ALLOWLIST = Object.freeze(["CARGO_ENCODED_RUSTFLAGS", "RUSTFLAGS"]);'));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/environment allowlist must be exactly \["CARGO_ENCODED_RUSTFLAGS"\]/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: a second rustflags unit in the env value.
  it("Step 3: refuses a second rustflags unit in the shipping build env value", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace("CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry`,", "CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry\\x1f-C debug-assertions=on`,"));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain a U\+001F unit separator/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 3, process based: a smuggled "-A" unit in the env value.  This is the
  // positive control for the rule above: the mutation adds a second unit, so the
  // U+001F rule fires as well, and two lines is the honest count.  The line under
  // test is the one naming the flag.
  it("Step 3: refuses a smuggled -A unit in the shipping build env value", () => {
    const path = join(repoRoot, "scripts", "desktop-build-command.mjs");
    const original = readFileSync(path, "utf8");
    try {
      writeFileSync(path, original.replace("CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry`,", "CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry\\x1f-Awarnings`,"));
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/must not contain "-A" or "--cap-lints" \(found "-Awarnings"\)/);
      expect(stderr.trim().split("\n").length).toBe(2);
    } finally { writeFileSync(path, original); }
  }, 120_000);

  // Step 4, process based (the required process control against a mutated tree):
  // a new apps/desktop/src-tauri/tauri.macos.conf.json.
  it("Step 4: refuses a new tauri.macos.conf.json as a process against the mutated tree", () => {
    const path = join(repoRoot, "apps", "desktop", "src-tauri", "tauri.macos.conf.json");
    try {
      writeFileSync(path, '{\n  "build": { "removeUnusedCommands": true }\n}\n');
      const stderr = runGuardStderr(repoRoot);
      expect(stderr).toMatch(/tauri\.macos\.conf\.json: only tauri\.conf\.json and tauri\.wdio\.conf\.json are permitted/);
      expect(stderr.trim().split("\n").length).toBe(1);
    } finally { rmSync(path, { force: true }); }
  }, 120_000);

  // Step 4, unit: "features" added under build in tauri.conf.json.
  it("Step 4: refuses a features key under build in tauri.conf.json", () => {
    const tree = makeShippingTree();
    try {
      const confPath = join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json");
      const conf = JSON.parse(readFileSync(confPath, "utf8"));
      conf.build.features = ["wdio"];
      writeFileSync(confPath, JSON.stringify(conf));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/build key 'features' is not permitted under build/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 4, unit: "beforeBuildCommand" added under build.
  it("Step 4: refuses a beforeBuildCommand key under build in tauri.conf.json", () => {
    const tree = makeShippingTree();
    try {
      const confPath = join(tree, "apps", "desktop", "src-tauri", "tauri.conf.json");
      const conf = JSON.parse(readFileSync(confPath, "utf8"));
      conf.build.beforeBuildCommand = "echo hello";
      writeFileSync(confPath, JSON.stringify(conf));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/build key 'beforeBuildCommand' is not permitted under build/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Step 5, unit: package.build pointed at another file.
  it("Step 5: refuses a custom-build target whose src_path is not build.rs", () => {
    const tree = makeShippingTree();
    try {
      writeFileSync(join(tree, "apps", "desktop", "src-tauri", "build2.rs"), "fn main() {}\n");
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build2.rs")));
      expect(failures.length).toBe(1);
      expect(failures[0]).toMatch(/custom-build target src_path must resolve to apps\/desktop\/src-tauri\/build\.rs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 1: an environment read in the data module trips three rules.
  it("Control 1: refuses an environment read in the desktop build command data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--features", "shipping",',
        '"--features", process.env.SHIP_REAL === "1" ? "shipping,wdio" : "shipping",',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(3);
      expect(failures.join(" ")).toMatch(/the identifier "process" is not permitted in the data module/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 2 needs both halves: a lone zero assertion also passes when the
  // rule is deleted, so the comment case proves comments are stripped and the
  // code case, in a fresh tree, proves the same words are still refused.
  it("Control 2: strips comments before scanning, and still refuses the same words in code", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, "// process, Math, require, eval, globalThis, Date and a ?? token all appear here\n" + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(0);
    } finally { rmSync(tree, { recursive: true, force: true }); }
    const codeTree = makeShippingTree();
    try {
      const p = join(codeTree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--features", "shipping",',
        '"--features", process.env.SHIP_REAL === "1" ? "shipping,wdio" : "shipping",',
      ));
      const failures = checkDesktopShippingRules(codeTree, readFrom(codeTree), fakeRootPackage(codeTree, join(codeTree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBeGreaterThan(0);
    } finally { rmSync(codeTree, { recursive: true, force: true }); }
  });

  // Control 3: a conditional operator inside the argument array.
  it("Control 3: refuses a conditional operator in the desktop build command argument array", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"--config"',
        'true ? "--config" : "--config"',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(2);
      expect(failures.join(" ")).toMatch(/the control-flow token "\?" is not permitted in the data module/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 4: an added import breaks the exact import list rule.
  it("Control 4: refuses an added import in the desktop build command data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, 'import { createHash } from "node:crypto";\n' + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the import list must be exactly one entry \(found 2\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 5: a non literal element in the argument array.
  it("Control 5: refuses a non literal element in the argument array", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "desktop-build-command.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        '"build",',
        "buildWord,",
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/a buildArgs array element is not a plain double quoted string/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 6: the child_process import naming a second binding.
  it("Control 6: refuses a child_process import that names a second binding", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        'import { execFileSync } from "node:child_process";',
        'import { execFileSync, spawnSync } from "node:child_process";',
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the node:child_process import must name only "execFileSync"/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 7: an execSync call added.
  it("Control 7: refuses an added execSync call", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8") + 'execSync("pnpm --filter @enclavis/desktop exec tauri build --features shipping,wdio", { cwd: root });\n');
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the identifier "execSync" is not permitted in build-desktop\.mjs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 8: a third execFileSync call site.
  it("Control 8: refuses a third execFileSync call site", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8") + 'execFileSync("pnpm", ["--filter", "@enclavis/desktop", "exec", "tauri", "build"], { cwd: root });\n');
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/exactly two execFileSync call sites \(found 3\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 9: the real build spawn removed, so the count falls to one.
  it("Control 9: refuses when the real build spawn is removed", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(/execFileSync\(desktopBuildCommand\.executable[\s\S]*?\);\n/, ""));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/exactly two execFileSync call sites \(found 1\)/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 10: an added import in the build script.
  it("Control 10: refuses an added import in the build script", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "build-desktop.mjs");
      writeFileSync(p, "import { createRequire } from \"node:module\";\n" + readFileSync(p, "utf8"));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/the import specifier list must be exactly/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });

  // Control 11: a spawn identifier in the other data module.
  it("Control 11: refuses a spawn identifier in the other data module", () => {
    const tree = makeShippingTree();
    try {
      const p = join(tree, "scripts", "ui-build-digest.mjs");
      writeFileSync(p, readFileSync(p, "utf8").replace(
        "import { createHash } from \"node:crypto\";",
        "import { createHash } from \"node:crypto\";\nconst runner = execFileSync;",
      ));
      const failures = checkDesktopShippingRules(tree, readFrom(tree), fakeRootPackage(tree, join(tree, "apps", "desktop", "src-tauri", "build.rs")));
      expect(failures.length).toBe(1);
      expect(failures.join(" ")).toMatch(/a spawn identifier "execFileSync" is not permitted in scripts\/ui-build-digest\.mjs/);
    } finally { rmSync(tree, { recursive: true, force: true }); }
  });
});
