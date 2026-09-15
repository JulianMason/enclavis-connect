export const DEFAULT_ENCLAVIS_DEPLOYMENT = "https://api.enclavis.io";

export const normalizeEnclavisDeployment = (raw: string): string => {
  const url = new URL(raw);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) throw new Error("Enclavis deployment must use HTTPS");
  if (url.username || url.password || url.search || url.hash) throw new Error("Enclavis deployment must not contain credentials, a query, or a fragment");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
};
