import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ trashed: [] as unknown[], inserted: 0 }))
vi.mock('../src/main/mail/gmail-oauth', () => ({ getAuthorizedGoogleClient: () => ({}) }))
vi.mock('../src/main/mail/gmail-sync', async (original) => ({
  ...(await original<typeof import('../src/main/mail/gmail-sync')>()),
  fetchGmailRawMessage: async (_auth: unknown, id: string) => ({ raw: Buffer.from(`Subject: ${id}\r\n\r\nx`), isRead: true, isStarred: false }),
  insertGmailRawMessage: async () => ({ ok: true, threadId: `new-${(calls.inserted += 1)}` }),
  trashGmailMessages: async (_auth: unknown, ids: string[]) => void calls.trashed.push(['messages', ...ids]),
  trashGmailThread: async (_auth: unknown, id: string) => void calls.trashed.push(['conversation', id]),
  syncGmailAccount: async () => ({ synced: 0 })
}))

const { GlassmailDB } = await import('../src/main/db/database')
const { SyncManager } = await import('../src/main/mail/sync-manager')

it('trashes only the Gmail messages that were copied to the other account', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-xgmail-'))
  const db = new GlassmailDB(dir)
  try {
    db.saveSettings({ ...db.getSettings(), googleOAuthClientId: 'client' })
    for (const id of ['src', 'dst']) {
      db.upsertAccount({ id, provider: 'gmail', name: id, email: `${id}@example.com`, color: '#6366F1', signatureHtml: '', isEnabled: true } as never)
    }
    // Gmail holds an older message of this conversation that was never synced
    for (const id of ['m9', 'm10']) {
      db.upsertMessageAndThread(
        {
          id: `src|${id}`, threadId: 'src|t', accountId: 'src', remoteId: id, messageIdHeader: `<${id}@example.org>`, subject: 'Plan', from: { name: '', email: 'pat@example.org' },
          to: [], cc: [], bcc: [], date: Date.now(), snippet: '', bodyText: id, bodyHtml: '', isRead: true, isStarred: false, isSent: false, isDraft: false,
          folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', hasAttachments: false, attachments: [], trackersBlocked: 0
        },
        't'
      )
    }
    const secrets = { get: () => 'secret', has: () => true } as never
    expect(await new SyncManager(db, secrets, () => undefined).moveThreadsToAccount(['src|t'], 'dst', 'inbox')).toMatchObject({ ok: true, movedMessages: 2 })
    expect(calls.inserted).toBe(2)
    expect(calls.trashed).toEqual([['messages', 'm9', 'm10']])
  } finally {
    ;(db as unknown as { db: { close(): void } }).db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
