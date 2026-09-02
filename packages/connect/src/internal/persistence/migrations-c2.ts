/** C2 Package authority migration statements kept separate from the historical chain. */
/** C2 immutable Package authority columns. Added after the f762 C1/C3H chain. */
export const packageTrustColumns = [
  "ALTER TABLE package_revisions ADD COLUMN root_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
  "ALTER TABLE package_installations ADD COLUMN trust_document_json TEXT CHECK (trust_document_json IS NULL OR length(trust_document_json) BETWEEN 2 AND 65536)",
  "ALTER TABLE package_installations ADD COLUMN trust_digest TEXT CHECK (trust_digest IS NULL OR length(trust_digest) = 64)",
  "ALTER TABLE package_installations ADD COLUMN trust_package_revision INTEGER CHECK (trust_package_revision IS NULL OR trust_package_revision BETWEEN 1 AND 9007199254740991)",
  "ALTER TABLE package_installations ADD COLUMN trust_root_artifact_id TEXT REFERENCES artifacts (artifact_id) ON DELETE RESTRICT",
  "ALTER TABLE package_installations ADD COLUMN trust_content_sha256 TEXT CHECK (trust_content_sha256 IS NULL OR length(trust_content_sha256) = 64)",
  "ALTER TABLE package_installations ADD COLUMN trust_created_at TEXT",
] as const;
export const packageTrustTriggers = [
  `CREATE TRIGGER package_installations_trust_binding BEFORE UPDATE OF trust_document_json, trust_digest, trust_package_revision, trust_root_artifact_id, trust_content_sha256, trust_created_at ON package_installations FOR EACH ROW WHEN NEW.trust_digest IS NOT NULL BEGIN SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM package_revisions AS revision JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id WHERE revision.package_id = NEW.package_id AND revision.revision = NEW.revision AND NEW.trust_package_revision = NEW.revision AND NEW.trust_root_artifact_id = revision.root_artifact_id AND NEW.trust_content_sha256 = revision.root_sha256 AND artifact.sha256 = revision.root_sha256 AND artifact.lifecycle_state = 'available') THEN RAISE(ABORT, 'Package installation trust identity is invalid') END; SELECT CASE WHEN OLD.trust_digest IS NOT NULL AND (NEW.trust_document_json <> OLD.trust_document_json OR NEW.trust_digest <> OLD.trust_digest OR NEW.trust_package_revision <> OLD.trust_package_revision OR NEW.trust_root_artifact_id <> OLD.trust_root_artifact_id OR NEW.trust_content_sha256 <> OLD.trust_content_sha256 OR NEW.trust_created_at <> OLD.trust_created_at) THEN RAISE(ABORT, 'Package installation trust is immutable') END; END`,
  `CREATE TRIGGER package_revisions_trust_immutable BEFORE UPDATE OF root_artifact_id, root_sha256 ON package_revisions FOR EACH ROW WHEN EXISTS (SELECT 1 FROM package_installations WHERE package_id = OLD.package_id AND trust_package_revision = OLD.revision) BEGIN SELECT RAISE(ABORT, 'Trusted Package revision content is immutable'); END`,
  `CREATE TRIGGER artifacts_trust_immutable BEFORE UPDATE OF sha256 ON artifacts FOR EACH ROW WHEN EXISTS (SELECT 1 FROM package_installations WHERE trust_root_artifact_id = OLD.artifact_id) BEGIN SELECT RAISE(ABORT, 'Trusted Package artifact content is immutable'); END`,
] as const;
export const predecessorTrustTable = `CREATE TABLE package_installation_predecessor_trust (
  installation_id TEXT NOT NULL REFERENCES package_installations (installation_id) ON DELETE CASCADE,
  update_generation INTEGER NOT NULL CHECK (update_generation BETWEEN 1 AND 9007199254740991),
  package_id TEXT NOT NULL CHECK (length(package_id) BETWEEN 1 AND 128),
  package_revision INTEGER NOT NULL CHECK (package_revision BETWEEN 1 AND 9007199254740991),
  trust_document_json TEXT NOT NULL CHECK (length(trust_document_json) BETWEEN 2 AND 65536),
  trust_digest TEXT NOT NULL CHECK (length(trust_digest) = 64),
  trust_root_artifact_id TEXT NOT NULL REFERENCES artifacts (artifact_id) ON DELETE RESTRICT,
  trust_content_sha256 TEXT NOT NULL CHECK (length(trust_content_sha256) = 64),
  trust_created_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, update_generation)
) STRICT`;
export const predecessorTrustTriggers = [
  `CREATE TRIGGER package_installation_predecessor_trust_binding BEFORE INSERT ON package_installation_predecessor_trust FOR EACH ROW BEGIN SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM package_installations AS installation JOIN package_revisions AS revision ON revision.package_id = installation.package_id AND revision.revision = installation.revision JOIN artifacts AS artifact ON artifact.artifact_id = revision.root_artifact_id WHERE installation.installation_id = NEW.installation_id AND NEW.update_generation > installation.generation AND installation.package_id = NEW.package_id AND installation.revision = NEW.package_revision AND (installation.current_revision IS NULL OR installation.current_revision = installation.revision) AND installation.trust_document_json = NEW.trust_document_json AND installation.trust_digest = NEW.trust_digest AND installation.trust_package_revision = NEW.package_revision AND installation.trust_root_artifact_id = NEW.trust_root_artifact_id AND installation.trust_content_sha256 = NEW.trust_content_sha256 AND installation.trust_created_at = NEW.trust_created_at AND revision.root_artifact_id = NEW.trust_root_artifact_id AND revision.root_sha256 = NEW.trust_content_sha256 AND artifact.sha256 = NEW.trust_content_sha256 AND artifact.lifecycle_state = 'available') THEN RAISE(ABORT, 'Package predecessor trust source is invalid') END; END`,
  `CREATE TRIGGER package_installation_predecessor_trust_immutable BEFORE UPDATE ON package_installation_predecessor_trust FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'Package predecessor trust is immutable'); END`,
] as const;
export const toolConnectionsWithPackageRefs = `CREATE TABLE tool_connections_v34 (
  connection_id TEXT NOT NULL PRIMARY KEY, authority_id TEXT NOT NULL CHECK (authority_id = 'local'),
  protocol TEXT NOT NULL CHECK (protocol IN ('mcp', 'openapi', 'graphql', 'discovery', 'website', 'custom', 'executable')),
  source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 2048), label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 128),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991), lifecycle_state TEXT NOT NULL CHECK (lifecycle_state IN ('staging', 'connected', 'disabled', 'verification_required', 'disconnected')),
  credential_kind TEXT NOT NULL CHECK (credential_kind IN ('api_key', 'none')), credential_locator TEXT CHECK (credential_locator IS NULL OR length(credential_locator) BETWEEN 1 AND 256), account_label TEXT CHECK (account_label IS NULL OR length(account_label) BETWEEN 1 AND 128),
  plan_id TEXT NOT NULL CHECK (length(plan_id) BETWEEN 1 AND 128), plan_digest TEXT NOT NULL CHECK (length(plan_digest) = 64),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  package_id TEXT CHECK (package_id IS NULL OR length(package_id) BETWEEN 1 AND 128), package_revision INTEGER CHECK (package_revision IS NULL OR package_revision BETWEEN 1 AND 9007199254740991), trust_grant_digest TEXT CHECK (trust_grant_digest IS NULL OR length(trust_grant_digest) = 64),
  CHECK ((credential_kind = 'none') = (credential_locator IS NULL)), CHECK (protocol = 'executable' OR (package_id IS NULL AND package_revision IS NULL AND trust_grant_digest IS NULL)), CHECK ((package_id IS NULL) = (package_revision IS NULL AND trust_grant_digest IS NULL))
) STRICT`;
