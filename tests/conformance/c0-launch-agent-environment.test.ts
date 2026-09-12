import { describe, expect, it } from "vitest";
import { c0ResourceMeasurementOptions, c0SandboxEnvironment, c0TestRegistrationName } from "../../scripts/c0-live.mjs";

describe("C0 packaged registration environment", () => {
  it("registers a disposable test label in the signed-in user domain while isolating Connect data", () => {
    const registrationName = c0TestRegistrationName(8421);
    const environment = c0SandboxEnvironment({
      inherited: { PATH: "/usr/bin" },
      productionHome: "/tmp/fixture-home",
      data: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect",
      socket: "/tmp/c0-acceptance/connectd.sock",
      npxAcceptanceRoot: "/tmp/c0-npx",
      registrationName,
    });

    expect(registrationName).toBe("com.enclavis.connect.test.c0-8421");
    expect(environment).toMatchObject({
      HOME: "/tmp/fixture-home",
      ENCLAVIS_CONNECT_LAUNCH_LABEL: registrationName,
      ENCLAVIS_CONNECT_DATA_DIR: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect",
      ENCLAVIS_CONNECT_SOCKET: "/tmp/c0-acceptance/connectd.sock",
      ENCLAVIS_CONNECT_NPX_ACCEPTANCE_ROOT: "/tmp/c0-npx",
      ENCLAVIS_CONNECT_TEST_AGENT_PATH: "/usr/bin:/bin",
      CODEX_HOME: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect/agent-homes/codex",
      CLAUDE_CONFIG_DIR: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect/agent-homes/claude",
      PI_CODING_AGENT_DIR: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect/agent-homes/pi",
      OPENCODE_CONFIG: "/tmp/c0-acceptance/home/Library/Application Support/Enclavis Connect/agent-homes/opencode/opencode.json",
    });
  });

  it("rejects labels outside C0's disposable namespace", () => {
    expect(() => c0SandboxEnvironment({ productionHome: "/tmp/fixture-home", data: "/tmp/data", socket: "/tmp/socket", npxAcceptanceRoot: "/tmp/npx", registrationName: "com.enclavis.connect.connectd" })).toThrow("C0 test registration label is invalid");
  });

  it("measures the daemon registered for this exact disposable run", () => {
    expect(c0ResourceMeasurementOptions({ appPid: 8422, registrationName: c0TestRegistrationName(8421) })).toEqual({ appPid: 8422, daemonLaunchLabel: "com.enclavis.connect.test.c0-8421" });
    expect(() => c0ResourceMeasurementOptions({ appPid: 8422, registrationName: "com.enclavis.connect.connectd" })).toThrow("C0 resource measurement label is invalid");
  });
});
