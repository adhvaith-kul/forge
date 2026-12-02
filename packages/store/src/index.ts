export { openDatabase, newId, nowIso, tx, type Db } from './db.ts';
export { Store, type AgentSessionRow, type VaultEntry, type VaultReader } from './store.ts';
export {
  ATTACHMENT_ERRORS,
  AttachmentStore,
  FOLDER_ID_SETTING,
  FOLDER_LOCK,
  FOLDER_MARKER,
  STRAY_FILE_AGE_MS,
  sanitizeAttachmentName,
  type AttachmentRecord,
  type FillOptions,
  type FolderOwnership,
} from './attachments.ts';
