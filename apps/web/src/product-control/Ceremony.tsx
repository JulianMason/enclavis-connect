import { useEffect, useMemo, useState } from "react";

import type { PackageSourceInputV1, ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";

import { Sheet } from "../ui/Sheet";
import { AgentImport } from "./AgentImport";
import type { ControlTransport, ProductControlEnvelope } from "./types";
import type { AccessControl, AccessTarget, Limit } from "../data/types";

type AuthorityId = "local" | "enclavis";
type Decision = "approve" | "deny";
type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };

/** The only four connection changes the recovered web journeys can ask of ProductControl. */
export type ProductIntent =
  | { readonly kind: "add_model"; readonly provider?: string; readonly endpoint?: string; readonly label?: string; readonly authorityId?: AuthorityId }
  | { readonly kind: "add_tool_source"; readonly protocol?: ToolProtocolV1; readonly source?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly unavailableReason?: string }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "disconnect"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "select_model"; readonly authorityId: AuthorityId; readonly connectionId: string; readonly connectionGeneration: number; readonly modelKey: string; readonly label: string }
  | { readonly kind: "agent_action"; readonly command: "attach" | "attach_model" | "detach" | "update"; readonly agentId: string; readonly label: string; readonly unavailableReason?: string }
  | { readonly kind: "access_change"; readonly access: AccessControl }
  | { readonly kind: "resume_approval"; readonly authorityId?: AuthorityId; readonly invocationId: string; readonly continuationId: string; readonly prompt: string }
  | { readonly kind: "workbench_open"; readonly agentId?: string; readonly label?: string; readonly candidates?: readonly { readonly agentId: string; readonly label: string }[]; readonly unavailableReason?: string }
  | { readonly kind: "workbench_update"; readonly operation?: "install" | "update" | "repair"; readonly targetVersion?: string; readonly unavailableReason?: string }
  | { readonly kind: "skill_import"; readonly unavailableReason?: string }
  | { readonly kind: "agent_import" }
  | { readonly kind: "lifecycle"; readonly action: "stop" | "start" | "restart"; readonly unavailableReason?: string }
  | { readonly kind: "package_install"; readonly label: string; readonly license: string; readonly source: PackageSourceInputV1; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string }
  | { readonly kind: "package_action"; readonly command: "install" | "update" | "enable" | "disable" | "recover" | "uninstall"; readonly packageId: string; readonly revision: number; readonly label: string; readonly license?: string; readonly source?: { readonly kind: string; readonly locator: string }; readonly desiredState?: "enabled" | "disabled"; readonly unavailableReason?: string };

const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect could not complete that action.";
const words = (value: string): string => value.replaceAll("_", " ");
type ResultDisposition = { readonly kind: "success" | "pending" | "failure"; readonly message?: string; readonly url?: string; readonly detail?: Record<string, unknown> };
const disposition = (result: unknown): ResultDisposition => {
  const value = record(result);
  if (value?.schema === "LifecycleAcceptedV1" && value.status === "failed") {
    const stopped = value.terminal === "stopped";
    return { kind: "failure", message: stopped ? "Connect did not return. Start Connect to recover your existing setup." : "Connect is still running, but that lifecycle action did not complete. You can try again." };
  }
  if (value?.schema === "LifecycleAcceptedV1" && ["settling", "stopped", "ready"].includes(String(value.terminal))) return { kind: "success" };
  if (value === undefined || typeof value.status !== "string") return { kind: "failure", message: "Connect returned a result the UI could not verify." };
  const status = value.status;
  if (["applied", "acquired", "updated", "detached", "settled", "opened", "completed", "revoked", "stopped", "scheduled", "focused", "started", "resumed", "fresh_start"].includes(status)) return { kind: "success" };
  if (status === "authorization_pending" && typeof value.authorizationUrl === "string") return { kind: "pending", url: value.authorizationUrl, message: "Finish authorization in the browser, then return to Connect." };
  if (status === "vendor_acquisition_pending" && typeof value.vendorJourneyUrl === "string") return { kind: "pending", url: value.vendorJourneyUrl, message: typeof value.detection === "string" ? value.detection : "Finish the vendor installation, then return to Connect." };
  if (status === "external_configuration_pending") return { kind: "pending", message: "Add the one-time connection details below to the external MCP client, then let it initialize and list tools.", detail: value };
  if (status === "pending") return { kind: "pending", message: typeof value.reason === "string" ? words(value.reason) : "This change is still settling." };
  return { kind: "failure", message: typeof value.reason === "string" ? `${words(value.reason)}. Nothing was applied.` : `${words(status)}. Nothing was applied.` };
};
const authorityOf = (intent: ProductIntent): AuthorityId => "authorityId" in intent ? intent.authorityId ?? "local" : "local";
const readOperation = (action: AccessTarget["actions"][number]): boolean => /^(read|list|search|get|fetch|view|watch|count|describe|explain|preview|export)\b/i.test(`${action.label} ${action.operationKey}`);
const policyFor = (limit: Limit, action: AccessTarget["actions"][number]): "allow" | "require_approval" | "block" => {
  if (limit === "read") return readOperation(action) ? "allow" : "block";
  if (limit === "ask") return readOperation(action) ? "allow" : "require_approval";
  return "allow";
};
const safeRuleId = (value: string): string => `access-${value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 110)}`;
const targetKey = (target: AccessTarget): string => `${target.authorityId}:${target.connectionId}`;
const packageSourceInput = (source: { readonly kind: string; readonly locator: string }): PackageSourceInputV1 | undefined => {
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
const accessCommand = (access: AccessControl, selected: Readonly<Record<string, boolean>>, limits: Readonly<Record<string, Limit>>) => {
  const editableTargets = access.targets.filter((target) => target.disabledReason === undefined);
  const connectionIds = [...new Set(editableTargets.map((target) => target.connectionId))];
  const authorities = [...new Set(editableTargets.map((target) => target.authorityId))];
  const retained = access.toolkit.rules.filter((rule) => rule.selector.connectionId === undefined || !connectionIds.includes(rule.selector.connectionId) || rule.selector.authorityId !== undefined && !authorities.includes(rule.selector.authorityId));
  const generated = [...new Map(editableTargets.map((target) => [targetKey(target), target] as const)).values()].flatMap((target) => {
    const key = targetKey(target);
    const limit = limits[key] ?? target.limit;
    return target.actions.map((action, position) => ({
      ruleId: safeRuleId(`${target.authorityId}-${target.connectionId}-${action.operationKey}-${position}`),
      position: access.toolkit.rules.length + position,
      selector: { schema: "ToolkitSelectorV1" as const, authorityId: target.authorityId, connectionId: target.connectionId, resourceKind: "tool" as const, operationKey: { kind: "exact" as const, value: action.operationKey } },
      action: selected[key] === false ? "block" as const : policyFor(limit, action),
    }));
  });
  return { kind: "update" as const, toolkitId: access.toolkit.toolkitId, generation: access.toolkit.generation, slug: access.toolkit.slug, label: access.toolkit.label, defaultAction: access.toolkit.defaultAction, capabilities: access.toolkit.capabilities, rules: [...retained, ...generated] };
};

const intentTitle = (intent: ProductIntent): string => {
  switch (intent.kind) {
    case "add_model": return "Add model provider";
    case "add_tool_source": return "Add tool source";
    case "reauthorize": return `Reauthorize ${intent.label}`;
    case "disconnect": return `Disconnect ${intent.label}`;
    case "select_model": return `Use ${intent.label} for agents`;
    case "agent_action": return `${intent.command === "detach" ? "Detach" : intent.command === "update" ? "Update" : intent.command === "attach_model" ? "Attach models to" : "Attach"} ${intent.label}`;
    case "access_change": return `${intent.access.ownerLabel} · ${intent.access.kind === "agent" ? "Tool access" : "Agent access"}`;
    case "resume_approval": return "Agent approval";
    case "workbench_open": return intent.label ? `Open ${intent.label}` : "Open agent pane";
    case "workbench_update": return intent.operation === "install" ? "Install Workbench" : intent.operation === "repair" ? "Repair Workbench" : "Update Workbench";
    case "skill_import": return "Import a Skill";
    case "agent_import": return "Import from your agents";
    case "lifecycle": return `${intent.action.charAt(0).toUpperCase()}${intent.action.slice(1)} Connect`;
    case "package_install": return `Install ${intent.label}`;
    case "package_action": return `${intent.command.charAt(0).toUpperCase()}${intent.command.slice(1)} ${intent.label}`;
  }
};

/** A focused owner-plan sheet. It never chooses a mutation on the user's behalf. */
export function Ceremony({ intent, transport, refresh, onClose, onLifecycle }: { intent: ProductIntent; transport: ControlTransport; refresh: () => Promise<void>; onClose: () => void; onLifecycle?: (health: "Ready" | "Stopped") => void }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [authorityId, setAuthorityId] = useState<AuthorityId>(authorityOf(intent));
  const [provider, setProvider] = useState(intent.kind === "add_model" ? intent.provider ?? "" : "");
  const [endpoint, setEndpoint] = useState(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
  const [label, setLabel] = useState("label" in intent ? intent.label ?? "" : "");
  const [protocol, setProtocol] = useState<ToolProtocolV1>(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
  const [source, setSource] = useState(intent.kind === "add_tool_source" ? intent.source ?? "" : "");
  const [secret, setSecret] = useState("");
  const [agentId, setAgentId] = useState(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
  const [accessSelected, setAccessSelected] = useState<Record<string, boolean>>({});
  const [accessLimits, setAccessLimits] = useState<Record<string, Limit>>({});
  const [accessLimitChoice, setAccessLimitChoice] = useState<Limit | "mixed">("ask");
  const [continuation, setContinuation] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    setPending(null); setMessage(null); setContinuation(null); setBusy(false); setAuthorityId(authorityOf(intent));
    setProvider(intent.kind === "add_model" ? intent.provider ?? "" : "");
    setEndpoint(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
    setLabel("label" in intent ? intent.label ?? "" : "");
    setProtocol(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
    setSource(intent.kind === "add_tool_source" ? intent.source ?? "" : "");
    setAgentId(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
    if (intent.kind === "access_change") {
      const selected = Object.fromEntries(intent.access.targets.map((target) => [targetKey(target), target.selected]));
      const limits = Object.fromEntries(intent.access.targets.map((target) => [targetKey(target), target.limit]));
      const unique = [...new Set(intent.access.targets.filter((target) => target.selected).map((target) => target.limit))];
      setAccessSelected(selected);
      setAccessLimits(limits);
      setAccessLimitChoice(unique.length === 1 ? unique[0]! : "mixed");
    } else {
      setAccessSelected({}); setAccessLimits({}); setAccessLimitChoice("ask");
    }
    setSecret("");
  }, [intent]);

  const close = () => { setSecret(""); onClose(); };
  const run = async (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): Promise<unknown> => {
    setBusy(true); setMessage(null);
    try { return await transport.action(envelope(actionId, operation, input)); }
    catch (error) { setMessage(errorText(error)); await refresh(); return undefined; }
    finally { setBusy(false); }
  };
  const settle = async (result: unknown, cancelled = false): Promise<void> => {
    if (result === undefined) return;
    if (cancelled) { close(); return; }
    const outcome = disposition(result);
    if (outcome.kind === "success") { close(); return; }
    if (outcome.url !== undefined) await transport.openAuthorization(outcome.url);
    setContinuation(outcome.detail ?? null);
    setMessage(outcome.message ?? "Connect is waiting for another step.");
  };
  const draft = useMemo(() => {
    const credential = secret ? { kind: "api_key" as const, value: secret } : { kind: "none" as const };
    if (intent.kind === "add_model") return { actionId: "connections.add", label: "model provider", input: { kind: "add_model", authorityId, provider: provider.trim(), endpoint: endpoint.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential } };
    if (intent.kind === "add_tool_source") return { actionId: "connections.add_tool_source", label: "tool source", input: { kind: "add_tool_source", authorityId, protocol, source: source.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential } };
    if (intent.kind === "reauthorize" || intent.kind === "disconnect") return { actionId: intent.kind === "reauthorize" ? "connections.reauthorize" : "connections.disconnect", label: intent.label, input: { kind: intent.kind, authorityId: intent.authorityId, connectionId: intent.connectionId } };
    if (intent.kind === "select_model") return { actionId: "connections.select_model", label: intent.label, input: { kind: "select_model", authorityId: intent.authorityId, connectionId: intent.connectionId, modelKey: intent.modelKey } };
    if (intent.kind === "agent_action") return { actionId: intent.command === "update" ? "agents.update" : "agents.attach", label: intent.label, input: { kind: intent.command, agentId: intent.agentId } };
    if (intent.kind === "access_change") return { actionId: "toolkits.configure", label: intent.access.ownerLabel, input: accessCommand(intent.access, accessSelected, accessLimits) };
    if (intent.kind === "workbench_update") return { actionId: "workbench.update", label: "Workbench", input: {} };
    if (intent.kind === "package_install") return { actionId: "packages.install", label: intent.label, input: { kind: "install", source: intent.source, label: intent.label, license: intent.license, desiredState: intent.desiredState ?? "enabled" } };
    if (intent.kind === "package_action") {
      const input: Record<string, unknown> = { kind: intent.command, packageId: intent.packageId, revision: intent.revision };
      if (intent.command === "install" || intent.command === "update") {
        const source = intent.source;
        if (source === undefined || intent.license === undefined) return null;
        const parsed = packageSourceInput(source);
        if (parsed === undefined) return null;
        Object.assign(input, { source: parsed, label: intent.label, license: intent.license, ...(intent.command === "install" ? { desiredState: intent.desiredState ?? "enabled" } : {}) });
      }
      return { actionId: "packages.install", label: intent.label, input };
    }
    return null;
  }, [accessLimits, accessSelected, authorityId, endpoint, intent, label, protocol, provider, secret, source]);
  const valid = intent.kind === "add_model" ? Boolean(provider.trim() && endpoint.trim()) : intent.kind === "add_tool_source" ? !intent.unavailableReason && Boolean(source.trim()) : intent.kind === "agent_action" ? !intent.unavailableReason : intent.kind === "access_change" ? intent.access.targets.some((target) => target.disabledReason === undefined) : intent.kind === "workbench_open" ? !intent.unavailableReason && Boolean(agentId) : intent.kind === "workbench_update" || intent.kind === "skill_import" ? !intent.unavailableReason : intent.kind === "lifecycle" || intent.kind === "package_action" || intent.kind === "package_install" ? !intent.unavailableReason : true;
  const prepare = async () => {
    if (!draft) return;
    const plan = await run(draft.actionId, "prepare", draft.input);
    setSecret("");
    const value = record(plan);
    if (!value) return;
    if (typeof value.planId !== "string" || typeof value.planDigest !== "string") {
      setMessage(typeof value.reason === "string" ? value.reason : "Connect could not prepare this change.");
      return;
    }
    setPending({ label: draft.label, actionId: draft.actionId, planId: value.planId, planDigest: value.planDigest, plan });
  };
  const prepareSkill = async () => {
    setBusy(true); setMessage(null);
    try {
      const plan = await transport.prepareSkillImport();
      const value = record(plan);
      if (!value || typeof value.planId !== "string" || typeof value.planDigest !== "string") {
        setMessage(typeof value?.reason === "string" ? words(value.reason) : "Connect could not prepare this Skill import.");
        return;
      }
      const planLabel = typeof value.label === "string" ? value.label : "local Skill";
      setPending({ label: planLabel, actionId: "packages.install", planId: value.planId, planDigest: value.planDigest, plan });
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  };
  const decide = async (decision: Decision) => {
    if (!pending) return;
    const result = await run(pending.actionId, "commit", { planId: pending.planId, planDigest: pending.planDigest, decision });
    setPending(null); setSecret("");
    await refresh();
    await settle(result, decision === "deny");
  };
  const direct = async (decision?: Decision) => {
    if (intent.kind === "resume_approval") {
      const result = await run("invocations.resume", "resume", { authorityId: intent.authorityId, invocationId: intent.invocationId, continuationId: intent.continuationId, decision });
      await refresh(); await settle(result, decision === "deny"); return;
    }
    if (intent.kind === "workbench_open") {
      const result = await run("workbench.open", "commit", { agentKind: agentId });
      await refresh(); await settle(result); return;
    }
    if (intent.kind === "lifecycle") {
      const result = await run("product.lifecycle", "commit", { action: intent.action });
      const terminal = record(result)?.terminal;
      if (terminal === "stopped") onLifecycle?.("Stopped");
      if (terminal === "ready") { onLifecycle?.("Ready"); await refresh(); }
      await settle(result);
    }
  };

  if (intent.kind === "agent_import") return <Sheet label={intentTitle(intent)} onClose={close}><AgentImport transport={transport} refresh={refresh} onDone={close} /></Sheet>;
  return <Sheet label={intentTitle(intent)} onClose={close}>
    <div className="panel" aria-label={intentTitle(intent)}>
      <div className="body-top"><h3>{pending ? `Review ${intentTitle(intent)}` : intentTitle(intent)}</h3></div>
      {message ? <p className="acct-note warn">{message}</p> : null}
      {continuation ? <pre className="at-tech">{JSON.stringify(continuation, null, 2)}</pre> : null}
      {pending ? <section className="scroll"><p className="thing-line under">Connect prepared this change. Approval applies the access choices you reviewed and keeps the owner plan bound to this generation.</p>{intent.kind === "access_change" ? <p className="thing-line under">Access remains available through Connect. Credentials are not copied into an agent.</p> : <pre className="at-tech">{JSON.stringify(pending.plan, null, 2)}</pre>}<div className="note-acts"><button className="cta" type="button" disabled={busy} onClick={() => void decide("approve")}>Approve</button><button className="pill" type="button" disabled={busy} onClick={() => void decide("deny")}>Deny</button></div></section> : <section className="scroll">
        {intent.kind === "add_model" ? <>
          <p><label>Provider<input value={provider} onChange={(event) => setProvider(event.target.value)} autoComplete="off" /></label></p>
          <p><label>Endpoint<input value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="Provider endpoint" autoComplete="url" /></label></p>
          <p><label>Connection label <input value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></label></p>
        </> : intent.kind === "add_tool_source" ? <>
          {intent.unavailableReason ? <p className="acct-note warn">{intent.unavailableReason}</p> : <>
            <p><label>Protocol<select value={protocol} onChange={(event) => setProtocol(event.target.value as ToolProtocolV1)}><option value="mcp">MCP</option><option value="openapi">OpenAPI</option><option value="graphql">GraphQL</option><option value="discovery">Discovery</option><option value="website">Website</option><option value="custom">Custom</option></select></label></p>
            <p><label>Source<input value={source} onChange={(event) => setSource(event.target.value)} placeholder="Source address" autoComplete="url" /></label></p>
            <p><label>Connection label <input value={label} onChange={(event) => setLabel(event.target.value)} autoComplete="off" /></label></p>
          </>}
        </> : intent.kind === "reauthorize" || intent.kind === "disconnect" ? <p className="thing-line under">{intent.kind === "reauthorize" ? "Connect will ask this connection’s owner to renew its authorization." : "Disconnecting removes this connection through its owner."}</p>
          : intent.kind === "select_model" ? <p className="thing-line under">Connect will make this discovered model the starting route for attached agents.</p>
          : intent.kind === "agent_action" ? <p className="thing-line under">{intent.unavailableReason ?? (intent.command === "attach_model" ? "Connect will attach the selected model now; tools can be added after a tool source is connected." : `Connect will ask the agent owner to ${intent.command} this detected agent.`)}</p>
            : intent.kind === "access_change" ? <>
              <p className="thing-line under">Choose which {intent.access.kind === "agent" ? "connections this agent may use" : "agents may use this connection"}. Read only blocks changes, asking before changes waits for your approval, and allowing changes remains subject to the source’s own rules.</p>
              <ul className="rows">{intent.access.targets.map((target) => {
                const id = targetKey(target);
                const checked = accessSelected[id] ?? target.selected;
                return <li key={`${target.agentId ?? "connection"}-${id}`} className="row">
                  <label><input type="checkbox" checked={checked} disabled={target.disabledReason !== undefined} onChange={(event) => setAccessSelected((current) => ({ ...current, [id]: event.target.checked }))} /> <span>{target.label}</span></label>
                  <span className="thing-line under">{target.mixed ? "Mixed action policy" : target.limit === "read" ? "Read only" : target.limit === "ask" ? "Ask before changes" : "Allow changes"}{target.disabledReason ? ` · ${target.disabledReason}` : ""}</span>
                </li>;
              })}</ul>
              <p><label>How far may the selected rows go?<select value={accessLimitChoice} onChange={(event) => {
                const value = event.target.value as Limit | "mixed";
                setAccessLimitChoice(value);
                if (value !== "mixed") setAccessLimits((current) => Object.fromEntries(Object.keys(current).map((key) => [key, value])));
              }}><option value="mixed">Leave each as it is</option><option value="read">Read only</option><option value="ask">Ask before changes</option><option value="write">Allow changes</option></select></label></p>
            </>
            : intent.kind === "resume_approval" ? <p className="thing-line under">{intent.prompt}</p>
              : intent.kind === "workbench_open" ? <>{intent.unavailableReason ? <p className="acct-note warn">{intent.unavailableReason}</p> : intent.candidates ? <p><label>Agent<select value={agentId} onChange={(event) => setAgentId(event.target.value)}><option value="">Choose an attached agent</option>{intent.candidates.map((candidate) => <option key={candidate.agentId} value={candidate.agentId}>{candidate.label}</option>)}</select></label></p> : <p className="thing-line under">Connect Desktop will ask Finder for a folder, then pass an opaque folder handle to the Workbench owner.</p>}</>
                : intent.kind === "workbench_update" ? <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? `Connect will prepare the ${intent.operation === "install" ? "verified Workbench installation" : intent.operation === "repair" ? "Herdr-owned OpenCode integration repair" : "available Workbench update"}${intent.targetVersion && intent.operation !== "repair" ? ` to Herdr ${intent.targetVersion}` : ""} for your review.`}</p>
                  : intent.kind === "skill_import" ? <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? "Finder will ask you for one folder. Connect will validate SKILL.md, show the owner-bound revision and digest, then wait for your approval before enabling it."}</p>
                    : intent.kind === "lifecycle" ? <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? (intent.action === "stop" ? "Agents temporarily lose their Connect models and Connections, and running work may stop. Nothing is deleted; your models, credentials, Connections, Skills, Packages and agent configuration remain." : intent.action === "restart" ? "Current agent operations may be interrupted. Nothing in your setup is removed, and Connect will return automatically." : "Connect will start the existing service and restore access to your current setup.")}</p>
                    : intent.kind === "package_install" ? <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? `Connect will install the owner-pinned ${intent.label} package after you review its plan.`}</p>
                      : <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? `Connect will ${intent.command} this package after you confirm.`}</p>}
        {intent.kind === "add_model" || (intent.kind === "add_tool_source" && !intent.unavailableReason) ? <><p><label>Authority<select value={authorityId} onChange={(event) => setAuthorityId(event.target.value as AuthorityId)}><option value="local">This Mac</option><option value="enclavis">Enclavis</option></select></label></p><p><label>API key (optional)<input value={secret} onChange={(event) => setSecret(event.target.value)} type="password" autoComplete="off" /></label></p></> : null}
        <div className="note-acts">{intent.kind === "resume_approval" ? <><button className="cta" type="button" disabled={busy} onClick={() => void direct("approve")}>Approve</button><button className="pill" type="button" disabled={busy} onClick={() => void direct("deny")}>Deny</button></> : intent.kind === "workbench_open" ? <button className="cta" type="button" disabled={busy || !valid} onClick={() => void direct()}>Open Workbench</button> : intent.kind === "skill_import" ? <button className="cta" type="button" disabled={busy || !valid} onClick={() => void prepareSkill()}>Choose Skill folder</button> : intent.kind === "lifecycle" ? <button className="cta" type="button" disabled={busy || !valid} onClick={() => void direct()}>Confirm</button> : <button className="cta" type="button" disabled={busy || !valid} onClick={() => void prepare()}>Review change</button>}<button className="pill" type="button" disabled={busy} onClick={close}>Cancel</button></div>
      </section>}
    </div>
  </Sheet>;
}
