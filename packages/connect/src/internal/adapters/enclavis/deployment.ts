export const DEFAULT_ENCLAVIS_DEPLOYMENT = "https://api.enclavis.io";
/** The server builds its sign-in page from its single FRONTEND_ORIGIN; only production's is known without configuration. */
const DEFAULT_ENCLAVIS_SIGN_IN_ORIGIN = "https://beta.enclavis.io";

export const normalizeEnclavisDeployment = (raw: string): string => {
  const url = new URL(raw);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) throw new Error("Enclavis deployment must use HTTPS");
  if (url.username || url.password || url.search || url.hash) throw new Error("Enclavis deployment must not contain credentials, a query, or a fragment");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
};

/** The one origin whose sign-in page Connect opens for `deployment`. */
export const enclavisSignInOrigin = (deployment: string, configured: string | undefined): string => {
  if (configured === undefined || configured.trim().length === 0) {
    if (deployment === DEFAULT_ENCLAVIS_DEPLOYMENT) return DEFAULT_ENCLAVIS_SIGN_IN_ORIGIN;
    throw new Error("Set ENCLAVIS_CONNECT_SIGN_IN_ORIGIN to the sign-in page origin of this Enclavis deployment");
  }
  const url = new URL(normalizeEnclavisDeployment(configured.trim()));
  if (url.pathname !== "/") throw new Error("Enclavis sign-in origin must not contain a path");
  return url.origin;
};
