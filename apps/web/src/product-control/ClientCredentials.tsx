import type { ReactNode } from "react";

import { hostOfAddress } from "../data/catalogue-address";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/Select";
import { KEYCHAIN } from "../data/platform";

/** A machine to machine sign in as the person types it. The secret is kept only until the change is saved. */
export type ClientDraft = { readonly tokenEndpoint: string; readonly clientId: string; readonly clientSecret: string; readonly scope: string; readonly audience: string; readonly send: "basic" | "body" };
const EMPTY_CLIENT: ClientDraft = { tokenEndpoint: "", clientId: "", clientSecret: "", scope: "", audience: "", send: "basic" };

/** The client sign in as saved, without its secret. */
export type SavedClient = { readonly tokenEndpoint: string; readonly clientId: string; readonly scopes: readonly string[]; readonly audience?: string; readonly clientAuthentication: "basic" | "body" | "jwt_bearer" };
export const clientDraftOf = (saved: SavedClient | undefined): ClientDraft => saved === undefined ? EMPTY_CLIENT : { tokenEndpoint: saved.tokenEndpoint, clientId: saved.clientId, clientSecret: "", scope: saved.scopes.join(" "), audience: saved.audience ?? "", send: saved.clientAuthentication === "body" ? "body" : "basic" };

/** The credential Connect asks for, once the token address, client ID and secret are all there. A change to a saved sign in may leave the secret out to keep it, and an unchanged one asks for nothing. */
export const clientCredential = (draft: ClientDraft, saved?: ClientDraft) => saved !== undefined && (Object.keys(draft) as (keyof ClientDraft)[]).every((key) => draft[key] === saved[key]) ? undefined : draft.tokenEndpoint.trim() && draft.clientId.trim() && (draft.clientSecret || saved) ? {
  kind: "client_credentials" as const,
  tokenEndpoint: draft.tokenEndpoint.trim(),
  clientId: draft.clientId.trim(),
  ...(draft.clientSecret ? { clientSecret: draft.clientSecret } : {}),
  scopes: draft.scope.split(/\s+/).filter(Boolean),
  clientAuthentication: draft.send,
  ...(draft.audience.trim() ? { audience: draft.audience.trim() } : {}),
} : undefined;

export const Box = ({ id, label, note, children }: { id: string; label: string; note?: string; children: ReactNode }) => <>
  <div className="field"><label htmlFor={id}>{label}</label>{children}</div>
  {note ? <p className="field-note">{note}</p> : null}
</>;

export const ClientCredentialsFields = ({ draft, onDraft, replacing }: { draft: ClientDraft; onDraft: (next: ClientDraft) => void; replacing?: boolean }) => {
  const set = (key: keyof ClientDraft) => (value: string) => onDraft({ ...draft, [key]: value });
  const host = hostOfAddress(draft.tokenEndpoint.trim()) || undefined;
  return <>
    <Box id="cer-token" label="Token address"><input id="cer-token" value={draft.tokenEndpoint} onChange={(event) => set("tokenEndpoint")(event.target.value)} placeholder="https://auth.example.com/oauth/token" autoComplete="url" spellCheck={false} /></Box>
    <Box id="cer-client" label="Client ID"><input id="cer-client" value={draft.clientId} onChange={(event) => set("clientId")(event.target.value)} autoComplete="off" spellCheck={false} /></Box>
    <Box id="cer-client-secret" label="Client secret" note={`${replacing ? "Leave the secret empty to keep the saved one. " : ""}${host ? `Saved in ${KEYCHAIN} and sent only to ${host}. Harnesses never see it.` : `Saved in ${KEYCHAIN}. Harnesses never see it.`}`}><input id="cer-client-secret" value={draft.clientSecret} onChange={(event) => set("clientSecret")(event.target.value)} type="password" autoComplete="off" /></Box>
    <Box id="cer-scope" label="Scope (optional)"><input id="cer-scope" value={draft.scope} onChange={(event) => set("scope")(event.target.value)} placeholder="read write" autoComplete="off" spellCheck={false} /></Box>
    <Box id="cer-audience" label="Audience (optional)"><input id="cer-audience" value={draft.audience} onChange={(event) => set("audience")(event.target.value)} autoComplete="off" spellCheck={false} /></Box>
    <Box id="cer-send" label="How to send the secret" note="Most token addresses take it in the header. If yours refuses it, try the form body.">
      <Select value={draft.send} onValueChange={set("send")}><SelectTrigger id="cer-send"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="basic">In the header</SelectItem><SelectItem value="body">In the form body</SelectItem></SelectContent></Select>
    </Box>
  </>;
};
