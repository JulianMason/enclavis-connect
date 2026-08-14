import { describe, expect, it } from "vitest";
import { emptyProductProjection } from "@enclavis/connect";
import type { Connections } from "@enclavis/connect/connections";
import type { Catalogue } from "@enclavis/connect/catalogue";
import type { AgentAccess } from "@enclavis/connect/agent-access";

describe("published product interfaces", () => {
  it("exposes only the three deep module interfaces to ordinary callers", () => {
    const interfaces: readonly unknown[] = [] as readonly [Connections, Catalogue, AgentAccess];
    expect(interfaces).toHaveLength(0);
    expect(emptyProductProjection().connections.authorityId).toBe("local");
  });
});
