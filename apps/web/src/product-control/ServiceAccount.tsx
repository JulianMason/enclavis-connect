import { Box } from "./ClientCredentials";
import { KEYCHAIN } from "../data/platform";

/** A Google Cloud service account key as the person pastes it, and the region its models run in. Kept only until the change is saved. */
export type ServiceAccountDraft = { readonly file: string; readonly location: string };
export const EMPTY_SERVICE_ACCOUNT: ServiceAccountDraft = { file: "", location: "us-central1" };

const keyFileOf = (text: string): { project: string; email: string; key: string; tokenEndpoint: string } | undefined => {
  try {
    const file = JSON.parse(text) as Record<string, unknown>;
    const [project, email, key, tokenEndpoint] = [file.project_id, file.client_email, file.private_key, file.token_uri ?? "https://oauth2.googleapis.com/token"];
    return file.type === "service_account" && [project, email, key, tokenEndpoint].every((value) => typeof value === "string" && value) ? { project: project as string, email: email as string, key: (key as string).replace(/-----[A-Z ]+-----|\s/g, ""), tokenEndpoint: tokenEndpoint as string } : undefined;
  } catch { return undefined; }
};

/** The Vertex AI connection Connect asks for, once the key file reads and the region is a Google Cloud region. */
export const serviceAccountInput = (draft: ServiceAccountDraft) => {
  const file = keyFileOf(draft.file);
  const location = draft.location.trim();
  return file === undefined || !/^[a-z]+-[a-z]+\d+$/.test(location) ? undefined : {
    kind: "add_model" as const, provider: "Google Vertex AI",
    endpoint: `https://${location}-aiplatform.googleapis.com/v1beta1/projects/${file.project}/locations/${location}/endpoints/openapi`,
    credential: { kind: "client_credentials" as const, tokenEndpoint: file.tokenEndpoint, clientId: file.email, clientSecret: file.key, scopes: ["https://www.googleapis.com/auth/cloud-platform"], clientAuthentication: "jwt_bearer" as const },
  };
};

export const ServiceAccountFields = ({ draft, onDraft }: { draft: ServiceAccountDraft; onDraft: (next: ServiceAccountDraft) => void }) => {
  const unread = draft.file.trim() !== "" && keyFileOf(draft.file) === undefined;
  return <>
    <Box id="cer-account" label="Service account key" note={unread ? "This is not a service account key. Paste the whole JSON file Google Cloud gave you." : `Paste the JSON key file. Saved in ${KEYCHAIN} and used only to get tokens from Google. Harnesses never see it.`}><textarea id="cer-account" value={draft.file} onChange={(event) => onDraft({ ...draft, file: event.target.value })} placeholder='{"type": "service_account", ...}' spellCheck={false} autoComplete="off" /></Box>
    <Box id="cer-region" label="Region" note="Where your models run, for example us-central1."><input id="cer-region" value={draft.location} onChange={(event) => onDraft({ ...draft, location: event.target.value })} autoComplete="off" spellCheck={false} /></Box>
  </>;
};
