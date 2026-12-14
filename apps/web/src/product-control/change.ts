/* What a change sends to ProductControl, and how its answer reads. */
import type { PackageSourceInputV1 } from "../../../../packages/connect/src/contracts/types";

import type { AccessControl, AccessTarget, Limit } from "../data/types";
import type { Pending, Planned } from "./intent";
import { plain, rolledBack } from "./plain";
import { policyFor } from "./tool-words";
import type { LifecycleAcceptedV1, ProductControlEnvelope } from "./types";

export const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
export const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/* An approval that got no answer may have run, so its sheet never says that nothing changed. */
export const LOST = "Connect stopped before it answered this change. Try again to see what it did.";
export const BUSY = "herdr_update_in_progress";
/* A plan turned down, or one that ran out, can no longer run. */
export const ENDED = ["owner_denied", "plan_expired", "invalid_or_expired_update_plan"];
export const REPLAN = ["plan_expired", "generation_conflict", "invalid_confirmation", "invalid_or_expired_update_plan"];
export const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect stopped before it finished and did not say why. Try again. If it happens again, restart Connect.";
type ResultDisposition = { readonly kind: "success" | "pending" | "failure"; readonly message?: string; readonly url?: string; readonly detail?: Record<string, unknown> };
const UNCHECKED: ResultDisposition = { kind: "failure", message: "Connect gave an answer it could not check. Refresh, then try again." };
const lifecycleDisposition = (answer: LifecycleAcceptedV1): ResultDisposition => {
  if (answer.status === "failed") return { kind: "failure", message: answer.terminal === "stopped" ? "Connect did not come back. Start Connect again. Your setup is safe." : "Connect is still running, but that did not finish. Try again." };
  switch (answer.terminal) {
    case "stopped": case "ready": case "settling": return { kind: "success" };
    default: { const unknown: never = answer.terminal; void unknown; return UNCHECKED; }
  }
};
export const disposition = (result: unknown, packageChange = false): ResultDisposition => {
  const value = record(result);
  if (value?.schema === "LifecycleAcceptedV1") return lifecycleDisposition(result as LifecycleAcceptedV1);
  if (value === undefined || typeof value.status !== "string") return UNCHECKED;
  const status = value.status;
  if (["applied", "acquired", "updated", "detached", "settled", "opened", "completed", "revoked", "stopped", "scheduled", "focused", "started", "resumed", "fresh_start"].includes(status)) return { kind: "success" };
  if (status === "authorization_pending" && typeof value.authorizationUrl === "string") return { kind: "pending", url: value.authorizationUrl, message: "Finish signing in in your browser, then come back to Connect." };
  if (status === "vendor_acquisition_pending" && typeof value.vendorJourneyUrl === "string") return { kind: "pending", url: value.vendorJourneyUrl, message: typeof value.detection === "string" ? value.detection : "Finish the install in your browser, then come back to Connect." };
  if (status === "external_configuration_pending") return { kind: "pending", message: "Copy these details into the other app. Then open it once so it can find its tools.", detail: value };
  if (status === "pending") return { kind: "pending", message: typeof value.reason === "string" ? plain(value.reason) : "Connect is still finishing this change." };
  if (status === "rolled_back") return { kind: "failure", message: rolledBack(typeof value.reason === "string" ? value.reason : undefined, record(value.canaryStop)) };
  const reason = typeof value.reason === "string" ? value.reason : status;
  const detail = typeof value.detail === "string" ? value.detail : undefined;
  /* An apply failure that says its own cause and fix stands alone; the general words would give a second, wrong fix.
     One that does not say may have changed part of it, so it never claims nothing changed: the page shows what Connect now holds. */
  if (reason === "apply_failed") return { kind: "failure", message: detail ?? (packageChange
    ? "Connect could not finish the change and did not say why. Part of it may have changed. Close this: the page now shows what each harness holds and the one step that makes it whole."
    : "Connect could not finish the change and did not say why. Part of it may have changed: the page now shows what each harness holds. Try again. If it fails again, restart Connect first.") };
  /* A plan that ran out, one made before another change, or one Connect no longer holds after a restart, changed nothing and is made again from what is there now. Its own detail says what changed. */
  if (REPLAN.includes(reason)) return { kind: "failure", message: detail ?? (packageChange && reason === "generation_conflict" ? "This Package changed since you opened this. Review it again." : plain(reason)) };
  /* Another pane change was running, so this one waits, still open, and its own words say so. */
  if (reason === BUSY) return { kind: "failure", message: detail ?? plain(reason) };
  /* A refusal that names its own cause and fix says what happened and what to do; the code's general words would not. */
  if (typeof value.cause === "string" && typeof value.fix === "string") return { kind: "failure", message: `${value.cause} ${value.fix}` };
  const said = plain(reason);
  return { kind: "failure", message: `${said} ${detail ?? (/nothing changed|changed nothing/i.test(said) ? "" : "Nothing changed.")}`.trim() };
};
export const plannedOf = (pending: Pending): Planned => {
  const value = record(pending.plan);
  const lines = record(value?.changeSummary)?.redactedChanges;
  const expiresAt = typeof value?.expiresAt === "string" ? Date.parse(value.expiresAt) : Number.NaN;
  return { ...pending, changes: Array.isArray(lines) ? lines.filter((line): line is string => typeof line === "string") : [], expiresAtMs: Number.isFinite(expiresAt) ? expiresAt : 0 };
};
const safeRuleId = (value: string): string => `access-${value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 110)}`;
export const targetKey = (target: AccessTarget): string => `${target.authorityId}:${target.connectionId}`;
// The control bridge may reorder object keys, but rule order and every selector must match.
export const sameCommand = (asked: unknown, planned: unknown): boolean => {
  const canonical = (value: unknown) => JSON.stringify(value, (_, part: unknown) => {
    const object = record(part);
    return object ? Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]])) : part;
  });
  return canonical(asked) === canonical(planned);
};
export const packageSourceInput = (source: { readonly kind: string; readonly locator: string }): PackageSourceInputV1 | undefined => {
  if (source.kind === "local_directory") return { kind: "local_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "claude_plugin_directory") return { kind: "claude_plugin_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "codex_plugin_directory") return { kind: "codex_plugin_directory", rootPath: source.locator.replace(/^file:\/\//, ""), locator: source.locator };
  if (source.kind === "external_descriptor") return { kind: "external_descriptor", descriptorPath: source.locator.replace(/^file:\/\//, "") };
  if (source.kind === "generated_descriptor") {
    const capabilityId = source.locator.split("/").at(-1);
    return capabilityId ? { kind: "generated_descriptor", capabilityId } : undefined;
  }
  return undefined;
};
const changedTarget = (target: AccessTarget, on: boolean, limit?: Limit) => on !== target.selected || on && limit !== undefined && (target.mixed || limit !== target.limit);
export const previewTarget = (target: AccessTarget, selected: boolean, choice?: Limit): AccessTarget => {
  if (!changedTarget(target, selected, choice)) return target;
  const limit = choice ?? target.limit;
  return { ...target, selected, limit, mixed: false, actions: target.actions.map(action => ({ ...action, policy: policyFor(limit, action) })) };
};
export const accessCommand = (access: AccessControl, selected: Readonly<Record<string, boolean>>, limits: Readonly<Record<string, Limit>>) => {
  // Saving a different row must not flatten a mixed policy or change a separate toolkit.
  const editableTargets = access.targets.filter((target) => {
    const key = targetKey(target);
    const on = selected[key] ?? target.selected;
    return target.disabledReason === undefined && changedTarget(target, on, limits[key]);
  });
  const retained = access.toolkit.rules.filter(({ selector }) => !editableTargets.some(target =>
    selector.connectionId === target.connectionId && selector.authorityId === target.authorityId && selector.resourceKind === "tool" &&
    selector.operationKey?.kind === "exact" && target.actions.some(action => action.operationKey === selector.operationKey?.value)));
  let next = retained.reduce((position, rule) => Math.max(position, rule.position + 1), 0);
  const taken = new Set(retained.map(rule => rule.ruleId));
  const generated = [...new Map(editableTargets.map((target) => [targetKey(target), target] as const)).values()].flatMap((target) => {
    const key = targetKey(target);
    const limit = limits[key] ?? target.limit;
    return target.actions.map((action) => {
      const position = next++;
      let salt = 0, ruleId: string;
      do { ruleId = safeRuleId(`${position}-${salt++}-${target.authorityId}-${target.connectionId}-${action.operationKey}`); } while (taken.has(ruleId));
      taken.add(ruleId);
      return {
        ruleId, position,
        selector: { schema: "ToolkitSelectorV1" as const, authorityId: target.authorityId, connectionId: target.connectionId, resourceKind: "tool" as const, operationKey: { kind: "exact" as const, value: action.operationKey } },
        action: selected[key] === false ? "block" as const : policyFor(limit, action),
      };
    });
  });
  return { kind: "update" as const, toolkitId: access.toolkit.toolkitId, generation: access.toolkit.generation, slug: access.toolkit.slug, label: access.toolkit.label, defaultAction: access.toolkit.defaultAction, capabilities: access.toolkit.capabilities, rules: [...retained, ...generated] };
};

/* Giving an agent more reach is the one access change worth a second look,
   so it is said back in plain words before it is saved. Narrowing access is not. */
const RANK: Record<Limit, number> = { read: 0, ask: 1, write: 2 };
export const raisedAccess = (access: AccessControl, selected: Readonly<Record<string, boolean>>, limits: Readonly<Record<string, Limit>>): string[] => [...new Set(access.targets.filter((target) => target.disabledReason === undefined).flatMap((target) => {
  const key = targetKey(target);
  const on = selected[key] ?? target.selected;
  const limit = limits[key] ?? target.limit;
  if (!on || (target.selected && (limits[key] === undefined || !target.mixed && RANK[limit] <= RANK[target.limit]))) return [];
  const [who, what] = access.kind === "agent" ? [[access.ownerLabel, ...(access.sharedWith ?? [])].join(", "), target.label] : [target.label, access.ownerLabel];
  return [limit === "read" || target.actions.every(action => action.sourceFloor === "allow") ? `Read only: ${who} in ${what}.` : limit === "ask" ? `Ask before changes: ${who} in ${what}.` : `Changes permitted: ${who} in ${what}.`];
}))];

