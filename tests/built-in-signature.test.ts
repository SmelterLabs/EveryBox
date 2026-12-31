import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-signature-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const signatures = (db: GlassmailDB): Record<string, string> =>
  Object.fromEntries(db.listAccounts().map((a) => [a.id, a.signatureHtml]))

it('removes the signature early versions gave every account, once, and keeps the ones people saved', () => {
  const add = (db: GlassmailDB, id: string, signatureHtml: string, isDemo = false): void =>
    db.upsertAccount({ id, provider: 'imap', name: id, email: `${id}@example.com`, color: '#3b82f6', signatureHtml, isEnabled: true, isDemo })

  let db = new GlassmailDB(dir)
  add(db, 'built-in', '<p>Best,<br/>Personal mail</p>')
  add(db, 'saved', '<p>Best,<br>Alex Rivera</p>')
  add(db, 'sample', '<p>Best,<br/>Alex</p>', true)
  db.close()
  const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
  raw.exec("DELETE FROM kv_settings WHERE key = 'migration:built_in_signature_v1'")
  raw.close()

  db = new GlassmailDB(dir)
  expect(signatures(db)).toEqual({ 'built-in': '', saved: '<p>Best,<br>Alex Rivera</p>', sample: '<p>Best,<br/>Alex</p>' })
  add(db, 'later', '<p>Best,<br/>Alex</p>')
  db.close()

  db = new GlassmailDB(dir)
  expect(signatures(db).later).toBe('<p>Best,<br/>Alex</p>')
  db.close()
})
