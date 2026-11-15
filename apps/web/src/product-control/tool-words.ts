import { spacedWords, toolWords } from "../../../../packages/connect/src/contracts/operation-label";

/** Rewrites snake_case and camelCase tool names inside a sentence, leaving every other word alone. */
export const plainToolNames = (text: string): string => text.replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, spacedWords);

/** An operation's own label, or its key in words when the source gave it no label of its own. */
export const operationName = (operation: { readonly operationKey: string; readonly label: string }): string => operation.label === operation.operationKey ? toolWords(operation.operationKey) : operation.label;
