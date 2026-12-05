import { describe, expect, it, vi } from "vitest";
import { launchAgentPlist } from "../../apps/daemon/src/lifecycle.ts";

describe("daemon rendering", () => {
  it.skipIf(process.platform === "win32")("binds the install-time home with XML escaping (a macOS LaunchAgent plist, so not on Windows)", async () => {
    const previousHome = process.env.HOME;
    const previousData = process.env.ENCLAVIS_CONNECT_DATA_DIR;
    const previousSidecar = process.env.ENCLAVIS_CONNECT_SIDECAR;
    process.env.HOME = "/tmp/home&<escaped>";
    process.env.ENCLAVIS_CONNECT_DATA_DIR = "/tmp/connect-data";
    process.env.ENCLAVIS_CONNECT_SIDECAR = "/tmp/connectd";
    try {
      const plist = launchAgentPlist();
      expect(plist).toContain("<key>HOME</key><string>/tmp/home&amp;&lt;escaped&gt;</string>");
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      if (previousData === undefined) delete process.env.ENCLAVIS_CONNECT_DATA_DIR; else process.env.ENCLAVIS_CONNECT_DATA_DIR = previousData;
      if (previousSidecar === undefined) delete process.env.ENCLAVIS_CONNECT_SIDECAR; else process.env.ENCLAVIS_CONNECT_SIDECAR = previousSidecar;
    }
  });

  it("carries isolated Pi and OpenCode config paths only into a bounded test LaunchAgent", async () => {
    const prior = { label: process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL, data: process.env.ENCLAVIS_CONNECT_DATA_DIR, sidecar: process.env.ENCLAVIS_CONNECT_SIDECAR, pi: process.env.PI_CODING_AGENT_DIR, opencode: process.env.OPENCODE_CONFIG, agentPath: process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH };
    process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL = "com.enclavis.connect.test.pi-home";
    process.env.ENCLAVIS_CONNECT_DATA_DIR = "/tmp/connect-data";
    process.env.ENCLAVIS_CONNECT_SIDECAR = "/tmp/connectd";
    process.env.PI_CODING_AGENT_DIR = "/tmp/connect-data/agent-homes/pi";
    process.env.OPENCODE_CONFIG = "/tmp/connect-data/agent-homes/opencode/opencode.json";
    process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH = "/usr/bin:/bin";
    try {
      vi.resetModules();
      const { launchAgentPlist: render } = await import("../../apps/daemon/src/lifecycle.ts");
      expect(render()).toContain("<key>PI_CODING_AGENT_DIR</key><string>/tmp/connect-data/agent-homes/pi</string>");
      expect(render()).toContain("<key>OPENCODE_CONFIG</key><string>/tmp/connect-data/agent-homes/opencode/opencode.json</string>");
      expect(render()).toContain("<key>PATH</key><string>/usr/bin:/bin</string>");
      expect(render()).toContain("<key>ENCLAVIS_CONNECT_TEST_AGENT_PATH</key><string>/usr/bin:/bin</string>");
    } finally {
      if (prior.label === undefined) delete process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL; else process.env.ENCLAVIS_CONNECT_LAUNCH_LABEL = prior.label;
      if (prior.data === undefined) delete process.env.ENCLAVIS_CONNECT_DATA_DIR; else process.env.ENCLAVIS_CONNECT_DATA_DIR = prior.data;
      if (prior.sidecar === undefined) delete process.env.ENCLAVIS_CONNECT_SIDECAR; else process.env.ENCLAVIS_CONNECT_SIDECAR = prior.sidecar;
      if (prior.pi === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior.pi;
      if (prior.opencode === undefined) delete process.env.OPENCODE_CONFIG; else process.env.OPENCODE_CONFIG = prior.opencode;
      if (prior.agentPath === undefined) delete process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH; else process.env.ENCLAVIS_CONNECT_TEST_AGENT_PATH = prior.agentPath;
      vi.resetModules();
    }
  });
});
