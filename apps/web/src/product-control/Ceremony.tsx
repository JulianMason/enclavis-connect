import { useEffect, useMemo, useState } from "react";

import type { ToolProtocolV1 } from "../../../../packages/connect/src/contracts/types";

import { Sheet } from "../ui/Sheet";
import type { ControlTransport, ProductControlEnvelope } from "./types";

type AuthorityId = "local" | "enclavis";
type Decision = "approve" | "deny";
type Pending = { readonly label: string; readonly actionId: string; readonly planId: string; readonly planDigest: string; readonly plan: unknown };

/** The only four connection changes the recovered web journeys can ask of ProductControl. */
export type ConnectionIntent =
  | { readonly kind: "add_model"; readonly provider?: string; readonly endpoint?: string; readonly label?: string; readonly authorityId?: AuthorityId }
  | { readonly kind: "add_tool_source"; readonly protocol?: ToolProtocolV1; readonly source?: string; readonly label?: string; readonly authorityId?: AuthorityId; readonly unavailableReason?: string }
  | { readonly kind: "reauthorize"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string }
  | { readonly kind: "disconnect"; readonly connectionId: string; readonly authorityId: AuthorityId; readonly label: string };

const envelope = (actionId: string, operation: ProductControlEnvelope["operation"], input: Record<string, unknown>): ProductControlEnvelope => ({ schema: "connect.control.v1", actionId, operation, input });
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const errorText = (error: unknown): string => error instanceof Error ? error.message : "Connect could not complete that action.";

const intentTitle = (intent: ConnectionIntent): string => {
  switch (intent.kind) {
    case "add_model": return "Add model provider";
    case "add_tool_source": return "Add tool source";
    case "reauthorize": return `Reauthorize ${intent.label}`;
    case "disconnect": return `Disconnect ${intent.label}`;
  }
};

/** A focused owner-plan sheet. It never chooses a mutation on the user's behalf. */
export function Ceremony({ intent, transport, refresh, onClose }: { intent: ConnectionIntent; transport: ControlTransport; refresh: () => Promise<void>; onClose: () => void }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [authorityId, setAuthorityId] = useState<AuthorityId>(intent.authorityId ?? "local");
  const [provider, setProvider] = useState(intent.kind === "add_model" ? intent.provider ?? "" : "");
  const [endpoint, setEndpoint] = useState(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
  const [label, setLabel] = useState("label" in intent ? intent.label ?? "" : "");
  const [protocol, setProtocol] = useState<ToolProtocolV1>(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
  const [source, setSource] = useState(intent.kind === "add_tool_source" ? intent.source ?? "" : "");
  const [secret, setSecret] = useState("");

  useEffect(() => {
    setPending(null); setMessage(null); setBusy(false); setAuthorityId(intent.authorityId ?? "local");
    setProvider(intent.kind === "add_model" ? intent.provider ?? "" : "");
    setEndpoint(intent.kind === "add_model" ? intent.endpoint ?? "" : "");
    setLabel("label" in intent ? intent.label ?? "" : "");
    setProtocol(intent.kind === "add_tool_source" && intent.protocol ? intent.protocol : "mcp");
    setSource(intent.kind === "add_tool_source" ? intent.source ?? "" : "");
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
    return { actionId: intent.kind === "reauthorize" ? "connections.reauthorize" : "connections.disconnect", label: intent.label, input: { kind: intent.kind, authorityId: intent.authorityId, connectionId: intent.connectionId } };
  }, [authorityId, endpoint, intent, label, protocol, provider, secret, source]);
  const valid = intent.kind === "add_model" ? Boolean(provider.trim() && endpoint.trim()) : intent.kind === "add_tool_source" ? !intent.unavailableReason && Boolean(source.trim()) : true;
  const prepare = async () => {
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
        </> : <p className="thing-line under">{intent.kind === "reauthorize" ? "Connect will ask this connection’s owner to renew its authorization." : "Disconnecting removes this connection through its owner."}</p>}
        {intent.kind === "add_model" || (intent.kind === "add_tool_source" && !intent.unavailableReason) ? <><p><label>Authority<select value={authorityId} onChange={(event) => setAuthorityId(event.target.value as AuthorityId)}><option value="local">This Mac</option><option value="enclavis">Enclavis</option></select></label></p><p><label>API key (optional)<input value={secret} onChange={(event) => setSecret(event.target.value)} type="password" autoComplete="off" /></label></p></> : null}
        <div className="note-acts"><button className="cta" type="button" disabled={busy || !valid} onClick={() => void prepare()}>Review change</button><button className="pill" type="button" disabled={busy} onClick={close}>Cancel</button></div>
      </section>}
    </div>
  </Sheet>;
}
