const canonicalHttpsUrl = (name, value) => {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} is not a valid URL`); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || /[?#]/.test(value) || url.href !== value || url.pathname === "/") throw new Error(`${name} must be a canonical direct HTTPS URL with a path and no credentials, query or fragment`);
  return url;
};

/** Checks that the updater manifest URL and endpoint are canonical direct HTTPS URLs on one host at distinct paths. */
export const assertUpdateAddresses = (manifestUrl, endpoint) => {
  const manifest = canonicalHttpsUrl("ENCLAVIS_UPDATER_MANIFEST_URL", manifestUrl);
  const endpointUrl = canonicalHttpsUrl("ENCLAVIS_UPDATER_ENDPOINT", endpoint);
  if (manifest.host !== endpointUrl.host) throw new Error("ENCLAVIS_UPDATER_ENDPOINT must be on the same host as ENCLAVIS_UPDATER_MANIFEST_URL");
  if (manifest.pathname === endpointUrl.pathname) throw new Error("ENCLAVIS_UPDATER_ENDPOINT and ENCLAVIS_UPDATER_MANIFEST_URL must name distinct paths");
};
