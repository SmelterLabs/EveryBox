// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, Message, ThreadDetail, ThreadPreDraft } from '../packages/shared/src/types'
import { GlassmailDB } from '../src/main/db/database'
import { AIDraftCard, buildAIDraftSendPayload, draftedFor } from '../src/renderer/src/components/AIDraftCard'
import { buildReplyComposerState, replyRecipients } from '../src/renderer/src/utils/replyHelper'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ME = 'alex@example.com'
const msg = (id: string, from: string, more: Partial<Message> = {}): Message =>
  ({ id, from: { name: 'Dana', email: from }, to: [{ email: ME }], cc: [], bcc: [], subject: 'Plan', date: 0, bodyText: id, bodyHtml: '', ...more }) as unknown as Message
const conversation = (...messages: Message[]): ThreadDetail =>
  ({ id: 't', accountId: 'acc', accountEmail: ME, subject: 'Plan', messages }) as unknown as ThreadDetail
const draft = (messageId?: string): ThreadPreDraft =>
  ({ threadId: 't', accountId: 'acc', subject: 'Re: Plan', body: 'Tuesday at 10 works', providerLabel: 'Local', createdAt: 1, messageId }) as ThreadPreDraft

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})
async function show(thread: ThreadDetail, preDraft: ThreadPreDraft): Promise<{ text: string; send: HTMLButtonElement }> {
  const nothing = vi.fn()
  await act(async () =>
    root.render(
      React.createElement(AIDraftCard, {
        thread, latestMsg: draftedFor(thread, preDraft), settings: null, preDraft, loading: false, body: preDraft.body,
        onBodyChange: nothing, voiceProfiles: [], onSelectVoice: nothing, onSend: nothing, onOpenInComposer: nothing,
        onRegenerate: nothing, onDismiss: nothing, onToggleAlwaysAutoDraft: nothing, onExcludeSender: nothing
      })
    )
  )
  const send = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.startsWith('Send'))!
  return { text: container.textContent || '', send }
}

describe('an AI draft goes to the person it was written for', () => {
  const first = msg('m1', 'dana@example.com')
  const newer = msg('m2', 'someone@else.example')

  it('even when someone else writes into the conversation later', async () => {
    const thread = conversation(first, newer)
    const latestMsg = draftedFor(thread, draft('m1'))
    const { payload } = buildAIDraftSendPayload({ thread, latestMsg, bodyText: 'Tuesday', settings: null })
    expect(payload!.to).toEqual(['dana@example.com'])
    const { text, send } = await show(thread, draft('m1'))
    expect(text).toContain('dana@example.com')
    expect(text).not.toContain('someone@else.example')
    expect(text).toContain('Newer mail has arrived')
    expect(send.disabled).toBe(false)
  })

  it('says nothing about newer mail when there is none', async () => {
    expect((await show(conversation(msg('m0', 'x@example.com'), first), draft('m1'))).text).not.toContain('Newer mail')
  })

  it('and to nobody when that message is gone', async () => {
    const thread = conversation(newer)
    expect(draftedFor(thread, draft('m1'))).toBeUndefined()
    const { payload, composerFallback } = buildAIDraftSendPayload({ thread, bodyText: 'Tuesday', settings: null })
    expect(payload).toBeNull()
    expect(composerFallback).toMatchObject({ to: '', body: 'Tuesday' })
    const { text, send } = await show(thread, draft('m1'))
    expect(text).not.toContain('someone@else.example')
    expect(send.disabled).toBe(true)
  })

  it('also after that message was filed elsewhere, which stores it under another id', () => {
    const answers = { messageIdHeader: '<a@example.com>', fromEmail: 'dana@example.com' }
    const moved = msg('m9', 'Dana@example.com', { messageIdHeader: '<a@example.com>' })
    // Someone else can write the same id into their own mail
    const copycat = msg('m10', 'dana@else.example', { messageIdHeader: '<a@example.com>' })
    expect(draftedFor(conversation(moved, copycat), { ...draft('m1'), answers })).toBe(moved)
    expect(draftedFor(conversation(first, moved), { ...draft('m1'), answers })).toBe(first)
    expect(draftedFor(conversation(copycat, newer), { ...draft('m1'), answers })).toBeUndefined()
    expect(draftedFor(conversation(msg('m9', 'dana@example.com')), { ...draft('m1'), answers: { ...answers, messageIdHeader: '' } })).toBeUndefined()
  })

  it('and the stored draft remembers which message that was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-draft-'))
    const db = new GlassmailDB(dir)
    try {
      db.upsertAccount({ id: 'acc', provider: 'imap', name: 'Alex', email: ME, color: '#000', signatureHtml: '', isEnabled: true, calendarEnabled: false, syncStatus: 'idle' } as Account)
      const stored = msg('m1', 'Dana@example.com', {
        accountId: 'acc', threadId: 't', remoteId: 'r1', messageIdHeader: '<a@example.com>', snippet: '', date: 1, folderRole: 'inbox', folderName: 'Inbox', labels: [], category: 'people', attachments: []
      })
      db.upsertMessageAndThread(stored, 't')
      db.upsertPreDraft(draft('m1'))
      const answers = { messageIdHeader: '<a@example.com>', fromEmail: 'Dana@example.com' }
      expect(db.getPreDraft('t')).toMatchObject({ messageId: 'm1', answers })
      expect(db.listPreDrafts()).toMatchObject([{ answers }])
      // Saved again after the message moved, as when the person edits it: what it answers is not forgotten
      db.upsertPreDraft({ ...db.getPreDraft('t')!, messageId: 'gone', body: 'Wednesday' })
      expect(db.getPreDraft('t')).toMatchObject({ body: 'Wednesday', answers })
    } finally {
      ;(db as unknown as { db: { close(): void } }).db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('and shows the whole address next to a name that looks like one', async () => {
    const thread = conversation(msg('m1', 'dana@else.example', { from: { name: `Dana dana@example.com ${'x'.repeat(200)}`, email: 'dana@else.example' } }))
    await show(thread, draft('m1'))
    const address = Array.from(container.querySelectorAll('bdi, span')).find((el) => el.textContent === '<dana@else.example>')!
    expect(address).toBeDefined()
    expect(address.closest('.truncate')).toBeNull()
  })
})

describe('who an answer goes to', () => {
  const lookalike = { to: [{ email: 'dana@else.example' }] }
  it('is the sender, also when a received message claims to come from the account itself', () => {
    const forged = msg('m1', ME, lookalike)
    expect(replyRecipients(conversation(forged), forged).map((p) => p.email)).toEqual([ME])
    expect(buildReplyComposerState(conversation(forged), 'reply').to).toBe(ME)
    const nameless = msg('m1', '', lookalike)
    expect(buildReplyComposerState(conversation(nameless), 'reply').to).toBe('')
  })
  it.each([{ isSent: true }, { isDraft: true }, { senderVerified: true }])('is the people the person wrote to, for their own message: %o', (own) => {
    const mine = msg('m1', ME, { ...lookalike, ...own })
    expect(buildReplyComposerState(conversation(mine), 'reply').to).toBe('dana@else.example')
  })
})
