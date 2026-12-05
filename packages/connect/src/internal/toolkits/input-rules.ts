import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/*
 * Rules the owner sets on one tool's input. Deterministic: the same input
 * always gets the same answer. Each rule names a field by its path, such as
 * "to" or "items.amount", and an array on the path means every element.
 * Block a value: the call is refused when the field equals it. Ask above: the
 * call waits for the owner when the field is above the limit, missing, or not
 * a plain number. Allow a pattern: a call that would ask only because it
 * changes something runs without asking when every value of the field
 * matches. The checks read the same parsed input that is sent, so a repeated
 * key is the same last value for both.
 */
export type InputRuleKindV1 = "allow_match" | "ask_above" | "block_value";
export interface InputRuleV1 { readonly ruleId: string; readonly connectionId: string; readonly operationKey: string; readonly field: string; readonly kind: InputRuleKindV1; readonly value: string; readonly createdAt: string }
export interface InputVerdictV1 { readonly effect: "block" | "ask" | "allow"; readonly reason: string }

type Row = { rule_id: string; connection_id: string; operation_key: string; field: string; kind: InputRuleKindV1; value: string; created_at: string };
const asRule = (row: Row): InputRuleV1 => ({ ruleId: row.rule_id, connectionId: row.connection_id, operationKey: row.operation_key, field: row.field, kind: row.kind, value: row.value, createdAt: row.created_at });
const segment = /^[A-Za-z0-9_-]{1,64}$/;
const missing = Symbol("missing");
type Leaf = unknown | typeof missing;

/** Every value the path reaches. An array anywhere on the path, or at its end, stands for each of its elements. Only own keys count. */
const valuesAt = (input: unknown, field: string): Leaf[] => {
  const spread = (value: unknown): unknown[] => Array.isArray(value) ? value.flatMap(spread) : [value];
  let values: Leaf[] = spread(input);
  for (const key of field.split(".")) {
    values = values.flatMap((value) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? spread((value as Record<string, unknown>)[key]) : [missing]);
  }
  return values;
};
/* Compatibility forms, invisible characters and case are taken away before a block compares, so a look-alike spelling of the same text is the same text. */
const plain = (text: string): string => text.normalize("NFKC").replace(/[\p{Cf}\s]/gu, "").toLowerCase();
const ascii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);
/* A pattern's star stands for letters, digits and . _ % + - only, so it never spans an @ or a slash. */
const patternOf = (pattern: string): RegExp => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[A-Za-z0-9._%+-]*")}$`, "i");

/** Whether a rule can be kept as given, and why not. */
export const inputRuleProblem = (rule: Pick<InputRuleV1, "field" | "kind" | "value">): string | undefined => {
  const parts = rule.field.split(".");
  if (parts.length > 8 || !parts.every((part) => segment.test(part))) return "A field is up to 8 names joined by dots, each of letters, digits, _ or -.";
  if (rule.value.length < 1 || rule.value.length > 300) return "A rule's value is 1 to 300 characters.";
  if (rule.kind === "ask_above" && !/^-?\d{1,15}(\.\d{1,6})?$/.test(rule.value)) return "Ask above takes a plain number.";
  if (rule.kind === "allow_match" && (!ascii(rule.value) || !/[^*]/.test(rule.value))) return "A pattern uses plain letters, digits and signs, with * for any run of letters, digits and . _ % + -.";
  return undefined;
};

/** The one judgment of a call's input under the owner's rules for that tool. Block wins over ask, and ask over allow. */
export const judgeInput = (rules: readonly InputRuleV1[], input: unknown): InputVerdictV1 | undefined => {
  for (const rule of rules.filter((item) => item.kind === "block_value")) {
    const blocked = plain(rule.value);
    for (const value of valuesAt(input, rule.field)) {
      if (value === missing || value === null) continue;
      if (typeof value === "object") return { effect: "ask", reason: `"${rule.field}" is not a plain value, so your block rule cannot read it.` };
      const text = String(value);
      if (plain(text) === blocked) return { effect: "block", reason: `Your rule blocks this value of "${rule.field}".` };
      if (!ascii(text.normalize("NFKC"))) return { effect: "ask", reason: `"${rule.field}" has letters your block rule cannot compare safely.` };
    }
  }
  for (const rule of rules.filter((item) => item.kind === "ask_above")) {
    const limit = Number(rule.value);
    for (const value of valuesAt(input, rule.field)) {
      if (typeof value !== "number" || !Number.isFinite(value)) return { effect: "ask", reason: `Your rule asks when "${rule.field}" is above ${rule.value}, and here it is missing or not a plain number.` };
      if (value > limit) return { effect: "ask", reason: `Your rule asks when "${rule.field}" is above ${rule.value}. It is ${value}.` };
    }
  }
  const allows = rules.filter((item) => item.kind === "allow_match");
  if (allows.length === 0) return undefined;
  const fields = [...new Set(allows.map((rule) => rule.field))];
  const holds = fields.every((field) => {
    const patterns = allows.filter((rule) => rule.field === field).map((rule) => patternOf(rule.value));
    return valuesAt(input, field).every((value) => typeof value === "string" && ascii(value) && patterns.some((pattern) => pattern.test(value)));
  });
  return holds ? { effect: "allow", reason: `Your rule allows this ${fields.map((field) => `"${field}"`).join(" and ")}.` } : undefined;
};

export const inputRulesFor = (database: DatabaseSync, connectionId: string, operationKey: string): InputRuleV1[] =>
  (database.prepare("SELECT rule_id, connection_id, operation_key, field, kind, value, created_at FROM tool_input_rules WHERE connection_id = ? AND operation_key = ? ORDER BY created_at, rule_id").all(connectionId, operationKey) as Row[]).map(asRule);

export const listInputRules = (database: DatabaseSync): InputRuleV1[] =>
  (database.prepare("SELECT rule_id, connection_id, operation_key, field, kind, value, created_at FROM tool_input_rules ORDER BY connection_id, operation_key, created_at").all() as Row[]).map(asRule);

/** Adds one rule, or answers why it cannot. */
export const addInputRule = (database: DatabaseSync, rule: Omit<InputRuleV1, "ruleId" | "createdAt">): InputRuleV1 | { readonly refused: string } => {
  const problem = inputRuleProblem(rule);
  if (problem !== undefined) return { refused: problem };
  if (database.prepare("SELECT 1 FROM tool_connections WHERE connection_id = ?").get(rule.connectionId) === undefined) return { refused: "That connection is not on this Mac." };
  const made: InputRuleV1 = { ...rule, ruleId: randomUUID(), createdAt: new Date().toISOString() };
  database.prepare("INSERT INTO tool_input_rules (rule_id, connection_id, operation_key, field, kind, value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(made.ruleId, made.connectionId, made.operationKey, made.field, made.kind, made.value, made.createdAt);
  return made;
};

export const removeInputRule = (database: DatabaseSync, ruleId: string): boolean =>
  database.prepare("DELETE FROM tool_input_rules WHERE rule_id = ?").run(ruleId).changes === 1;
