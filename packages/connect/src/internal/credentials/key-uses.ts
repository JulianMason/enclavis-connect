/*
 * Each time Connect puts a key from Enclavis or a token the team cloud leased on a call, it keeps one row in
 * key_uses: whose key, who ran the call, which tool or operation and how it went. Never a value. Activity says it
 * as the cloud says its own: "Used Acme Books key from Enclavis", or "Used ana@example.com from Enclavis". Activity shows each
 * row, and the team cloud pulls them with activity.key_uses (control/cloud-connections.ts).
 */
import type { DatabaseSync } from "node:sqlite";
import { agentLabelResolver } from "../projection/agent-label.js";
import { cloudConnectionOf, cloudService, cloudUse } from "./cloud-lease.js";
import { keyConnectionOf, keyName, keyTermsOf } from "./enclavis-keys.js";

type UsedRow = { readonly label: string; readonly accountLabel: string | undefined; readonly server?: string | undefined };

/** Notes one use on the run's behalf, or by Connect's own named reader, or nothing for a connection that is not from Enclavis. */
export const noteKeyUse = (database: DatabaseSync, runId: string, connection: UsedRow, action: string, status: string, by?: string): void => {
  const key = keyConnectionOf(connection.accountLabel), cloud = cloudConnectionOf(connection.accountLabel);
  const terms = keyTermsOf(connection.server);
  const use = key !== undefined && terms !== undefined ? { connectionId: key, service: terms.service, said: `Used ${keyName(terms)} key from Enclavis` }
    : cloud !== undefined ? { connectionId: cloud, service: cloudService(cloud) ?? "unknown", said: cloudUse(connection.label) } : undefined;
  if (use === undefined) return;
  const ran = database.prepare("SELECT attachment_id FROM invocations WHERE invocation_id = ?").get(runId) as { attachment_id: string } | undefined;
  const who = by ?? (ran === undefined ? "Unknown harness" : agentLabelResolver(database, { schema: "AgentSnapshotV1", status: "empty", agents: [] })(ran.attachment_id));
  database.prepare("INSERT INTO key_uses (at, connection_id, service, said, who, action, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(new Date().toISOString(), use.connectionId, use.service, use.said.slice(0, 300), who.slice(0, 200), action.slice(0, 300), status.slice(0, 64));
};
