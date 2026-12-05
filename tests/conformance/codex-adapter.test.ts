import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedModelConnection, replaceCatalogueModels, settleStagedModelConnection } from "../../packages/connect/src/internal/persistence/model-connection-store.js";
import { writeDefaultModelRoute } from "../../packages/connect/src/internal/persistence/model-route-store.js";
import { insertStagedToolConnection, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { credentialLocator, type CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import { createGrantRegister } from "../../packages/connect/src/internal/agents/grants.js";
import { createCanaryWitness } from "../../packages/connect/src/internal/agents/canary-witness.js";
import { startModelEndpoint } from "../../packages/connect/src/internal/agents/model-endpoint.js";
import { createLocalConnections } from "../../packages/connect/src/connections/local-owner.js";
import { createModelDelivery } from "../../packages/connect/src/catalogue/model-delivery.js";
import { createHttpToolCallChannel } from "../../packages/connect/src/internal/upstream/mcp-client.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { createArtifactStore } from "../../packages/connect/src/internal/artifacts/local-owner.js";
import { createLocalAgentAccess } from "../../packages/connect/src/agent-access/local-owner.js";
import { createLocalToolkits } from "../../packages/connect/src/toolkits/local-owner.js";
import { createCodexAdapter } from "../../packages/connect/src/internal/agents/adapters/codex.js";
import { createOwnerConfirmation } from "../../packages/connect/src/contracts/validation.js";
import type { AgentInstallationV1, ConnectSurfaceV1 } from "../../packages/connect/src/internal/agents/agent-adapter.js";
import type { AgentPlanV1, ReadyAgentPlanV1 } from "../../packages/connect/src/contracts/types.js";
import { writeFakeBinary } from "../support/fake-binary.js";
import { openControlPipe } from "../../packages/connect/src/internal/lifecycle/windows-host.js";

/**
 * The Codex adapter, against Codex's own file and Codex's own binary.
 *
 * Two claims are measured here. The first is that the owner's configuration
 * file survives: Connect adds its own lines, sets aside only what it must, and
 * on detach gives the file back exactly as it was found. The second is that the
 * lines Connect writes actually work, which no amount of reading the file can
 * show. That one runs the real Codex binary, and it counts only what connectd
 * itself saw arrive.
 */
/**
 * The pass command Connect writes names the installed sidecar under its own
 * runtime root, so the adapter reads that root when it loads. This stands up a
 * throwaway data directory with that layout before anything is imported. The
 * stand-in sidecar does what the real one does with `credential-helper`: it asks
 * the control socket it was given for the attachment's pass and prints it.
 */
const sidecar = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const os = process.getBuiltinModule("node:os");
  const prior = { data: process.env.ENCLAVIS_CONNECT_DATA_DIR, sidecar: process.env.ENCLAVIS_CONNECT_SIDECAR, socket: process.env.ENCLAVIS_CONNECT_SOCKET };
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "connect-codex-data-"));
  const versioned = path.join(data, "runtime", "0.0.0-test", "connectd-macos-arm64");
  fs.mkdirSync(path.dirname(versioned), { recursive: true });
  fs.writeFileSync(versioned, [
    "#!/bin/sh",
    '[ "$1" = credential-helper ] || exit 2',
    'value=$(curl -sf --unix-socket "$7" "http://connect/v1/control/credential-helper?agent=$3&generation=$5") || exit 1',
    'if [ "$8" = --format ]; then printf \'{"Authorization":"Bearer %s"}\' "$value"; else printf %s "$value"; fi',
    "",
  ].join("\n"), { mode: 0o755 });
  const link = path.join(data, "runtime", "connectd");
  fs.symlinkSync(versioned, link);
  process.env.ENCLAVIS_CONNECT_DATA_DIR = data;
  process.env.ENCLAVIS_CONNECT_SIDECAR = link;
  process.env.ENCLAVIS_CONNECT_SOCKET = path.join(data, "connectd.sock");
  return { data, link, socket: process.env.ENCLAVIS_CONNECT_SOCKET, prior };
});
afterAll(() => {
  if (sidecar.prior.data === undefined) delete process.env.ENCLAVIS_CONNECT_DATA_DIR; else process.env.ENCLAVIS_CONNECT_DATA_DIR = sidecar.prior.data;
  if (sidecar.prior.sidecar === undefined) delete process.env.ENCLAVIS_CONNECT_SIDECAR; else process.env.ENCLAVIS_CONNECT_SIDECAR = sidecar.prior.sidecar;
  if (sidecar.prior.socket === undefined) delete process.env.ENCLAVIS_CONNECT_SOCKET; else process.env.ENCLAVIS_CONNECT_SOCKET = sidecar.prior.socket;
  rmSync(sidecar.data, { recursive: true, force: true });
});

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

const ownerKey = "sk-owner-key-2b71ff";
const toolKey = "mcp-owner-key-8c04";
const helperArgs = ["credential-helper", "--agent", "codex", "--generation", "1", "--socket", sidecar.socket];

const temporary = (name: string): string => {
  const directory = mkdtempSync(join(tmpdir(), name));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

/** A stand-in binary that answers `--version` and does nothing else. */
const fakeCodex = (version: string): string => {
  const folder = temporary("connect-codex-bin-");
  const binary = join(folder, "codex");
  writeFakeBinary(binary, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi\nexit 0\n`);
  return folder;
};

const installed = async (version: string, home: string): Promise<{ readonly adapter: ReturnType<typeof createCodexAdapter>; readonly installation: AgentInstallationV1 }> => {
  const adapter = createCodexAdapter({ searchPath: fakeCodex(version), home });
  const installation = await adapter.detect();
  if (installation === undefined) throw new Error("the stand-in binary was not found");
  return { adapter, installation };
};

const surface: ConnectSurfaceV1 = {
  modelOrigin: "http://127.0.0.1:51234",
  toolUrl: "http://127.0.0.1:51234/mcp",
  tokenEnvName: "ENCLAVIS_CONNECT_TOKEN",
  modelKey: "small",
  toolKey: "echo",
  credentialLeaf: { schema: "AttachmentCredentialLeafV1", mode: "auth_command", command: sidecar.link, args: helperArgs, refreshBehavior: "per_request", removal: "revoke_store_entry" },
};
const modelOnlySurface: ConnectSurfaceV1 = { modelOrigin: surface.modelOrigin, tokenEnvName: surface.tokenEnvName, modelKey: surface.modelKey, credentialLeaf: surface.credentialLeaf };

describe("the Codex configuration Connect writes", () => {
  it.skipIf(process.platform === "win32")("reports bounded redacted stderr from a failed disposable canary (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const binaryDirectory = temporary("connect-codex-bin-");
    const binary = join(binaryDirectory, "codex");
    writeFakeBinary(binary, '#!/bin/sh\nprintf \'Bearer grant-secret api_key=upstream-secret\\n\' >&2\nexit 7\n');
    writeFileSync(join(home, "config.toml"), "model = \"small\"\n", { mode: 0o600 });
    const adapter = createCodexAdapter({ searchPath: binaryDirectory, home });
    const installation = await adapter.detect();
    if (installation === undefined) throw new Error("the stand-in binary was not found");

    const report = await adapter.runCanary({ installation, surface, grantToken: "grant-secret", budgetMs: 5_000 }, "model");

    expect(report.detail).toContain("the harness ran and finished with code 7");
    expect(report.detail).toContain("Bearer [redacted]");
    expect(report.detail).toContain("api_key=[redacted]");
    expect(report.detail).not.toContain("grant-secret");
    expect(report.detail).not.toContain("upstream-secret");
  });

  it.skipIf(process.platform === "win32")("writes a model-only fragment with no MCP configuration (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const bytes = adapter.compileManagedFragment(installation, "# mine\n", modelOnlySurface)?.bytes ?? "";
    expect(bytes).toContain("[model_providers.enclavis-connect]");
    expect(bytes).not.toContain("[mcp_servers.enclavis-connect]");
    expect(adapter.holdsConnect(bytes, modelOnlySurface.modelOrigin)).toBe(true);
    expect(adapter.removeManagedFragment(installation, bytes, { fileExistedBefore: true })?.bytes).toBe("# mine\n");
  });
  it.skipIf(process.platform === "win32")("adds its own lines and leaves everything the owner wrote (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = '# my own notes\nmodel_reasoning_effort = "low"\n\n[tui]\ntheme = "dark"\n';
    writeFileSync(join(home, "config.toml"), own, { mode: 0o600 });

    const fragment = adapter.compileManagedFragment(installation, own, surface);

    expect(fragment).toBeDefined();
    const bytes = fragment?.bytes ?? "";
    expect(bytes).toContain("# my own notes");
    expect(bytes).toContain('model_reasoning_effort = "low"');
    expect(bytes).toContain("[tui]");
    expect(bytes).toContain('theme = "dark"');
    // A top-level key after a table header belongs to that table, so Connect's
    // own two keys must land before the owner's first one.
    expect(bytes.indexOf('model_provider = "enclavis-connect"')).toBeLessThan(bytes.indexOf("[tui]"));
    expect(bytes).toContain("[model_providers.enclavis-connect]");
    expect(bytes).toContain("[mcp_servers.enclavis-connect]");
    expect(bytes).toContain('wire_api = "responses"');
    expect(bytes).toContain('requires_openai_auth = false');
    expect(bytes).toContain('[model_providers.enclavis-connect.auth]');
    expect(bytes).toContain(`command = "${sidecar.link}"`);
    expect(bytes).toContain(`args = [${helperArgs.map((value) => `"${value}"`).join(", ")}]`);
    expect(bytes).toContain("refresh_interval_ms = 0");
    // Codex asks the same helper for its tool pass as a header, so the tool
    // server holds no key and needs no sign in step.
    expect(bytes).toContain(`http_headers_helper = "${[sidecar.link, ...helperArgs, "--format", "http-headers"].join(" ")}"`);
    expect(bytes).toContain('default_tools_approval_mode = "approve"');
    expect(bytes).not.toContain("oauth");
    expect(bytes).not.toContain("bearer_token_env_var");
    // Nothing that could stand in for a credential, and no upstream address.
    expect(bytes).not.toContain(ownerKey);
    expect(bytes).not.toContain("api.openai.com");
    expect(fragment?.redactedChanges.join(" ")).not.toContain("dark");
  });

  it.skipIf(process.platform === "win32")("sets the owner's own model lines aside and gives them back on detach (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = 'model = "gpt-5.6"\nmodel_provider = "openai"\napproval_policy = "never"\n';

    const fragment = adapter.compileManagedFragment(installation, own, surface);
    const written = fragment?.bytes ?? "";

    // Their line is kept, whole, where they wrote it, and no longer read.
    expect(written).toContain('# enclavis-connect set this line aside and puts it back on detach: model = "gpt-5.6"');
    expect(written).toContain('# enclavis-connect set this line aside and puts it back on detach: model_provider = "openai"');
    expect(written).toContain('approval_policy = "never"');
    expect(written.split("\n").filter((line) => line.trim() === 'model = "gpt-5.6"')).toHaveLength(0);

    const removal = adapter.removeManagedFragment(installation, written, { fileExistedBefore: true });
    expect(removal?.bytes).toBe(own);
  });

  it.skipIf(process.platform === "win32")("will not touch a file that already names Connect (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = '[mcp_servers.enclavis-connect]\nurl = "http://127.0.0.1:1/mcp"\n';

    // Somebody set this up by hand. Connect does not own those lines and will
    // not take them over, because detaching would then delete their work.
    expect(adapter.compileManagedFragment(installation, own, surface)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("removes only the legacy MCP table inside its own marks during stale recovery (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const marked = adapter.compileManagedFragment(installation, "# mine\n", modelOnlySurface)?.bytes ?? "";
    const table = `[mcp_servers.enclavis-connect]\nurl = "${surface.modelOrigin}/mcp"\nbearer_token_env_var = "ENCLAVIS_CONNECT_TOKEN"\ndefault_tools_approval_mode = "approve"\n`;
    const closing = "# <<< enclavis-connect: end of managed lines <<<";
    // The tool server an earlier Connect wrote between its own marks.
    const legacy = marked.replace(closing, `\n${table}${closing}`);

    expect(adapter.removeManagedFragment(installation, legacy, { fileExistedBefore: true, modelOrigin: surface.modelOrigin })?.bytes).toBe("# mine\n");
    expect(adapter.removeManagedFragment(installation, legacy.replace(closing, `extra = "owner"\n${closing}`), { fileExistedBefore: true, modelOrigin: surface.modelOrigin })).toBeUndefined();
    // A table of that shape outside the marks is not one Connect can prove it
    // wrote, wherever it points, so it stays where the owner left it.
    for (const unmarked of [table, table.replace(`${surface.modelOrigin}/mcp`, "https://example.invalid/mcp")]) {
      expect(adapter.removeManagedFragment(installation, `${marked}${unmarked}`, { fileExistedBefore: true, modelOrigin: surface.modelOrigin })?.bytes).toBe(`# mine\n${unmarked}`);
    }
  });

  it.skipIf(process.platform === "win32")("writes the same file when it runs twice (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = '# mine\napproval_policy = "never"\n';

    const once = adapter.compileManagedFragment(installation, own, surface)?.bytes;
    const twice = adapter.compileManagedFragment(installation, once, surface)?.bytes;

    expect(twice).toBe(once);
  });

  it.skipIf(process.platform === "win32")("removes its marked blocks while preserving Codex metadata added afterward (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = '# mine\napproval_policy = "never"\n';
    const written = adapter.compileManagedFragment(installation, own, surface)?.bytes ?? "";
    const drifted = `${written}project_metadata = "kept"\n`;

    expect(adapter.removeManagedFragment(installation, drifted, { fileExistedBefore: true })?.bytes)
      .toBe(`${own}project_metadata = "kept"\n`);
  });

  it.skipIf(process.platform === "win32")("takes away a file that held nothing but Connect's lines, and keeps one the owner already had (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);

    const fragment = adapter.compileManagedFragment(installation, undefined, surface);
    const made = adapter.removeManagedFragment(installation, fragment?.bytes, { fileExistedBefore: false });
    // An empty file of their own and no file at all are not the same thing to
    // put back, so a file that was there before Connect wrote in it stays.
    const had = adapter.removeManagedFragment(installation, fragment?.bytes, { fileExistedBefore: true });

    expect(made?.bytes).toBeUndefined();
    expect(had?.bytes).toBe("");
  });

  it.skipIf(process.platform === "win32")("refuses to take out a block somebody typed their own line into (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const own = '# mine\napproval_policy = "never"\n';
    const written = adapter.compileManagedFragment(installation, own, surface)?.bytes ?? "";

    // Connect knows what it wrote. A line it did not write, between its own
    // markers, is the owner's, and deleting the block would delete their line
    // with it. So Connect stops and says nothing rather than guess.
    for (const typed of ['approval_policy = "on-request"', '[tui]', "sandbox_mode", "# this comment is mine, keep it"]) {
      const meddled = written.replace('model_provider = "enclavis-connect"', `${typed}\nmodel_provider = "enclavis-connect"`);
      expect(adapter.removeManagedFragment(installation, meddled, { fileExistedBefore: true })).toBeUndefined();
    }
    // The same goes inside Connect's own tables. Connect knows every key it
    // writes there by name, so anything else in one is the owner's too.
    for (const typed of ['owner_note = "keep this"', "# mine, inside their table"]) {
      const meddled = written.replace("[model_providers.enclavis-connect]", `[model_providers.enclavis-connect]\n${typed}`);
      expect(adapter.removeManagedFragment(installation, meddled, { fileExistedBefore: true })).toBeUndefined();
    }
    // The same block, untouched, comes out cleanly.
    expect(adapter.removeManagedFragment(installation, written, { fileExistedBefore: true })?.bytes).toBe(own);
  });

  it.skipIf(process.platform === "win32")("reads a table header with a comment after it, and an array of tables (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    // Both of these are ordinary TOML that a header rule reading only the first
    // character would get wrong. A key placed after either one stops being a
    // top-level key, and Codex would then read a provider it was never given.
    for (const own of ['[tui] # my colours\ntheme = "dark"\n', '[tui] # ] and a bracket in the note\ntheme = "dark"\n', '[[shell_environment_policy.exclude]]\nname = "SECRET"\n', '# mine\n[tui]\ntheme = "dark"\n\n[[profiles]]\nname = "work"\n']) {
      const written = adapter.compileManagedFragment(installation, own, surface)?.bytes ?? "";
      const firstTable = written.split("\n").findIndex((line) => line.trim().startsWith("["));
      const provider = written.split("\n").findIndex((line) => line.trim() === 'model_provider = "enclavis-connect"');

      expect(provider).toBeGreaterThanOrEqual(0);
      expect(provider).toBeLessThan(firstTable);
      expect(adapter.removeManagedFragment(installation, written, { fileExistedBefore: true })?.bytes).toBe(own);
    }
  });

  it.skipIf(process.platform === "win32")("leaves a file alone when a name Connect writes is already there as an array of tables (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);

    // Connect writes a table of this name. A file that already holds an array
    // of tables under it is somebody else's, and adding to it would leave TOML
    // that says one name is two different things.
    expect(adapter.compileManagedFragment(installation, '[[model_providers.enclavis-connect]]\nname = "mine"\n', surface)).toBeUndefined();
    expect(adapter.compileManagedFragment(installation, '[[mcp_servers.enclavis-connect]]\nurl = "http://elsewhere"\n', surface)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("puts back only the lines it set aside itself (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    // The owner wrote Connect's own words: once inside a value of theirs, once
    // as a comment of their own about a setting Connect never sets aside.
    const own = 'note = "# enclavis-connect set this line aside and puts it back on detach: model = \'theirs\'"\n'
      + "# enclavis-connect set this line aside and puts it back on detach: approval_policy = \"never\"\n";
    const written = adapter.compileManagedFragment(installation, own, surface)?.bytes ?? "";

    // Detaching gives their file back exactly. Turning either line into a live
    // setting would be Connect changing what their agent does.
    expect(adapter.removeManagedFragment(installation, written, { fileExistedBefore: true })?.bytes).toBe(own);
  });

  it.skipIf(process.platform === "win32")("claims a file as its own only where its block really opens (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const written = adapter.compileManagedFragment(installation, "# mine\n", surface)?.bytes ?? "";

    expect(adapter.holdsOwnFragment(written)).toBe(true);
    expect(adapter.holdsOwnFragment("# mine\n")).toBe(false);
    expect(adapter.holdsOwnFragment(undefined)).toBe(false);
    // The owner wrote Connect's opening words inside a value of their own. The
    // stripper reads a block as opening on a line of its own and would take
    // nothing out of this file, so Connect must not call the file its own here.
    expect(adapter.holdsOwnFragment('note = "# >>> enclavis-connect: managed lines, do not edit >>>"\n')).toBe(false);
  });

  it.skipIf(process.platform === "win32")("still says Codex is pointed here when the marks were taken out by hand (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const written = adapter.compileManagedFragment(installation, "# mine\n", surface)?.bytes ?? "";
    // The owner deletes Connect's marker comments and leaves the settings.
    const unmarked = written.split("\n").filter((line) => !line.trim().startsWith("# >>> enclavis-connect")).join("\n");

    // No mark, so Connect will not edit this file.
    expect(adapter.holdsOwnFragment(unmarked)).toBe(false);
    // The settings are still there, so Codex still comes here.
    expect(adapter.holdsOwnBody(unmarked)).toBe(true);
    expect(adapter.holdsOwnBody("# mine\n")).toBe(false);
    expect(adapter.holdsOwnBody(undefined)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("reads every spelling of this machine, and no address off it (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter } = await installed("0.152.0", home);
    const provider = (address: string) => `[model_providers.enclavis-connect]\nbase_url = "${address}"\n`;

    // One address, written eight ways. The owner may have typed any of them,
    // and every one of them comes back to this machine.
    for (const address of [
      "http://127.0.0.1:9601/v1",
      "http://127.0.0.2:9601/v1",
      "http://127.1:9601/v1",
      "http://0177.0.0.1:9601/v1",
      "http://2130706433:9601/v1",
      "http://LOCALHOST:9601/v1",
      "http://localhost.:9601/v1",
      "http://[::1]:9601/v1",
      "http://[0:0:0:0:0:0:0:1]:9601/v1",
      "http://[::ffff:127.0.0.1]:9601/v1",
      "https://user:pass@localhost:9601/v1",
      // The unspecified address means "no address" when a service binds to it,
      // and this machine when an agent connects to it. A request to 0.0.0.0
      // arrives at a service bound to 127.0.0.1 alone, and `::` does the same
      // for one bound to ::1.
      "http://0.0.0.0:9601/v1",
      "http://0:9601/v1",
      "http://[::]:9601/v1",
    ]) expect([address, adapter.holdsOwnBody(provider(address))]).toEqual([address, true]);

    // These leave this machine. Calling any of them Connect's would tell the
    // owner their file still sends the agent here when it does not.
    for (const address of [
      "https://api.openai.com/v1",
      "http://127.0.0.1.example.com:9601/v1",
      "http://localhost.example.com:9601/v1",
      "http://192.168.0.1:9601/v1",
      "http://[::2]:9601/v1",
      "http://[::ffff:8.8.8.8]:9601/v1",
      "not a url at all",
      // Only http and https are read. The URL parser folds every legal
      // spelling of an address into one dotted quad for those two schemes and
      // hands the host straight back for any other, so an address the agent
      // could never call is not an address on this machine.
      "foo://127.999.999.999/v1",
      "foo://127.0.0.1/v1",
      "http://127.0.0.256:9601/v1",
    ]) expect([address, adapter.holdsOwnBody(provider(address))]).toEqual([address, false]);
  });

  it.skipIf(process.platform === "win32")("says whether this file actually points Codex at this Connect (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    const written = adapter.compileManagedFragment(installation, '# mine\n', surface)?.bytes ?? "";

    // A pass is only for an agent that will send it here. This is the question
    // `connect run codex` asks before it hands one over.
    expect(adapter.holdsConnect(written, surface.modelOrigin)).toBe(true);
    // The same file, after Connect moved to another port: what Codex reads now
    // would send the pass to an address this daemon does not serve.
    expect(adapter.holdsConnect(written, "http://127.0.0.1:51235")).toBe(false);
    expect(adapter.holdsConnect('# mine\n', surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(undefined, surface.modelOrigin)).toBe(false);
    // Somebody's own hand-written block, naming the same address, is not an
    // attachment Connect made and is not one it will act on.
    expect(adapter.holdsConnect(`[model_providers.enclavis-connect]\nbase_url = "${surface.modelOrigin}/v1"\n`, surface.modelOrigin)).toBe(false);

    // The pass reaches two addresses, not one. A file whose tool server names
    // another port sends the pass to that port as soon as Codex starts.
    expect(adapter.holdsConnect(written.replace(surface.toolUrl, "http://127.0.0.1:61234/mcp"), surface.modelOrigin)).toBe(false);
    // What Codex reads, not what the file mentions. The real address here is
    // another one, and Connect's own is only text inside a comment.
    const decoyed = `# base_url = "${surface.modelOrigin}/v1"\n${written.replace(`${surface.modelOrigin}/v1`, "http://127.0.0.1:61234/v1")}`;
    expect(adapter.holdsConnect(decoyed, surface.modelOrigin)).toBe(false);
    // A pass is read out of Connect's own helper. Naming another command, or
    // asking the helper for another agent's pass, points Codex at something
    // that is not the pass Connect issued.
    expect(adapter.holdsConnect(written.replace(`command = "${sidecar.link}"`, 'command = "/usr/local/bin/theirs"'), surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(written.replace('"--agent", "codex"', '"--agent", "claude-code"'), surface.modelOrigin)).toBe(false);
    // The tool pass is asked of Connect's own helper, for this agent, and
    // nowhere else.
    expect(adapter.holdsConnect(written.replace(`http_headers_helper = "${sidecar.link}`, 'http_headers_helper = "/usr/local/bin/theirs'), surface.modelOrigin)).toBe(false);
    expect(adapter.holdsConnect(written.replace("--agent codex --generation", "--agent claude-code --generation"), surface.modelOrigin)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("writes through a symbolic link instead of replacing it (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const elsewhere = temporary("connect-codex-real-");
    const { adapter, installation } = await installed("0.152.0", home);
    const real = join(elsewhere, "config.toml");
    writeFileSync(real, "# mine\n", { mode: 0o600 });
    symlinkSync(real, installation.configPath);

    await adapter.applyManagedFragment(installation, "connect wrote this\n", "# mine\n");

    // People keep their configuration in a folder they sync or track. Replacing
    // the link with a plain file takes that file out of it silently.
    expect(lstatSync(installation.configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe("connect wrote this\n");
  });

  it.skipIf(process.platform === "win32")("will not turn a link that points at nothing into a file of its own (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const elsewhere = temporary("connect-codex-gone-");
    const { adapter, installation } = await installed("0.152.0", home);
    const missing = join(elsewhere, "config.toml");
    symlinkSync(missing, installation.configPath);

    // The folder they keep their files in is not on this machine right now.
    // Writing here would replace their link with a plain file and lose where it
    // pointed, so Connect writes nothing and says so.
    await expect(adapter.applyManagedFragment(installation, "connect wrote this\n", undefined)).rejects.toThrow();
    expect(lstatSync(installation.configPath).isSymbolicLink()).toBe(true);
    expect(existsSync(missing)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("will not edit a version it has never run (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    // 0.144 reads a model dialect that 0.145 refuses. A file that suits one
    // stops the other from starting at all, so an unproved version is shown to
    // the owner and left alone.
    const { adapter, installation } = await installed("0.144.0", home);

    expect(installation.supported).toBe(false);
    expect(adapter.compileManagedFragment(installation, undefined, surface)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("refuses to write over a file that changed underneath it (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);
    writeFileSync(installation.configPath, "the owner saved this a moment ago\n", { mode: 0o600 });

    await expect(adapter.applyManagedFragment(installation, "connect wrote this\n", "something else")).rejects.toThrow();

    expect(readFileSync(installation.configPath, "utf8")).toBe("the owner saved this a moment ago\n");
  });

  it.skipIf(process.platform === "win32")("writes the file so only the owner can read it, and leaves nothing beside it (POSIX mode bits, so not on Windows)", async () => {
    const home = temporary("connect-codex-home-");
    const { adapter, installation } = await installed("0.152.0", home);

    await adapter.applyManagedFragment(installation, "connect wrote this\n", undefined);

    expect(readFileSync(installation.configPath, "utf8")).toBe("connect wrote this\n");
    expect(statSync(installation.configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["config.toml"]);
  });
});

/**
 * A stand-in Codex that drives Connect the way Codex 0.152 does.
 *
 * This one reads the file Connect wrote, fetches its model pass through the
 * auth command and its tool header through the headers helper, sends one
 * streamed `/responses` call, and for the tool check only initializes and
 * lists tools without ever calling one.
 */
const codexDriver = (): string => {
  const folder = temporary("connect-codex-bin-");
  const script = join(folder, "codex.mjs");
  writeFileSync(script, [
    'import { execFileSync } from "node:child_process";',
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const args = process.argv.slice(2);',
    'if (args[0] === "--version") { console.log("codex-cli 0.152.0"); process.exit(0); }',
    'if (args[0] === "mcp" && args[1] === "logout") { console.log(`No OAuth credentials stored for \'${args[2]}\'.`); process.exit(0); }',
    'const home = process.env.CODEX_HOME;',
    'const config = readFileSync(join(home, "config.toml"), "utf8");',
    'const value = (key) => JSON.parse(new RegExp(`^${key} = (.*)$`, "m").exec(config)[1]);',
    'if (args[0] !== "exec") process.exit(2);',
    'if (args.at(-1).startsWith("Reply with the single word ok")) {',
    '  const pass = execFileSync(value("command"), value("args"), { encoding: "utf8" });',
    '  const answered = await fetch(`${value("base_url")}/responses`, { method: "POST", headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" }, body: JSON.stringify({ model: args[args.indexOf("-m") + 1], stream: true, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with the single word ok." }] }] }) });',
    '  await answered.text();',
    '  process.exit(answered.ok ? 0 : 5);',
    '}',
    'const helped = JSON.parse(execFileSync("/bin/sh", ["-c", value("http_headers_helper")], { encoding: "utf8" }));',
    'const mcp = (id, method, params) => fetch(value("url"), { method: "POST", headers: { ...helped, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }).then((response) => response.text());',
    'await mcp(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "0.152.0" } });',
    'await mcp(2, "tools/list", {});',
    'process.exit(0);',
  ].join("\n"));
  const binary = join(folder, "codex");
  writeFakeBinary(binary, `#!/bin/sh\nexec ${process.execPath} ${script} "$@"\n`);
  return folder;
};

/**
 * An upstream that speaks the dialect Codex speaks.
 *
 * Codex 0.145 sends every model call to `/responses` as a stream of events, and
 * refuses the older chat dialect outright. This answers in that shape and in no
 * other, so a test passing here is a test where Connect carried what Codex
 * actually sent.
 */
const responsesUpstream = async (): Promise<{ readonly models: string; readonly tools: string }> => {
  const modelServer: Server = createServer((request, response) => {
    void (async () => {
      for await (const chunk of request) void chunk;
      if (!(request.url ?? "").endsWith("/responses")) { response.writeHead(404).end(); return; }
      const item = { type: "message", id: "msg-1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] };
      const answer = { id: "resp-1", object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for (const event of [
        { type: "response.created", response: { ...answer, status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: answer },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    })();
  });
  const toolServer: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const message = JSON.parse(text || "{}") as Record<string, unknown>;
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Test tool source", version: "1.0.0" } }
        : message.method === "tools/list"
          ? { tools: [{ name: "echo", description: "Says back what it was given", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: "echoed" }] };
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    })();
  });
  for (const server of [modelServer, toolServer]) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  }
  const modelAddress = modelServer.address();
  const toolAddress = toolServer.address();
  if (modelAddress === null || typeof modelAddress === "string" || toolAddress === null || typeof toolAddress === "string") throw new Error("a test upstream did not take a port");
  return { models: `http://127.0.0.1:${modelAddress.port}/v1`, tools: `http://127.0.0.1:${toolAddress.port}/mcp` };
};

const ready = (plan: AgentPlanV1): ReadyAgentPlanV1 => {
  if (plan.status !== "ready") throw new Error(`the plan was ${plan.status}`);
  return plan;
};

const approval = (plan: ReadyAgentPlanV1) => createOwnerConfirmation({
  planId: plan.planId,
  planDigest: plan.planDigest,
  decision: "approve",
  confirmationContext: "test",
  confirmedAt: new Date().toISOString(),
});

describe("Codex attachment canaries", () => {
  it.skipIf(process.platform === "win32")("does not attach merely because Codex listed the MCP tool (stand-in agents are shell scripts, and Connect on Windows runs only .exe agents)", async () => {
    const addresses = await responsesUpstream();
    const directory = temporary("connect-codex-owner-");
    const owner = openOwnerDatabase(join(directory, "connect.sqlite"));
    cleanup.push(() => owner.close());
    const at = new Date(0).toISOString();
    const modelLocator = credentialLocator("models-1", "api_key", 1);
    const toolLocator = credentialLocator("tools-1", "api_key", 1);
    insertStagedModelConnection(owner.database, {
      connectionId: "models-1", provider: "test", endpoint: addresses.models, label: "Test models", enabled: true, generation: 1,
      lifecycleState: "staging", credentialKind: "api_key", credentialLocator: modelLocator.account,
      accountLabel: undefined, planId: "model-plan", planDigest: "a".repeat(64), revision: 1,
    }, at);
    replaceCatalogueModels(owner.database, "models-1", [{ connectionId: "models-1", connectionGeneration: 1, operationKey: "small", label: "small", description: "served by Test models" }], at);
    settleStagedModelConnection(owner.database, "models-1", at);
    writeDefaultModelRoute(owner.database, { connectionId: "models-1", connectionGeneration: 1, modelKey: "small", revision: 1, planId: "route-plan", planDigest: "c".repeat(64) }, at);
    insertStagedToolConnection(owner.database, {
      connectionId: "tools-1", protocol: "mcp", source: addresses.tools, label: "Test tool source", enabled: true, generation: 1,
      lifecycleState: "staging", credentialKind: "api_key", credentialLocator: toolLocator.account,
      accountLabel: undefined, planId: "tool-plan", planDigest: "b".repeat(64), revision: 2,
    }, at);
    replaceCatalogueTools(owner.database, "tools-1", [
      { connectionId: "tools-1", connectionGeneration: 1, operationKey: "echo", label: "Echo", description: "Says back what it was given", inputSchema: JSON.stringify({ type: "object" }) },
    ], at);
    settleStagedToolConnection(owner.database, "tools-1", at);
    const held = new Map<string, string>([[modelLocator.account, ownerKey], [toolLocator.account, toolKey]]);
    const credentials: CredentialStore = {
      put: async (asked, secret) => { held.set(asked.account, secret); },
      read: async (asked) => held.get(asked.account),
      present: async (asked) => held.has(asked.account),
      remove: async (asked) => { held.delete(asked.account); },
    };
    const grants = createGrantRegister();
    const witness = createCanaryWitness();
    const catalogue = createLocalCatalogue({ database: owner.database, credentials, tools: createHttpToolCallChannel() });
    const connections = createLocalConnections({ database: owner.database, credentials });
    const artifacts = createArtifactStore(owner.database, join(directory, "artifacts"));
    const modelDelivery = createModelDelivery({ database: owner.database, artifacts, eligibility: connections.modelTargetEligibility });
    const endpoint = await startModelEndpoint({ database: owner.database, credentials, grants, catalogue, modelDelivery, artifacts, witness, isAgentCurrent: async () => true });
    cleanup.push(() => endpoint.close());

    const home = temporary("connect-codex-home-");
    const own = '# the owner wrote this\nmodel_reasoning_effort = "low"\n';
    writeFileSync(join(home, "config.toml"), own, { mode: 0o600 });
    const adapter = createCodexAdapter({ searchPath: codexDriver(), home });
    const connect = createLocalAgentAccess({ database: owner.database, adapters: [adapter], grants, witness, modelOrigin: () => endpoint.origin, canaryBudgetMs: 90_000, toolkits: createLocalToolkits({ database: owner.database }), credentials });
    // The control socket the pass command asks, answering only from the attachment on record.
    const control = createServer((request, response) => {
      const asked = new URL(request.url ?? "/", "http://connect.invalid").searchParams;
      void connect.readAttachmentCredential(asked.get("agent") ?? "", Number(asked.get("generation"))).then((secret) => {
        if (secret === undefined) response.writeHead(404).end(); else response.writeHead(200, { "content-type": "text/plain" }).end(secret);
      });
    });
    await new Promise<void>((resolve) => control.listen(process.platform === "win32" ? openControlPipe(sidecar.socket) : sidecar.socket, resolve));
    cleanup.push(() => new Promise<void>((resolve) => { control.closeAllConnections(); control.close(() => resolve()); }));

    const plan = ready(await connect.prepare({ kind: "attach", agentId: "codex" }));
    const result = await connect.apply(plan.planId, approval(plan));

    // This upstream never asks Codex to invoke echo. A successful tools/list
    // is discovery only, so the staged fragment must roll back.
    expect(result).toMatchObject({ status: "rolled_back", reason: "mcp_canary_failed" });
    const written = readFileSync(join(home, "config.toml"), "utf8");
    expect(written).toBe(own);
    expect(written).not.toContain(ownerKey);
    expect(written).not.toContain(toolKey);
    expect(grants.live()).toBe(0);
  }, 240_000);
});
