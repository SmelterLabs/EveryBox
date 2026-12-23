import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  Account,
  AutopilotRule,
  CalendarEvent,
  Message,
  ThreadSummary,
  VoiceProfile
} from '../src/shared/types'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: class {},
  Notification: { isSupported: () => false }
}))

vi.mock('../src/main/ai/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/ai/provider')>()
  return { ...actual, completeAI: vi.fn(), completeFastAI: vi.fn() }
})
vi.mock('../src/main/ai/images', () => ({ extractEmailImages: async () => [] }))

import { GlassmailDB } from '../src/main/db/database'
import { completeAI } from '../src/main/ai/provider'
import { acceptHabitSuggestion, recordUserHabitAction } from '../src/main/ai/habits'
import { evaluateRuleActionsForThread } from '../src/main/ai/rules'
import {
  clearProcessedRuleCache,
  getWaitingOnYouItems,
  previewAutopilotRule,
  runAutopilotPass,
  undoAutopilotLog,
  updateAutopilotRule
} from '../src/main/ai/autopilot'
import {
  buildReplyPrompt,
  draftVoiceMatchedReply,
  previewVoiceSample,
  sampleBodyWithSignOff,
  selectVoiceProfileForReply
} from '../src/main/ai/writer'
import { parseAutopilotRule } from '../src/main/security/guards'

const mockedComplete = vi.mocked(completeAI)
const noSecrets = {
  get: () => undefined,
  set: () => {},
  delete: () => {}
} as unknown as Parameters<typeof runAutopilotPass>[1]

const HOUR = 3600_000

let tmpDir: string
let db: GlassmailDB

function addAccount(id: string, email: string, name = 'Test User'): Account {
  const acc: Account = {
    id,
    provider: 'imap',
    name,
    email,
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle'
  }
  db.upsertAccount(acc)
  return acc
}

function addMessage(
  over: Partial<Message> & { accountId: string; threadId: string; from: { name: string; email: string } }
): Message {
  const msg: Message = {
    id: over.id || `msg-${Math.random().toString(36).slice(2, 10)}`,
    accountId: over.accountId,
    threadId: over.threadId,
    remoteId: over.remoteId || `rem-${Math.random().toString(36).slice(2, 10)}`,
    messageIdHeader: over.messageIdHeader,
    from: over.from,
    to: over.to || [{ name: 'Test User', email: 'me@company.example' }],
    cc: over.cc || [],
    bcc: over.bcc || [],
    subject: over.subject || 'Subject',
    snippet: over.snippet || 'Snippet text',
    bodyText: over.bodyText || over.snippet || 'Body text',
    bodyHtml: over.bodyHtml || '',
    date: over.date ?? Date.now() - 2 * HOUR,
    isRead: over.isRead ?? false,
    isStarred: over.isStarred ?? false,
    isDraft: over.isDraft ?? false,
    isSent: over.isSent ?? false,
    folderRole: over.folderRole ?? 'inbox',
    folderName: over.folderName ?? 'Inbox',
    labels: over.labels || [],
    category: over.category ?? 'people',
    hasAttachments: false,
    attachments: [],
    signInCode: over.signInCode,
    senderVerified: over.senderVerified,
    trackersBlocked: 0
  }
  db.upsertMessageAndThread(msg, msg.threadId)
  return msg
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everybox-autopilot-test-'))
  db = new GlassmailDB(tmpDir)
  clearProcessedRuleCache()
  mockedComplete.mockReset()
})

afterEach(() => {
  ;(db as unknown as { db: { close(): void } }).db.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('bundle_archive habit rules and V2-07 safety', () => {
  it('accepted bundle_archive habit rule uses deterministic bundle condition and archives new senders', async () => {
    const acc = addAccount('acc-1', 'me@company.example')

    // Trigger a bundle_archive suggestion via 5 consecutive archived cold_outreach emails
    let suggestionId = ''
    for (let i = 0; i < 5; i++) {
      const res = recordUserHabitAction(db, {
        senderEmail: `sdr${i}@coldvendor${i}.example`,
        action: 'archive',
        bundle: 'cold_outreach',
        hadOpened: false
      })
      if (res.newSuggestion) suggestionId = res.newSuggestion.id
    }
    expect(suggestionId).toBeTruthy()

    const accepted = await acceptHabitSuggestion(db, noSecrets, suggestionId)
    expect(accepted.ok).toBe(true)
    expect(accepted.rule?.conditions).toEqual({ bundle: 'cold_outreach' })
    expect(accepted.rule?.actions).toEqual([{ type: 'archive' }])

    // New unknown sender classified as cold_outreach
    const coldThreadId = 't-cold-new'
    const coldMsg = addMessage({
      accountId: acc.id,
      threadId: coldThreadId,
      from: { name: 'New SDR', email: 'brandnew@outreach.example' },
      subject: 'Quick 15 min intro?'
    })
    db.upsertThreadAiMeta({
      threadId: coldThreadId,
      classifiedMsgAt: coldMsg.date,
      bundle: 'cold_outreach',
      urgency: 0,
      needsReply: false,
      replyConfidence: 0.95,
      autoDraftWorthy: false,
      aiReason: 'Cold sales outreach',
      hasImplicitEvent: false,
      phishingRisk: 0,
      modelLabel: 'test-model',
      updatedAt: Date.now()
    })

    // Control thread classified as action
    const actionThreadId = 't-action'
    const actionMsg = addMessage({
      accountId: acc.id,
      threadId: actionThreadId,
      from: { name: 'Client', email: 'client@partner.example' },
      subject: 'Contract signature needed'
    })
    db.upsertThreadAiMeta({
      threadId: actionThreadId,
      classifiedMsgAt: actionMsg.date,
      bundle: 'action',
      urgency: 2,
      needsReply: true,
      replyConfidence: 0.95,
      autoDraftWorthy: true,
      aiReason: 'Needs signature',
      hasImplicitEvent: false,
      phishingRisk: 0,
      modelLabel: 'test-model',
      updatedAt: Date.now()
    })

    await runAutopilotPass(db, noSecrets, () => {})

    // Cold outreach from brand-new unknown sender was archived with 0 extra AI calls
    expect(db.getThreadDetail(coldThreadId)?.folderRole).toBe('archive')
    expect(db.getThreadDetail(actionThreadId)?.folderRole).toBe('inbox')
    expect(mockedComplete).not.toHaveBeenCalled()
  })

  it('parseAutopilotRule accepts valid bundle condition and ignores invalid bundle values', () => {
    const valid = parseAutopilotRule({
      name: 'Archive promos',
      conditions: { bundle: 'promo' },
      actions: [{ type: 'archive' }]
    })
    expect(valid.conditions.bundle).toBe('promo')

    expect(() =>
      parseAutopilotRule({
        name: 'Bad bundle',
        conditions: { bundle: 'not_a_real_bundle' },
        actions: [{ type: 'archive' }]
      })
    ).toThrow()
  })

  it('V2-07: any rule with aiPrompt blocks destructive actions on unknown senders even when paired with category or subjectContains', async () => {
    mockedComplete.mockResolvedValue({ text: 'YES', providerLabel: 'test' })

    const ruleWithCategory: AutopilotRule = {
      id: 'r-v2-07-cat',
      name: 'AI + category',
      prompt: 'Archive promotional updates',
      enabled: true,
      conditions: { category: 'updates', aiPrompt: 'Is this a marketing pitch?' },
      actions: [
        { type: 'archive' },
        { type: 'trash' },
        { type: 'moveToFolder', folderName: 'Promo' },
        { type: 'markRead' },
        { type: 'star' }
      ],
      runCount: 0,
      createdAt: Date.now()
    }

    const ruleWithSubject: AutopilotRule = {
      id: 'r-v2-07-subj',
      name: 'AI + subject',
      prompt: 'Move invoice emails',
      enabled: true,
      conditions: { subjectContains: 'invoice', aiPrompt: 'Is this spam?' },
      actions: [{ type: 'moveToFolder', folderName: 'Receipts' }, { type: 'notify' }],
      runCount: 0,
      createdAt: Date.now()
    }

    const thread: ThreadSummary = {
      id: 't-unknown',
      accountId: 'acc-1',
      accountColor: '#000',
      accountEmail: 'me@company.example',
      subject: 'Your invoice #1042',
      snippet: 'Please see attached',
      participants: [],
      lastMessageAt: 1000,
      messageCount: 1,
      isRead: false,
      isStarred: false,
      hasAttachments: false,
      category: 'updates',
      folderRole: 'inbox',
      labels: [],
      trackersBlocked: 0,
      latestFrom: { name: 'Stranger', email: 'stranger@unknown.example' }
    }

    const unknownCat = await evaluateRuleActionsForThread(thread, ruleWithCategory, db, noSecrets, new Set())
    expect(unknownCat.actions).toEqual([{ type: 'star' }])

    const unknownSubj = await evaluateRuleActionsForThread(thread, ruleWithSubject, db, noSecrets, new Set())
    expect(unknownSubj.actions).toEqual([{ type: 'notify' }])

    const knownCat = await evaluateRuleActionsForThread(
      thread,
      ruleWithCategory,
      db,
      noSecrets,
      new Set(['stranger@unknown.example'])
    )
    expect(knownCat.actions).toHaveLength(5)
  })
})

describe('Autopilot dry-run preview and rule editing', () => {
  it('previewAutopilotRule returns matched inbox threads without mutating state or logging', async () => {
    const acc = addAccount('acc-prev', 'me@company.example')
    const t1 = 'prev|match'
    const t2 = 'prev|nomatch'
    addMessage({
      accountId: acc.id,
      threadId: t1,
      from: { name: 'Billing', email: 'billing@saas.example' },
      subject: 'Monthly Receipt #99'
    })
    addMessage({
      accountId: acc.id,
      threadId: t2,
      from: { name: 'Friend', email: 'friend@other.example' },
      subject: 'Lunch tomorrow?'
    })

    const preview = await previewAutopilotRule(
      {
        name: 'File receipts',
        conditions: { subjectContains: 'Receipt' },
        actions: [{ type: 'moveToFolder', folderName: 'Receipts' }, { type: 'markRead' }]
      },
      db,
      noSecrets
    )

    expect(preview.scannedCount).toBe(2)
    expect(preview.matchedCount).toBe(1)
    expect(preview.matches).toHaveLength(1)
    expect(preview.matches[0].threadId).toBe(t1)
    expect(preview.matches[0].actions).toEqual([
      { type: 'moveToFolder', folderName: 'Receipts' },
      { type: 'markRead' }
    ])

    // Strictly read-only: thread stays in inbox, unread, and no autopilot log was created
    expect(db.getThreadDetail(t1)?.folderRole).toBe('inbox')
    expect(db.getThreadDetail(t1)?.isRead).toBe(false)
    expect(db.listAutopilotLogs()).toHaveLength(0)
  })

  it('updateAutopilotRule edits conditions/actions while preserving metadata and rejects empty conditions', () => {
    const createdAt = Date.now() - 5000
    const orig: AutopilotRule = {
      id: 'rule-edit-1',
      name: 'Old Name',
      prompt: 'Archive newsletters',
      enabled: true,
      conditions: { fromContains: 'news@example.com' },
      actions: [{ type: 'archive' }],
      runCount: 7,
      lastRunAt: createdAt + 1000,
      createdAt,
      source: 'manual'
    }
    db.upsertAutopilotRule(orig)

    const updated = updateAutopilotRule(
      orig.id,
      {
        name: 'New Name',
        conditions: { bundle: 'newsletter' },
        actions: [{ type: 'moveToFolder', folderName: 'Reading' }, { type: 'markRead' }]
      },
      db
    )
    expect(updated.ok).toBe(true)
    expect(updated.rule?.name).toBe('New Name')
    expect(updated.rule?.conditions).toEqual({ bundle: 'newsletter' })
    expect(updated.rule?.actions).toEqual([
      { type: 'moveToFolder', folderName: 'Reading' },
      { type: 'markRead' }
    ])
    expect(updated.rule?.runCount).toBe(7)
    expect(updated.rule?.createdAt).toBe(createdAt)

    const invalid = updateAutopilotRule(orig.id, { conditions: {} }, db)
    expect(invalid.ok).toBe(false)
  })
})

describe('2FA remote sync, compound Undo, and FYI regex', () => {
  it('2FA Auto-Clean syncs archive mutation to remote', async () => {
    const acc = addAccount('acc-2fa', 'me@company.example')
    const threadId = 't-2fa-remote'
    addMessage({
      accountId: acc.id,
      threadId,
      from: { name: 'Bank', email: 'codes@bank.example' },
      subject: 'Your verification code is 482910',
      signInCode: '482910',
      date: Date.now() - 4 * HOUR
    })

    const s = db.getSettings()
    db.saveSettings({ ...s, autopilot: { ...s.autopilot, autoClean2FAHours: 1 } })

    const remote = vi.fn(async () => {})
    await runAutopilotPass(db, noSecrets, () => {}, { syncThreadMutationToRemote: remote })

    expect(db.getThreadDetail(threadId)?.folderRole).toBe('archive')
    expect(remote).toHaveBeenCalledTimes(1)
    expect(remote.mock.calls[0][0]).toEqual([threadId])
    expect(remote.mock.calls[0][1]).toBe('archive')
    expect(remote.mock.calls[0][2]).toBe('archive')
  })

  it('records undoActions[] for compound rules and reverses every action on undoAutopilotLog', async () => {
    const acc = addAccount('acc-compound', 'me@company.example')
    const threadId = 't-receipt-compound'
    addMessage({
      accountId: acc.id,
      threadId,
      from: { name: 'Billing', email: 'receipts@vendor.example' },
      subject: 'Receipt for order #55',
      isRead: false,
      isStarred: false
    })

    db.upsertAutopilotRule({
      id: 'rule-compound',
      name: 'File & read receipts',
      prompt: 'Move to Receipts, mark read, and star',
      enabled: true,
      conditions: { fromContains: 'receipts@vendor.example' },
      actions: [
        { type: 'moveToFolder', folderName: 'Receipts' },
        { type: 'markRead' },
        { type: 'star' }
      ],
      runCount: 0,
      createdAt: Date.now()
    })

    const remote = vi.fn(async () => {})
    await runAutopilotPass(db, noSecrets, () => {}, { syncThreadMutationToRemote: remote })

    const afterRun = db.getThreadDetail(threadId)
    expect(afterRun?.folderRole).toBe('custom')
    expect(afterRun?.folderName).toBe('Receipts')
    expect(afterRun?.isRead).toBe(true)
    expect(afterRun?.isStarred).toBe(true)

    const logs = db.listAutopilotLogs()
    expect(logs).toHaveLength(1)
    expect(logs[0].undoActions).toEqual(['restoreInbox', 'markUnread', 'unstar'])

    remote.mockClear()
    const undoRes = await undoAutopilotLog(logs[0].id, db, { syncThreadMutationToRemote: remote }, { pauseRule: true })
    expect(undoRes.ok).toBe(true)

    const afterUndo = db.getThreadDetail(threadId)
    expect(afterUndo?.folderRole).toBe('inbox')
    expect(afterUndo?.isRead).toBe(false)
    expect(afterUndo?.isStarred).toBe(false)

    // All three remote reverse mutations were synced
    const remoteActions = remote.mock.calls.map((c) => c[1])
    expect(remoteActions).toEqual(['move', 'unread', 'unstar'])

    // Rule was paused as requested
    expect(db.listAutopilotRules().find((r) => r.id === 'rule-compound')?.enabled).toBe(false)
  })

  it('does not promote plain FYI emails to Waiting on you', async () => {
    const acc = addAccount('acc-fyi', 'me@company.example')
    addMessage({
      accountId: acc.id,
      threadId: 't-fyi-only',
      from: { name: 'Alex', email: 'alex@external.example' },
      subject: 'FYI: Updated parking rules',
      snippet: 'Just sharing this FYI for next week.'
    })
    addMessage({
      accountId: acc.id,
      threadId: 't-real-question',
      from: { name: 'Jordan', email: 'jordan@external.example' },
      subject: 'Quick check',
      snippet: 'Can you confirm the timeline?'
    })

    const items = await getWaitingOnYouItems(db, noSecrets, [acc.id], false)
    const ids = items.map((i) => i.thread.id)
    expect(ids).not.toContain('t-fyi-only')
    expect(ids).toContain('t-real-question')
  })
})

describe('Voice profiles and cross-account scheduling safety', () => {
  const makeVoice = (over: Partial<VoiceProfile> & { id: string; kind: VoiceProfile['kind'] }): VoiceProfile => ({
    name: over.kind,
    description: `${over.kind} voice`,
    accountIds: ['acc-work'],
    styleSummary: `Write in ${over.kind} style.`,
    sampleCount: 10,
    updatedAt: Date.now(),
    ...over
  })

  it('auto-selects colleague vs. customer voice by comparing recipient domain vs. account domain', () => {
    const colleague = makeVoice({ id: 'v-col', kind: 'colleague', name: 'Teammates' })
    const customer = makeVoice({ id: 'v-cus', kind: 'customer', name: 'Clients' })
    const voices = [colleague, customer]

    expect(
      selectVoiceProfileForReply({
        voices,
        accountId: 'acc-work',
        accountEmail: 'alex@acme.example',
        recipientEmail: 'sam@acme.example'
      })?.id
    ).toBe('v-col')

    expect(
      selectVoiceProfileForReply({
        voices,
        accountId: 'acc-work',
        accountEmail: 'alex@acme.example',
        recipientEmail: 'buyer@clientcorp.example'
      })?.id
    ).toBe('v-cus')

    // Explicit voiceProfileId always wins
    expect(
      selectVoiceProfileForReply({
        voices,
        accountId: 'acc-work',
        accountEmail: 'alex@acme.example',
        recipientEmail: 'sam@acme.example',
        explicitVoiceProfileId: 'v-cus'
      })?.id
    ).toBe('v-cus')
  })

  it('sampleBodyWithSignOff preserves the last 120 chars alongside the opening so sign-offs are kept', () => {
    const opening = 'Hi Jordan,\n\n' + 'Here is the detailed project update. '.repeat(20)
    const signOff = '\n\nThanks so much for your help on this,\nWarmly,\nAlex Rivera'
    const sampled = sampleBodyWithSignOff(opening + signOff, 500, 120)
    expect(sampled.length).toBeLessThanOrEqual(500)
    expect(sampled).toContain('Hi Jordan,')
    expect(sampled).toContain('Warmly,\nAlex Rivera')
  })

  it('previewVoiceSample generates a sample using the provided VoiceProfile', async () => {
    mockedComplete.mockResolvedValue({
      text: 'Hey Sam — Tuesday at 2pm works great. Need an agenda?\n\nBest,\nAlex',
      providerLabel: 'Local AI'
    })
    const voice = makeVoice({
      id: 'v-preview',
      kind: 'colleague',
      name: 'Direct Teammate',
      greetingStyle: 'Hey [Name] —',
      signOffStyle: 'Best, Alex'
    })
    const res = await previewVoiceSample({ voice, db, secrets: noSecrets })
    expect(res.error).toBeUndefined()
    expect(res.sample).toContain('Tuesday at 2pm')
    expect(mockedComplete).toHaveBeenCalledTimes(1)
    expect(mockedComplete.mock.calls[0][0].prompt).toContain('Direct Teammate')
  })

  it('injects anonymized Busy (other account) blocks without leaking other account titles, and hides all calendars from strangers', async () => {
    const workAcc = addAccount('acc-work', 'alex@acme.example', 'Alex Work')
    const personalAcc = addAccount('acc-personal', 'alex@personal.example', 'Alex Personal')

    // Establish known correspondent
    addMessage({
      accountId: workAcc.id,
      threadId: 't-known-history',
      from: { name: 'Alex Work', email: 'alex@acme.example' },
      to: [{ name: 'Client', email: 'client@partner.example' }],
      isSent: true,
      folderRole: 'sent',
      folderName: 'Sent'
    })

    const threadId = 't-sched'
    addMessage({
      accountId: workAcc.id,
      threadId,
      from: { name: 'Client', email: 'client@partner.example' },
      subject: 'Can we meet tomorrow?',
      senderVerified: true,
      bodyText: 'Are you free tomorrow afternoon?'
    })

    const tomorrow = Date.now() + 24 * HOUR
    const workEvent: CalendarEvent = {
      id: 'ev-work',
      accountId: workAcc.id,
      accountColor: '#3b82f6',
      accountEmail: workAcc.email,
      calendarId: 'cal-w',
      calendarName: 'Work',
      remoteId: 'rem-w',
      title: 'Q4 Roadmap Review',
      startAt: tomorrow,
      endAt: tomorrow + HOUR,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    }
    const personalEvent: CalendarEvent = {
      id: 'ev-personal',
      accountId: personalAcc.id,
      accountColor: '#10b981',
      accountEmail: personalAcc.email,
      calendarId: 'cal-p',
      calendarName: 'Personal',
      remoteId: 'rem-p',
      title: 'Confidential Medical Appointment',
      startAt: tomorrow + 2 * HOUR,
      endAt: tomorrow + 3 * HOUR,
      allDay: false,
      attendees: [],
      status: 'confirmed',
      source: 'local',
      readOnly: false
    }
    db.upsertCalendarEvent(workEvent)
    db.upsertCalendarEvent(personalEvent)

    mockedComplete.mockResolvedValue({ text: 'How about 4pm?', providerLabel: 'Test' })

    await draftVoiceMatchedReply({
      accountId: workAcc.id,
      threadId,
      instruction: 'Propose a time tomorrow afternoon',
      db,
      secrets: noSecrets
    })

    const sentPrompt = mockedComplete.mock.calls[0][0].prompt
    expect(sentPrompt).toContain('Q4 Roadmap Review')
    expect(sentPrompt).toContain('Busy (other account)')
    expect(sentPrompt).not.toContain('Confidential Medical Appointment')

    // Unknown stranger must not see any calendar or other-account busy blocks
    const strangerPrompt = buildReplyPrompt({
      instruction: 'Reply politely',
      messages: [
        {
          from: { name: 'Stranger', email: 'stranger@unknown.example' },
          isSent: false,
          bodyText: 'When are you free?'
        } as Message
      ],
      sentSamples: [],
      calendarEvents: [workEvent],
      otherAccountBusyBlocks: [{ startAt: personalEvent.startAt, endAt: personalEvent.endAt, status: 'confirmed' }],
      knownCorrespondents: new Set()
    })
    expect(strangerPrompt.prompt).not.toContain('Q4 Roadmap Review')
    expect(strangerPrompt.prompt).not.toContain('Busy (other account)')
  })
})
