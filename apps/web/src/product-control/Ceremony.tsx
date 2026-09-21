import { useMemo, useState } from "react";

import type { ControlStatusV1 } from "../../../../packages/connect/src/contracts/types";
import type { ControlTransport, ProductControlEnvelope } from "./types";

type Decision = "approve" | "deny";
type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };

const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect could not complete that action.";

/** A single owner-plan ceremony shared by every production mutation surface. */
export function Ceremony({ status, transport, refresh }: { status: ControlStatusV1; transport: ControlTransport; refresh: () => Promise<void> }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<"model" | "tool">("model");
  const [authorityId, setAuthorityId] = useState<"local" | "enclavis">("local");
  const [label, setLabel] = useState("");
  const [source, setSource] = useState("");
  const [secret, setSecret] = useState("");

  const run = async (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): Promise<unknown> => {
    setBusy(true); setMessage(null);
    try { return await transport.action(envelope(actionId, operation, input)); }
    catch (error) { setMessage(errorText(error)); await refresh(); return undefined; }
    finally { setBusy(false); }
  };
  const prepare = async (labelText: string, actionId: string, input: Record<string, unknown>) => {
    const plan = await run(actionId, "prepare", input);
    const value = record(plan);
    if (!value) return;
    if (typeof value.planId !== "string" || typeof value.planDigest !== "string") { setMessage(typeof value.reason === "string" ? value.reason : "Connect could not prepare this change."); return; }
    setPending({ label: labelText, actionId, planId: value.planId, planDigest: value.planDigest, plan });
  };
  const decide = async (decision: Decision) => {
    if (!pending) return;
    const result = await run(pending.actionId, "commit", { planId: pending.planId, planDigest: pending.planDigest, decision });
    setPending(null);
    const value = record(result);
    if (value?.status === "authorization_pending" && typeof value.authorizationUrl === "string") {
      try { await transport.openAuthorization(value.authorizationUrl); setMessage("Your browser is open. Connect will refresh from the owner state when you return."); }
      catch (error) { setMessage(errorText(error)); }
    }
    await refresh();
  };
  const direct = async (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>) => {
    const result = await run(actionId, operation, input);
    const value = record(result);
    if (typeof value?.authorizationUrl === "string") {
      try { await transport.openAuthorization(value.authorizationUrl); setMessage("Your browser is open. Connect will keep reading the owner state; sign-in is never completed by a timer."); }
      catch (error) { setMessage(errorText(error)); }
    }
    await refresh();
  };
  const account = status.product.enclavisAccount;
  const agents = status.product.agentAccess.agents;
  const sources = [...status.product.connections.toolSources, ...status.product.enclavisConnections.toolSources];
  const models = [...status.product.connections.models, ...status.product.enclavisConnections.models];
  const modelInput = useMemo(() => kind === "model"
    ? { kind: "add_model", authorityId, provider: label, endpoint: source, label: label || undefined, credential: secret ? { kind: "api_key", value: secret } : { kind: "none" } }
    : { kind: "add_tool_source", authorityId, protocol: "mcp", source, label: label || undefined, credential: secret ? { kind: "api_key", value: secret } : { kind: "none" } }, [authorityId, kind, label, secret, source]);

  return <aside className="panel" aria-label="Connect actions">
    <div className="body-top"><h3>Connect actions</h3><button className="add quiet" type="button" disabled={busy} onClick={() => void refresh()}>Refresh</button></div>
    {message ? <p className="acct-note warn">{message}</p> : null}
    {pending ? <section className="scroll"><h4>Review {pending.label}</h4><p className="thing-line under">Connect prepared this exact change. Approving sends the displayed plan id and digest back to its owner.</p><pre className="at-tech">{JSON.stringify(pending.plan, null, 2)}</pre><div className="note-acts"><button className="cta" type="button" disabled={busy} onClick={() => void decide("approve")}>Approve</button><button className="pill" type="button" disabled={busy} onClick={() => void decide("deny")}>Deny</button></div></section> : <section className="scroll">
      <h4>Lifecycle</h4>
      <div className="note-acts"><button className="pill" type="button" disabled={busy} onClick={() => void direct("product.lifecycle", "commit", { action: "stop" })}>Stop Connect</button>
        {transport.kind === "tauri" ? <><button className="pill" type="button" disabled={busy} onClick={() => void direct("product.lifecycle", "commit", { action: "start" })}>Start Connect</button><button className="pill" type="button" disabled={busy} onClick={() => void direct("product.lifecycle", "commit", { action: "restart" })}>Restart Connect</button></> : <span className="thing-meta">Starting and restarting require Connect Desktop.</span>}</div>
      <h4>Enclavis account</h4>
      {account.state === "signed_out" || account.state === "reauth_required" ? <button className="pill" type="button" disabled={busy} onClick={() => void direct("enclavis.sign_in", "commit", {})}>Sign in</button> : account.state === "authorizing" ? <span className="thing-meta">Waiting for the browser. Connect does not complete sign-in on a timer.</span> : <button className="pill" type="button" disabled={busy} onClick={() => void direct("enclavis.sign_out", "commit", {})}>Sign out</button>}
      <h4>Add a source</h4>
      <p><select value={kind} onChange={(event) => setKind(event.target.value as "model" | "tool")}><option value="model">Model provider</option><option value="tool">MCP tool source</option></select> <select value={authorityId} onChange={(event) => setAuthorityId(event.target.value as "local" | "enclavis")}><option value="local">This Mac</option><option value="enclavis">Enclavis</option></select></p>
      <p><input value={label} onChange={(event) => setLabel(event.target.value)} placeholder={kind === "model" ? "Provider label" : "Source label"} /></p><p><input value={source} onChange={(event) => setSource(event.target.value)} placeholder={kind === "model" ? "https://provider.example" : "https://server.example/mcp"} /></p><p><input value={secret} onChange={(event) => setSecret(event.target.value)} type="password" placeholder="API key, if required" autoComplete="off" /></p>
      <button className="pill" type="button" disabled={busy || !label || !source} onClick={() => void prepare(kind === "model" ? "model provider" : "tool source", kind === "model" ? "connections.add" : "connections.add_tool_source", modelInput)}>Review change</button>
      <h4>Connections</h4>{[...sources.map((sourceItem) => ({ connectionId: sourceItem.connectionId, authorityId: sourceItem.authorityId, label: sourceItem.label, enabled: sourceItem.enabled })), ...models.map((model) => ({ connectionId: model.connectionId, authorityId: model.authorityId, label: model.label, enabled: model.enabled }))].filter((item, index, all) => all.findIndex((other) => other.connectionId === item.connectionId && other.authorityId === item.authorityId) === index).map((sourceItem) => <p key={`${sourceItem.authorityId}:${sourceItem.connectionId}`}><strong>{sourceItem.label}</strong> <button className="pill" type="button" disabled={busy || !sourceItem.enabled} onClick={() => void prepare(`reauthorize ${sourceItem.label}`, "connections.reauthorize", { kind: "reauthorize", authorityId: sourceItem.authorityId, connectionId: sourceItem.connectionId })}>Reauthorize</button> <button className="pill" type="button" disabled={busy} onClick={() => void prepare(`disconnect ${sourceItem.label}`, "connections.disconnect", { kind: "disconnect", authorityId: sourceItem.authorityId, connectionId: sourceItem.connectionId })}>Disconnect</button></p>)}
      <h4>Agents</h4>{agents.map((agent) => <p key={agent.agentId}><strong>{agent.displayName}</strong> {agent.attached ? <button className="pill" type="button" disabled={busy} onClick={() => void prepare(`detach ${agent.displayName}`, "agents.attach", { kind: "detach", agentId: agent.agentId })}>Detach</button> : <button className="pill" type="button" disabled={busy || !agent.installed} onClick={() => void prepare(`attach ${agent.displayName}`, "agents.attach", { kind: "attach", agentId: agent.agentId })}>Attach</button>} {agent.updateAvailable ? <button className="pill" type="button" disabled={busy} onClick={() => void prepare(`update ${agent.displayName}`, "agents.update", { agentId: agent.agentId })}>Update</button> : null}</p>)}
      <h4>Pending approvals</h4>{status.pendingApprovals.map((approval) => <p key={approval.continuationId}>{approval.prompt} <button className="pill" type="button" disabled={busy} onClick={() => void direct("invocations.resume", "resume", { authorityId: approval.authorityId, invocationId: approval.invocationId, continuationId: approval.continuationId, decision: "approve" })}>Approve</button> <button className="pill" type="button" disabled={busy} onClick={() => void direct("invocations.resume", "resume", { authorityId: approval.authorityId, invocationId: approval.invocationId, continuationId: approval.continuationId, decision: "deny" })}>Deny</button></p>)}
      <h4>Workbench</h4>{transport.kind === "tauri" ? <>{agents.filter((agent) => agent.attached).map((agent) => <button key={agent.agentId} className="pill" type="button" disabled={busy} onClick={() => void direct("workbench.open", "commit", { agentKind: agent.agentId })}>Open {agent.displayName}</button>)}{status.product.workbench.status === "ready" && status.product.workbench.updateAvailable ? <button className="pill" type="button" disabled={busy} onClick={() => void prepare("Workbench update", "workbench.update", {})}>Review update</button> : null}</> : <span className="thing-meta">Opening a Workbench needs Connect Desktop.</span>}
    </section>}
  </aside>;
}
