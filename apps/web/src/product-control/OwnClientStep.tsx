import type { OAuthClientSetupV1 } from "../../../../packages/connect/src/contracts/types";
import { Box } from "./ClientCredentials";
import { KEYCHAIN } from "../data/platform";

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

/* Each Google API by the name its own console uses, and the id its enable page takes. */
const GOOGLE_APIS: Readonly<Record<string, readonly [string, string]>> = {
  gmail: ["Gmail API", "gmail.googleapis.com"], calendar: ["Google Calendar API", "calendar-json.googleapis.com"], drive: ["Google Drive API", "drive.googleapis.com"],
  sheets: ["Google Sheets API", "sheets.googleapis.com"], docs: ["Google Docs API", "docs.googleapis.com"], slides: ["Google Slides API", "slides.googleapis.com"],
  forms: ["Google Forms API", "forms.googleapis.com"], tasks: ["Google Tasks API", "tasks.googleapis.com"], people: ["People API", "people.googleapis.com"],
};
type Step = readonly [say: string, button?: string, address?: string];
/* One numbered step per page, each with the one button that opens that exact page. */
const stepsFor = (guide: OAuthClientSetupV1["guide"], createAddress: string | undefined, source: string | undefined): readonly Step[] => {
  if (guide === "slack") return [["Create the app. Slack fills in its access and callback.", "Create the Slack app", createAddress], ["Install the app to your workspace when Slack asks."], ["Open Basic Information. Copy the Client ID below."]];
  if (guide === "other") return [["Register an app there. Give it the callback below."], ["Copy its Client ID and Client Secret below."]];
  const api = GOOGLE_APIS[/\/apis\/(\w+)\//.exec(source ?? "")?.[1] ?? ""];
  return [
    ["Create a project in Google Cloud.", "Create project", "https://console.cloud.google.com/projectcreate"],
    api ? [`Turn on the ${api[0]} in that project.`, "Turn on the API", `https://console.cloud.google.com/apis/enableflow;apiid=${api[1]}`] : ["Turn on the API for this service in that project.", "Find the API", "https://console.cloud.google.com/apis/library/browse?filter=category:gsuite"],
    ["Set up the consent screen. Under Audience, add your Google account as a test user.", "Open consent screen", "https://console.developers.google.com/auth/branding"],
    ["Create a client. Choose Desktop app as its type.", "Create client", createAddress],
    ["Copy the Client ID and Client secret below."],
  ];
};

export const OwnClientStep = ({ own, onOwn, open, source }: { own: OwnClient; onOwn: (next: OwnClient) => void; open?: (address: string) => void; /** The address being added, which names the Google API to turn on. */ source?: string }) => {
  const fields = <>
    <Box id="cer-own-client" label="Client ID"><input id="cer-own-client" value={own.clientId} onChange={(event) => onOwn({ ...own, clientId: event.target.value })} autoComplete="off" spellCheck={false} /></Box>
    <Box id="cer-own-secret" label={own.setup === undefined ? "New client secret (optional)" : own.setup.guide === "google" ? "Client secret" : "Client secret (optional)"} note={own.setup === undefined ? "Leave it empty to keep the saved secret." : own.setup.guide === "slack" ? "Leave it empty unless Slack refuses the sign in." : `Saved in ${KEYCHAIN}. Harnesses never see it.`}><input id="cer-own-secret" value={own.clientSecret} onChange={(event) => onOwn({ ...own, clientSecret: event.target.value })} type="password" autoComplete="off" /></Box>
  </>;
  if (own.setup === undefined) return <>
    <p className="ask">This sign in uses an app you registered. Change its details here to use another one.</p>
    {fields}
  </>;
  const { guide, host, callback, createAddress } = own.setup;
  return <>
    <p className="ask">{guide === "slack" ? "Slack sets up the app for you. It already has the right access and this callback." : guide === "google" ? "Google needs an OAuth client from your own Google Cloud project." : `${host} needs an app you register there.`}</p>
    <div className="act-col">
      <ol className="lines steps act-col">{stepsFor(guide, createAddress, source).map(([say, button, address]) => <li key={say}><span>{say}</span>{button && address && open ? <span className="act-row"><button className="pill" type="button" onClick={() => open(address)}>{button}</button></span> : null}</li>)}</ol>
      <div className="field act-col"><label htmlFor="cer-callback">Callback</label><span className="copy-line"><input id="cer-callback" readOnly value={callback} onFocus={(event) => event.target.select()} /><span className="act-row"><button className="pill" type="button" onClick={() => void navigator.clipboard.writeText(callback)}>Copy</button></span></span></div>
    </div>
    {fields}
  </>;
};
