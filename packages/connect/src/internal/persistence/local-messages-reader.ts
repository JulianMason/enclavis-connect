import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Read-only local transport ingress. ChannelDelivery owns normalization and cursor state. */
export const readLocalMessagesAfter = (cursor: string | undefined): readonly unknown[] => {
  const after = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("imessage_cursor_invalid");
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(join(homedir(), "Library", "Messages", "chat.db"), { readOnly: true });
    return database.prepare("SELECT message.ROWID AS id, message.text AS text, message.date AS date, handle.id AS sender FROM message LEFT JOIN handle ON handle.ROWID = message.handle_id WHERE message.ROWID > ? AND message.is_from_me = 0 AND message.text IS NOT NULL ORDER BY message.ROWID LIMIT 100").all(after);
  } catch { throw new Error("messages_database_permission_required"); }
  finally { database?.close(); }
};
