export const mailboxTriggers = [
  { name: "mail_attachment_loss", table: "attachments", statement: `CREATE TRIGGER mail_attachment_loss AFTER UPDATE ON attachments
    WHEN NEW.lifecycle_state <> 'attached' OR NEW.generation <> OLD.generation OR NEW.toolkit_id IS NOT OLD.toolkit_id
      OR NEW.verifier_digest IS NOT OLD.verifier_digest OR NEW.agent_id <> OLD.agent_id
    BEGIN DELETE FROM private_boxes WHERE attachment=OLD.attachment_id; END` },
  { name: "mail_folder_loss", table: "projects", statement: `CREATE TRIGGER mail_folder_loss AFTER UPDATE OF folder ON projects
    WHEN NEW.folder <> OLD.folder BEGIN DELETE FROM private_boxes WHERE project_id=OLD.project_id; END` },
];
