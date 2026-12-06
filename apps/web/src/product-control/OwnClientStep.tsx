import type { OAuthClientSetupV1 } from "../../../../packages/connect/src/contracts/types";
import { Box } from "./ClientCredentials";
import { KEYCHAIN, THIS_MAC } from "../data/platform";

/**
 * The app the owner registers with a service that will not let Connect register one: from its setup when adding,
 * or from the client ID saved with a sign in when signing in again. The secret is kept only until the change is saved.
 */
export type OwnClient = { readonly setup?: OAuthClientSetupV1; readonly clientId: string; readonly clientSecret: string };

const GUIDES = ["slack", "google", "other"];
export const ownClientOf = (value: Record<string, unknown>): OwnClient | null => {
  const setup = value.reason === "sign_in_unavailable" && typeof value.clientSetup === "object" && value.clientSetup !== null ? value.clientSetup as Record<string, unknown> : undefined;
  return setup && GUIDES.includes(String(setup.guide)) && typeof setup.host === "string" && typeof setup.callback === "string" ? { setup: setup as unknown as OAuthClientSetupV1, clientId: "", clientSecret: "" } : null;
};

/** Google always gives its apps a secret, so the step waits for both there. Slack's app signs in with PKCE and no secret. */
export const ownClientCredential = (own: OwnClient | null) => own && own.clientId.trim() && (own.clientSecret || own.setup?.guide !== "google") ? { kind: "detect" as const, clientId: own.clientId.trim(), ...(own.clientSecret ? { clientSecret: own.clientSecret } : {}) } : undefined;

/** Signing in again keeps the saved secret for the same client ID. A Slack app has none, so the provider says whether one was needed. */
export const ownClientChange = (own: OwnClient | null) => !own ? {} : own.clientId.trim() ? { clientId: own.clientId.trim(), ...(own.clientSecret ? { clientSecret: own.clientSecret } : {}) } : undefined;

const STEPS = {
  slack: ["Press Create the Slack app. Then press Create on the Slack page.", "Install the app to your workspace when Slack asks.", "Open Basic Information. Copy the Client ID into the box below."],
  google: ["Open Google Cloud and pick a project.", "Turn on the API for this service in APIs and Services.", "Set up the consent screen. Add your own Google account as a test user.", "Create an OAuth client ID. Choose Desktop app as the type.", "Copy the Client ID and Client Secret into the boxes below."],
  other: ["Register an app there. Give it the callback below.", "Copy its Client ID and Client Secret into the boxes below."],
} as const;
const OPEN = { slack: "Create the Slack app", google: "Open Google Cloud", other: "" } as const;

export const OwnClientStep = ({ own, onOwn, open }: { own: OwnClient; onOwn: (next: OwnClient) => void; open?: (address: string) => void }) => {
  const fields = <>
    <Box id="cer-own-client" label="Client ID"><input id="cer-own-client" value={own.clientId} onChange={(event) => onOwn({ ...own, clientId: event.target.value })} autoComplete="off" spellCheck={false} /></Box>
    <Box id="cer-own-secret" label={own.setup === undefined ? "New client secret (optional)" : own.setup.guide === "google" ? "Client secret" : "Client secret (optional)"} note={own.setup === undefined ? "Leave it empty to keep the saved secret, or when the app has none. Harnesses never see it." : own.setup.guide === "slack" ? `Leave it empty. Slack signs in from ${THIS_MAC} without it. Add it only if Slack refuses the sign in. Harnesses never see it.` : `Saved in ${KEYCHAIN} once the sign in works. Connect sends it only to the sign in server. Harnesses never see it.`}><input id="cer-own-secret" value={own.clientSecret} onChange={(event) => onOwn({ ...own, clientSecret: event.target.value })} type="password" autoComplete="off" /></Box>
  </>;
  if (own.setup === undefined) return <>
    <p className="ask">This sign in uses an app you registered. Change its details here to use another one.</p>
    {fields}
  </>;
  const { guide, host, callback, createAddress } = own.setup;
  return <>
    <p className="ask">{guide === "slack" ? "Slack sets up the app for you. It already has the right access and this callback." : guide === "google" ? "Google needs an OAuth client from your own Google Cloud project." : `${host} needs an app you register there.`}</p>
    <ul className="lines">{STEPS[guide].map((step) => <li key={step}>{step}</li>)}</ul>
    {createAddress && OPEN[guide] ? <div className="field"><div className="note-acts"><button className="pill" type="button" onClick={() => open?.(createAddress)}>{OPEN[guide]}</button></div></div> : null}
    <Box id="cer-callback" label="Callback" note={guide === "google" ? "A Desktop app client takes this callback with no extra step." : guide === "slack" ? "The app from the link already has it." : undefined}><span className="copy-line"><input id="cer-callback" readOnly value={callback} onFocus={(event) => event.target.select()} /><button className="pill" type="button" onClick={() => void navigator.clipboard.writeText(callback)}>Copy</button></span></Box>
    {fields}
  </>;
};
