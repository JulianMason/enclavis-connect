import type { Catalogue } from "../../catalogue/index.js";
import type { Connections } from "../../connections/index.js";

/** The local half of the authority seam. It wraps the canonical SQLite owners without copying their state. */
export interface LocalAuthorityAdapter { readonly authorityId: "local"; readonly connections: Connections; readonly catalogue: Catalogue }
export const createLocalAuthorityAdapter = (connections: Connections, catalogue: Catalogue): LocalAuthorityAdapter => ({ authorityId: "local", connections, catalogue });

