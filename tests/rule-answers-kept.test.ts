import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'

let dir: string
let db: GlassmailDB
const close = (): void => (db as unknown as { db: { close(): void } }).db.close()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-rule-answers-'))
  db = new GlassmailDB(dir)
})

afterEach(() => {
  close()
  rmSync(dir, { recursive: true, force: true })
})

describe('AI rule answers', () => {
  it('are still there after the app restarts, match or not', () => {
    db.saveRuleAiAnswer('r1', 't1', 'Is it urgent?', 5, false)
    db.saveRuleAiAnswer('r1', 't2', 'Is it urgent?', 5, true)
    close()
    db = new GlassmailDB(dir)
    expect(db.getRuleAiAnswer('r1', 't1', 'Is it urgent?', 5)).toBe(false)
    expect(db.getRuleAiAnswer('r1', 't2', 'Is it urgent?', 5)).toBe(true)
  })

  it('do not answer for a newer message, a reworded rule or another thread', () => {
    db.saveRuleAiAnswer('r1', 't1', 'Is it urgent?', 5, true)
    expect(db.getRuleAiAnswer('r1', 't1', 'Is it urgent?', 6)).toBeUndefined()
    expect(db.getRuleAiAnswer('r1', 't1', 'Is it a bill?', 5)).toBeUndefined()
    expect(db.getRuleAiAnswer('r1', 't9', 'Is it urgent?', 5)).toBeUndefined()
  })

  it('go when the rule is deleted', () => {
    db.saveRuleAiAnswer('r1', 't1', 'Is it urgent?', 5, true)
    db.deleteAutopilotRule('r1')
    expect(db.getRuleAiAnswer('r1', 't1', 'Is it urgent?', 5)).toBeUndefined()
  })
})
