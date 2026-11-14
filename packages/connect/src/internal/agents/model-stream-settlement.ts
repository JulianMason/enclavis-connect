import { isWireNumber, isWireObject, isWireText, type WireObject } from "./wire-value.js";

export type StreamEventClass = "none" | "response_created" | "output_item_added" | "reasoning_delta" | "output_text_delta" | "refusal_delta" | "function_arguments_delta" | "function_arguments_done" | "output_item_done" | "response_completed" | "response_done" | "response_incomplete" | "response_failed" | "response_error" | "error" | "other";
export type StreamSettlementClass = "response_completed" | "response_incomplete" | "response_failed" | "response_error" | "error" | "malformed_frame" | "upstream_eof_incomplete" | "transport_error" | "downstream_closed" | "guard_refusal" | "authority_expired" | "unexpected";
export type StreamFailureClass = "response_incomplete" | "response_failed" | "response_error" | "error";

const eventClasses: ReadonlyMap<string, StreamEventClass> = new Map(Object.entries({
  "response.created": "response_created",
  "response.output_item.added": "output_item_added",
  "response.reasoning_summary_text.delta": "reasoning_delta",
  "response.reasoning_text.delta": "reasoning_delta",
  "response.output_text.delta": "output_text_delta",
  "response.refusal.delta": "refusal_delta",
  "response.function_call_arguments.delta": "function_arguments_delta",
  "response.function_call_arguments.done": "function_arguments_done",
  "response.output_item.done": "output_item_done",
  "response.completed": "response_completed",
  "response.done": "response_done",
  "response.incomplete": "response_incomplete",
  "response.failed": "response_failed",
  "response.error": "response_error",
  error: "error",
} satisfies Record<string, StreamEventClass>));

/** The class of one relayed stream event, and whether it has the shape its name promises. */
export const classifyStreamEvent = (named: string | undefined, payload: WireObject | undefined): { readonly eventClass: StreamEventClass; readonly contractValid: boolean } => {
  const outputIndex = payload?.output_index;
  const item = payload?.item;
  const responseValue = payload?.response;
  const eventClass = (named === undefined ? undefined : eventClasses.get(named)) ?? "other";
  const contractValid = named === "response.created" ? isWireObject(responseValue) && isWireText(responseValue.id)
    : named === "response.output_item.added" || named === "response.output_item.done" ? isWireNumber(outputIndex) && isWireObject(item) && isWireText(item.type)
      : named === "response.function_call_arguments.done" ? isWireNumber(outputIndex) && isWireText(payload?.arguments)
        : named?.endsWith(".delta") === true ? isWireNumber(outputIndex) && isWireText(payload?.delta)
          : named === "response.completed" || named === "response.done" || named === "response.incomplete" || named === "response.failed" ? isWireObject(responseValue)
            : named === "error" || named === "response.error" ? true
              : named !== undefined;
  return { eventClass, contractValid };
};

/** The failure an event states outright, if it states one. */
export const streamFailureOf = (named: string | undefined, payload: WireObject | undefined): StreamFailureClass | undefined =>
  named === "response.incomplete" ? "response_incomplete"
    : named === "response.failed" ? "response_failed"
      : named === "response.error" ? "response_error"
        : named === "error" || payload?.error !== undefined ? "error"
          : undefined;
