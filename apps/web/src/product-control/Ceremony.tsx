import { useEffect, useMemo, useState } from "react";

import type { ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";

import { Sheet } from "../ui/Sheet";
import type { ControlTransport, ProductControlEnvelope } from "./types";

type AuthorityId = "local" | "enclavis";
type Decision = "approve" | "deny";
type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };

/** The only four connection changes the recovered web journeys can ask of ProductControl. */
export type ProductIntent =
  | { readonly kind: "add_model"; readonly provider?: string; readonly endpoint?: string; readonly label?: string; readonly authorityId?: AuthorityId }
  | { readonly kind: "add_tool_source"; readonly protocol?: ToolProtocolV1; readonly source?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly unavailableReason?: string }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "disconnect"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "agent_action"; readonly command: "attach" | "detach" | "update"; readonly agentId: string; readonly label: string; readonly unavailableReason?: string }
  | { readonly kind: "resume_approval"; readonly authorityId?: AuthorityId; readonly invocationId: string; readonly continuationId: string; readonly prompt: string }
  | { readonly kind: "workbench_open"; readonly agentId?: string; readonly label?: string; readonly candidates?: readonly { readonly agentId: string; readonly label: string }[]; readonly unavailableReason?: string }
  | { readonly kind: "workbench_update"; readonly unavailableReason?: string }
  | { readonly kind: "lifecycle"; readonly action: "stop" | "start" | "restart"; readonly unavailableReason?: string };

const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect could not complete that action.";
const authorityOf = (intent: ProductIntent): AuthorityId => "authorityId" in intent ? intent.authorityId ?? "local" : "local";

const intentTitle = (intent: ProductIntent): string => {
  switch (intent.kind) {
    case "add_model": return "Add model provider";
    case "add_tool_source": return "Add tool source";
    case "reauthorize": return `Reauthorize ${intent.label}`;
    case "disconnect": return `Disconnect ${intent.label}`;
    case "agent_action": return `${intent.command === "detach" ? "Detach" : intent.command === "update" ? "Update" : "Attach"} ${intent.label}`;
    case "resume_approval": return "Agent approval";
    case "workbench_open": return intent.label ? `Open ${intent.label}` : "Open agent pane";
    case "workbench_update": return "Update Workbench";
    case "lifecycle": return `${intent.action.charAt(0).toUpperCase()}${intent.action.slice(1)} Connect`;
  }
};

/** A focused owner-plan sheet. It never chooses a mutation on the user's behalf. */
export function Ceremony({ intent, transport, refresh, onClose }: { intent: ProductIntent; transport: ControlTransport; refresh: () => Promise<void>; onClose: () => void }) {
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

  useEffect(() => {
    setPending(null); setMessage(null); setBusy(false); setAuthorityId(authorityOf(intent));
    setProvider(intent.kind === "add_model" ? intent.provider ?? "" : "");
    setEndpoint(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
    setLabel("label" in intent ? intent.label ?? "" : "");
    setProtocol(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
    setSource(intent.kind === "add_tool_source" ? intent.source ?? "" : "");
    setAgentId(intent.kind === "workbench_open" ? intent.agentId ?? "" : "");
    setSecret("");
  }, [intent]);

  const close = () => { setSecret(""); onClose(); };
  const run = async (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): Promise<unknown> => {
    setBusy(true); setMessage(null);
    try { return await transport.action(envelope(actionId, operation, input)); }
    catch (error) { setMessage(errorText(error)); await refresh(); return undefined; }
    finally { setBusy(false); }
  };
  const draft = useMemo(() => {
    const credential = secret ? { kind: "api_key" as const, value: secret } : { kind: "none" as const };
    if (intent.kind === "add_model") return { actionId: "connections.add", label: "model provider", input: { kind: "add_model", authorityId, provider: provider.trim(), endpoint: endpoint.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential } };
    if (intent.kind === "add_tool_source") return { actionId: "connections.add_tool_source", label: "tool source", input: { kind: "add_tool_source", authorityId, protocol, source: source.trim(), ...(label.trim() ? { label: label.trim() } : {}), credential } };
    if (intent.kind === "reauthorize" || intent.kind === "disconnect") return { actionId: intent.kind === "reauthorize" ? "connections.reauthorize" : "connections.disconnect", label: intent.label, input: { kind: intent.kind, authorityId: intent.authorityId, connectionId: intent.connectionId } };
    if (intent.kind === "agent_action") return { actionId: intent.command === "update" ? "agents.update" : "agents.attach", label: intent.label, input: { kind: intent.command, agentId: intent.agentId } };
    return intent.kind === "workbench_update" ? { actionId: "workbench.update", label: "Workbench", input: {} } : null;
  }, [authorityId, endpoint, intent, label, protocol, provider, secret, source]);
  const valid = intent.kind === "add_model" ? Boolean(provider.trim() && endpoint.trim()) : intent.kind === "add_tool_source" ? !intent.unavailableReason && Boolean(source.trim()) : intent.kind === "agent_action" ? !intent.unavailableReason : intent.kind === "workbench_open" ? !intent.unavailableReason && Boolean(agentId) : intent.kind === "workbench_update" ? !intent.unavailableReason : intent.kind === "lifecycle" ? !intent.unavailableReason : true;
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
  const decide = async (decision: Decision) => {
    if (!pending) return;
    const result = await run(pending.actionId, "commit", { planId: pending.planId, planDigest: pending.planDigest, decision });
    setPending(null); setSecret("");
    await refresh();
    if (result !== undefined) close();
  };
  const direct = async (decision?: Decision) => {
    if (intent.kind === "resume_approval") {
      const result = await run("invocations.resume", "resume", { authorityId: intent.authorityId, invocationId: intent.invocationId, continuationId: intent.continuationId, decision });
      await refresh(); if (result !== undefined) close(); return;
    }
    if (intent.kind === "workbench_open") {
      const result = await run("workbench.open", "commit", { agentKind: agentId });
      await refresh(); if (result !== undefined) close(); return;
    }
    if (intent.kind === "lifecycle") {
      const result = await run("product.lifecycle", "commit", { action: intent.action });
      await refresh(); if (result !== undefined) close();
    }
  };

  return <Sheet label={intentTitle(intent)} onClose={close}>
    <div className="panel" aria-label={intentTitle(intent)}>
      <div className="body-top"><h3>{pending ? `Review ${intentTitle(intent)}` : intentTitle(intent)}</h3></div>
      {message ? <p className="acct-note warn">{message}</p> : null}
      {pending ? <section className="scroll"><p className="thing-line under">Connect prepared this redacted owner plan. Approval sends this plan id and digest back to its owner.</p><pre className="at-tech">{JSON.stringify(pending.plan, null, 2)}</pre><div className="note-acts"><button className="cta" type="button" disabled={busy} onClick={() => void decide("approve")}>Approve</button><button className="pill" type="button" disabled={busy} onClick={() => void decide("deny")}>Deny</button></div></section> : <section className="scroll">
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
          : intent.kind === "agent_action" ? <p className="thing-line under">{intent.unavailableReason ?? `Connect will ask the agent owner to ${intent.command} this detected agent.`}</p>
            : intent.kind === "resume_approval" ? <p className="thing-line under">{intent.prompt}</p>
              : intent.kind === "workbench_open" ? <>{intent.unavailableReason ? <p className="acct-note warn">{intent.unavailableReason}</p> : intent.candidates ? <p><label>Agent<select value={agentId} onChange={(event) => setAgentId(event.target.value)}><option value="">Choose an attached agent</option>{intent.candidates.map((candidate) => <option key={candidate.agentId} value={candidate.agentId}>{candidate.label}</option>)}</select></label></p> : <p className="thing-line under">Connect Desktop will ask Finder for a folder, then pass an opaque folder handle to the Workbench owner.</p>}</>
                : intent.kind === "workbench_update" ? <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? "Connect will prepare the available Workbench update for your review."}</p>
                  : <p className={intent.unavailableReason ? "acct-note warn" : "thing-line under"}>{intent.unavailableReason ?? `Connect will ${intent.action} after you confirm.`}</p>}
        {intent.kind === "add_model" || (intent.kind === "add_tool_source" && !intent.unavailableReason) ? <><p><label>Authority<select value={authorityId} onChange={(event) => setAuthorityId(event.target.value as AuthorityId)}><option value="local">This Mac</option><option value="enclavis">Enclavis</option></select></label></p><p><label>API key (optional)<input value={secret} onChange={(event) => setSecret(event.target.value)} type="password" autoComplete="off" /></label></p></> : null}
        <div className="note-acts">{intent.kind === "resume_approval" ? <><button className="cta" type="button" disabled={busy} onClick={() => void direct("approve")}>Approve</button><button className="pill" type="button" disabled={busy} onClick={() => void direct("deny")}>Deny</button></> : intent.kind === "workbench_open" ? <button className="cta" type="button" disabled={busy || !valid} onClick={() => void direct()}>Open Workbench</button> : intent.kind === "lifecycle" ? <button className="cta" type="button" disabled={busy || !valid} onClick={() => void direct()}>Confirm</button> : <button className="cta" type="button" disabled={busy || !valid} onClick={() => void prepare()}>Review change</button>}<button className="pill" type="button" disabled={busy} onClick={close}>Cancel</button></div>
      </section>}
    </div>
  </Sheet>;
}
