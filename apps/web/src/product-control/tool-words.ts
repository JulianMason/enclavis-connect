import { spacedWords, toolWords } from "../../../../packages/connect/src/contracts/operation-label";

/** Rewrites snake_case and camelCase tool names inside a sentence, leaving every other word alone. */
export const plainToolNames = (text: string): string => text.replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, spacedWords);

/** An operation's own label, or its key in words when the source gave it no label of its own. */
export const operationName = (operation: { readonly operationKey: string; readonly label: string }): string => operation.label === operation.operationKey ? toolWords(operation.operationKey) : operation.label;

type Operation = { readonly operationKey: string; readonly label: string };
const readOperation = (action: Operation): boolean => /^(read|list|search|get|fetch|view|watch|count|describe|explain|preview|export)\b/i.test(`${action.label} ${action.operationKey}`);

/** The rule an access level writes for one action. Read only lets reads through and blocks the rest; ask first holds the rest for approval. */
export const policyFor = (limit: "read" | "ask" | "write", action: Operation): "allow" | "require_approval" | "block" => {
  if (limit === "read") return readOperation(action) ? "allow" : "block";
  if (limit === "ask") return readOperation(action) ? "allow" : "require_approval";
  return "allow";
};
