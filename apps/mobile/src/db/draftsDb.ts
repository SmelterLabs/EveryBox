// SQLite persistence helpers for local mobile drafts. Kept free of native/Expo imports
// so schema migration and CRUD behavior can be verified directly in Vitest with SQLite.
import type { LocalDraft, LocalDraftMode } from '../compose/composerUtils'

export interface DraftsSqlDb {
  execSync(source: string): void
  runSync(source: string, params: Array<string | number | null>): unknown
  getAllSync<T>(source: string, params: Array<string | number | null>): T[]
  getFirstSync<T>(source: string, params: Array<string | number | null>): T | null
}

export const DRAFTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    thread_id TEXT,
    mode TEXT NOT NULL DEFAULT 'New Message',
    to_json TEXT NOT NULL DEFAULT '[]',
    cc_json TEXT NOT NULL DEFAULT '[]',
    bcc_json TEXT NOT NULL DEFAULT '[]',
    subject TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    quoted_text TEXT NOT NULL DEFAULT '',
    quoted_preview TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_drafts_updated ON drafts(updated_at DESC);
`

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  } catch {
    return []
  }
}

function parseMode(raw: unknown): LocalDraftMode {
  const value = String(raw || 'New Message')
  if (value === 'Reply' || value === 'Reply All' || value === 'Forward') return value
  return 'New Message'
}

function rowToDraft(r: Record<string, unknown>): LocalDraft {
  return {
    id: String(r.id),
    accountId: String(r.account_id),
    threadId: r.thread_id ? String(r.thread_id) : null,
    mode: parseMode(r.mode),
    to: parseStringArray(r.to_json),
    cc: parseStringArray(r.cc_json),
    bcc: parseStringArray(r.bcc_json),
    subject: String(r.subject || ''),
    body: String(r.body || ''),
    quotedText: String(r.quoted_text || ''),
    quotedPreview: String(r.quoted_preview || ''),
    inReplyTo: String(r.in_reply_to || ''),
    updatedAt: Number(r.updated_at || Date.now())
  }
}

export function listDraftsFromDb(db: DraftsSqlDb): LocalDraft[] {
  const rows = db.getAllSync<Record<string, unknown>>(
    'SELECT * FROM drafts ORDER BY updated_at DESC;',
    []
  )
  return rows.map(rowToDraft)
}

export function getDraftByIdFromDb(db: DraftsSqlDb, id: string): LocalDraft | null {
  const row = db.getFirstSync<Record<string, unknown>>('SELECT * FROM drafts WHERE id = ?;', [id])
  return row ? rowToDraft(row) : null
}

export function upsertDraftInDb(db: DraftsSqlDb, draft: LocalDraft): void {
  db.runSync(
    `INSERT INTO drafts (
      id, account_id, thread_id, mode, to_json, cc_json, bcc_json,
      subject, body, quoted_text, quoted_preview, in_reply_to, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      account_id = excluded.account_id,
      thread_id = excluded.thread_id,
      mode = excluded.mode,
      to_json = excluded.to_json,
      cc_json = excluded.cc_json,
      bcc_json = excluded.bcc_json,
      subject = excluded.subject,
      body = excluded.body,
      quoted_text = excluded.quoted_text,
      quoted_preview = excluded.quoted_preview,
      in_reply_to = excluded.in_reply_to,
      updated_at = excluded.updated_at;`,
    [
      draft.id,
      draft.accountId,
      draft.threadId ?? null,
      draft.mode,
      JSON.stringify(draft.to),
      JSON.stringify(draft.cc),
      JSON.stringify(draft.bcc),
      draft.subject,
      draft.body,
      draft.quotedText,
      draft.quotedPreview,
      draft.inReplyTo,
      draft.updatedAt
    ]
  )
}

export function deleteDraftByIdInDb(db: DraftsSqlDb, id: string): void {
  db.runSync('DELETE FROM drafts WHERE id = ?;', [id])
}
