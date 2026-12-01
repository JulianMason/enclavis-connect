import type { DatabaseSync } from "node:sqlite";
import type { WebhookDeliveryCodeV1 } from "@enclavis/connect-sdk/contracts";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1 } from "../../contracts/tool-call-types.js";
import { toolWords } from "../../contracts/operation-label.js";

const REFUSED: Record<WebhookDeliveryCodeV1, string> = {
  bad_digest: "Refused: the body did not match what Enclavis received.",
  unknown_route: "Refused: no webhook trigger is on at this address.",
  bad_signature: "Refused: the signature does not match this trigger's secret.",
  replayed: "Refused: this call was already received, so it does not run again.",
  too_large: "Refused: the call was larger than a run can take.",
  queue_full: "Refused: a hundred calls already wait to run.",
  off: "Refused: Webhooks from the internet is off on the Permissions page.",
};

/** Each call Enclavis forwarded is a row in Activity: which trigger, when, and whether Connect took it. Body and headers were never kept. */
export const webhookActivity = (database: DatabaseSync, query: ToolCallLogQueryV1): readonly ToolCallLogEntryV1[] => {
  if (query.waiting === true) return [];
  const wanted = query.tool?.trim().toLowerCase() ?? "";
  const rows = database.prepare("SELECT d.delivery_id, d.status, d.code, d.at, s.tool_name FROM webhook_deliveries d LEFT JOIN schedules s ON s.schedule_id = d.schedule_id ORDER BY d.at DESC").all() as { delivery_id: string; status: "accepted" | "refused"; code: WebhookDeliveryCodeV1 | null; at: string; tool_name: string | null }[];
  return rows.flatMap((row): ToolCallLogEntryV1[] => {
    const accepted = row.status === "accepted";
    const label = row.tool_name === null ? "Webhook" : `${toolWords(row.tool_name)} webhook`;
    if (query.failed === true && accepted || wanted.length > 0 && !label.toLowerCase().includes(wanted) && !"webhook from the internet".includes(wanted)) return [];
    return [{
      invocationId: `webhook-${row.delivery_id}`,
      occurredAt: row.at,
      agent: { attachmentId: "webhook", label: "From the internet" },
      tool: { kind: "tool", operationKey: row.tool_name ?? "webhook", label },
      ...(row.tool_name === null ? {} : { account: { connectionId: "built-tools", label: "Built tools" } }),
      outcome: accepted ? "succeeded" : "failed",
      webhook: { accepted, said: accepted ? "Accepted. It runs under the same rules as a schedule." : REFUSED[row.code ?? "unknown_route"] },
    }];
  });
};
