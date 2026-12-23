import { describe, expect, it } from 'vitest'
import {
  accountInScope,
  assistantActionKind,
  assistantBulkAction,
  assistantHistory,
  blankRuleDraft,
  cleanRuleDraft,
  describeRuleActions,
  describeAssistantAction,
  describeRuleConditions,
  desktopThreadIdOf,
  dueReminders,
  groupLocalSubscriptions,
  httpsUrlOnly,
  isSnoozed,
  parseListUnsubscribe,
  parseReminders,
  parseSnoozeMap,
  parseWorkspaces,
  phoneThreadId,
  reminderPresets,
  remindersByThread,
  ruleDraftError,
  shortWhen,
  snoozePresets,
  triageQueue,
  unsubscribeLink,
  workspaceError,
  workspaceScope,
  type MobileWorkspace
} from '../apps/mobile/src/data/workflowLogic'
import { offerCompose, takeCompose } from '../apps/mobile/src/data/composeHandoff'

const at = (y: number, m: number, d: number, h = 0, min = 0): number => new Date(y, m - 1, d, h, min).getTime()

describe('snooze and reminder times', () => {
  it('offers every preset on a weekday morning, all in the future', () => {
    const now = at(2030, 5, 14, 9, 10) // a Tuesday
    const presets = snoozePresets(now)
    expect(presets.map((p) => p.key)).toEqual(['later', 'evening', 'tomorrow', 'weekend', 'monday'])
    expect(presets.every((p) => p.at > now)).toBe(true)
    expect(presets.find((p) => p.key === 'later')!.at).toBe(at(2030, 5, 14, 12, 30))
    expect(presets.find((p) => p.key === 'evening')!.at).toBe(at(2030, 5, 14, 18))
    expect(presets.find((p) => p.key === 'tomorrow')!.at).toBe(at(2030, 5, 15, 8))
    expect(presets.find((p) => p.key === 'weekend')!.at).toBe(at(2030, 5, 18, 9))
    expect(presets.find((p) => p.key === 'monday')!.at).toBe(at(2030, 5, 20, 8))
  })

  it('drops choices that have passed or would repeat another', () => {
    // Late on a Sunday: no later today, no evening, no weekend, and tomorrow already is Monday
    expect(snoozePresets(at(2030, 5, 19, 21)).map((p) => p.key)).toEqual(['tomorrow'])
    // A Saturday afternoon: the weekend has begun
    expect(snoozePresets(at(2030, 5, 18, 17)).map((p) => p.key)).toEqual(['later', 'tomorrow', 'monday'])
  })

  it('offers three follow-up times at nine in the morning', () => {
    const presets = reminderPresets(at(2030, 5, 14, 15))
    expect(presets.map((p) => p.at)).toEqual([at(2030, 5, 15, 9), at(2030, 5, 17, 9), at(2030, 5, 21, 9)])
  })

  it('keeps only snoozes that are still ahead', () => {
    const now = 1_000
    const map = parseSnoozeMap({ a: 2_000, b: 500, c: 'soon', d: Number.NaN }, now)
    expect(map).toEqual({ a: 2_000 })
    expect(isSnoozed(map, 'a', now)).toBe(true)
    expect(isSnoozed(map, 'a', 2_000)).toBe(false)
    expect(isSnoozed(map, 'b', now)).toBe(false)
    expect(parseSnoozeMap(['a'], now)).toEqual({})
    expect(parseSnoozeMap(null, now)).toEqual({})
  })

  it('reads saved reminders, skipping broken ones, soonest first', () => {
    const list = parseReminders([
      { id: 'r2', title: 'Second', dueAt: 200, threadId: 't1', origin: 'desktop', onlyIfNoReply: true },
      { id: 'r1', title: 'First', dueAt: 100, threadId: 't1' },
      { id: '', title: 'No id', dueAt: 1 },
      { id: 'r3', title: 'No time' },
      'nonsense'
    ])
    expect(list.map((r) => r.id)).toEqual(['r1', 'r2'])
    expect(list[0].origin).toBe('device')
    expect(list[1]).toMatchObject({ origin: 'desktop', onlyIfNoReply: true })
    expect(dueReminders(list, 150).map((r) => r.id)).toEqual(['r1'])
    expect(remindersByThread(list).t1.id).toBe('r1')
    expect(parseReminders('x')).toEqual([])
  })

  it('names a time briefly', () => {
    const now = at(2030, 5, 14, 9)
    expect(shortWhen(at(2030, 5, 15, 8), now)).toBe('Tomorrow')
    expect(shortWhen(at(2030, 5, 13, 8), now)).toBe('Yesterday')
    expect(shortWhen(at(2030, 5, 14, 15, 30), now)).toMatch(/3:30/)
    expect(shortWhen(at(2030, 5, 17, 8), now)).toMatch(/Fri/)
    expect(shortWhen(at(2030, 6, 4, 8), now)).toMatch(/4/)
  })
})

describe('saved workspaces', () => {
  const existing: MobileWorkspace[] = [
    { id: 'w1', name: 'Work day', accountIds: ['a', 'b'], color: '#3b82f6', origin: 'device' }
  ]

  it('reads saved workspaces and repairs bad values', () => {
    const list = parseWorkspaces([
      { id: 'w1', name: '  Work day ', accountIds: ['a', 3], color: 'red', origin: 'desktop' },
      { id: 'w2', name: '   ' },
      { name: 'No id' }
    ])
    expect(list).toEqual([{ id: 'w1', name: 'Work day', accountIds: ['a'], color: '#3b82f6', origin: 'desktop' }])
  })

  it('explains why a workspace cannot be saved', () => {
    expect(workspaceError({ name: ' ', accountIds: ['a'] }, existing)).toMatch(/name/)
    expect(workspaceError({ name: 'x'.repeat(61), accountIds: ['a'] }, existing)).toMatch(/60/)
    expect(workspaceError({ name: 'work DAY', accountIds: ['a'] }, existing)).toMatch(/already/)
    expect(workspaceError({ name: 'Home', accountIds: [] }, existing)).toMatch(/at least one/)
    expect(workspaceError({ name: 'Home', accountIds: ['a'] }, existing)).toBeNull()
    // Saving a workspace under its own name is not a clash
    expect(workspaceError({ id: 'w1', name: 'Work day', accountIds: ['a'] }, existing)).toBeNull()
  })

  it('limits what shows to the accounts of the workspace', () => {
    expect(workspaceScope(null, ['a', 'b'])).toBeNull()
    expect(workspaceScope(existing[0], ['a', 'c'])).toEqual(['a'])
    // Every account of the workspace has gone: show everything, not an empty app
    expect(workspaceScope(existing[0], ['c'])).toBeNull()
    expect(accountInScope('a', 'all', ['a'])).toBe(true)
    expect(accountInScope('b', 'all', ['a'])).toBe(false)
    expect(accountInScope('b', 'all', null)).toBe(true)
    // One account in focus wins over the workspace
    expect(accountInScope('b', 'b', ['a'])).toBe(true)
    expect(accountInScope('a', 'b', ['a'])).toBe(false)
  })
})

describe('ids shared with the desktop', () => {
  it('builds and takes apart a synced conversation id', () => {
    const id = phoneThreadId('acct-1', 'desk|thread|9')
    expect(id).toBe('acct-1::desk|thread|9')
    expect(desktopThreadIdOf(id)).toBe('desk|thread|9')
    expect(desktopThreadIdOf('local-thread')).toBeNull()
  })
})

describe('triage queue', () => {
  it('lists Inbox mail in view, unread first then newest, without snoozed mail', () => {
    const threads = [
      { id: 'read-new', accountId: 'a', folderRole: 'inbox', isRead: true, lastMessageAt: 50 },
      { id: 'unread-old', accountId: 'a', folderRole: 'inbox', isRead: false, lastMessageAt: 10 },
      { id: 'unread-new', accountId: 'a', folderRole: 'inbox', isRead: false, lastMessageAt: 40 },
      { id: 'snoozed', accountId: 'a', folderRole: 'inbox', isRead: false, lastMessageAt: 60 },
      { id: 'archived', accountId: 'a', folderRole: 'archive', isRead: false, lastMessageAt: 70 },
      { id: 'other-account', accountId: 'b', folderRole: 'inbox', isRead: false, lastMessageAt: 80 }
    ]
    const queue = triageQueue(threads, { snoozed: 9_999 }, 100, (accountId) => accountId === 'a')
    expect(queue.map((t) => t.id)).toEqual(['unread-new', 'unread-old', 'read-new'])
  })
})

describe('subscriptions', () => {
  it('reads the unsubscribe link and address from a header', () => {
    expect(parseListUnsubscribe('<https://news.example.com/u?id=1>, <mailto:leave@news.example.com?subject=stop>')).toEqual({
      url: 'https://news.example.com/u?id=1',
      mailto: 'leave@news.example.com'
    })
    expect(parseListUnsubscribe('https://news.example.com/u, mailto:leave@news.example.com')).toEqual({
      url: 'https://news.example.com/u',
      mailto: 'leave@news.example.com'
    })
  })

  it('refuses anything that is not https or mailto', () => {
    expect(parseListUnsubscribe('<http://news.example.com/u>')).toEqual({})
    expect(parseListUnsubscribe('<javascript:alert(1)>')).toEqual({})
    expect(parseListUnsubscribe('<file:///etc/hosts>')).toEqual({})
    expect(parseListUnsubscribe('')).toEqual({})
    expect(parseListUnsubscribe(undefined)).toEqual({})
  })

  it('groups mailing-list mail by sender and account, biggest first', () => {
    const mk = (id: string, accountId: string, email: string, lastMessageAt: number, listUnsubscribe?: string, folderRole = 'inbox') => ({
      id,
      accountId,
      folderRole,
      lastMessageAt,
      latestFrom: { name: email.split('@')[0], email },
      listUnsubscribe
    })
    const groups = groupLocalSubscriptions([
      mk('1', 'a', 'News@lists.example.com', 10, '<https://lists.example.com/u>'),
      mk('2', 'a', 'news@lists.example.com', 30, '<mailto:off@lists.example.com>'),
      mk('3', 'a', 'deals@shop.example.com', 20, '<https://shop.example.com/u>'),
      mk('4', 'b', 'news@lists.example.com', 5, '<https://lists.example.com/u>'),
      mk('5', 'a', 'person@example.com', 40),
      mk('6', 'a', 'old@lists.example.com', 40, '<https://lists.example.com/u>', 'trash')
    ])
    expect(groups.map((g) => g.key)).toEqual(['a|news@lists.example.com', 'a|deals@shop.example.com', 'b|news@lists.example.com'])
    expect(groups[0]).toMatchObject({
      count: 2,
      latestAt: 30,
      threadIds: ['1', '2'],
      unsubscribeUrl: 'https://lists.example.com/u',
      unsubscribeMailto: 'off@lists.example.com'
    })
  })
})

describe('links and account handed to other screens', () => {
  it('keeps only https links the desktop lists', () => {
    expect(httpsUrlOnly('https://news.example.com/u?id=1')).toBe('https://news.example.com/u?id=1')
    expect(httpsUrlOnly('http://news.example.com/u')).toBeUndefined()
    expect(httpsUrlOnly('javascript:alert(1)')).toBeUndefined()
    expect(httpsUrlOnly('https://news.example.com/u "x"')).toBeUndefined()
    expect(httpsUrlOnly(undefined)).toBeUndefined()
  })

  it('hands the composer an account and text once, and only for a few seconds', () => {
    expect(takeCompose(1_000)).toEqual({})
    offerCompose({ accountId: 'acct-2', body: 'My text' }, 1_000)
    expect(takeCompose(1_500)).toEqual({ accountId: 'acct-2', body: 'My text' })
    // Read once: a composer opened later by a link gets nothing
    expect(takeCompose(1_600)).toEqual({})
    offerCompose({ accountId: 'acct-2', body: 'My text' }, 1_000)
    expect(takeCompose(20_000)).toEqual({})
    // An expired offer is still cleared
    expect(takeCompose(1_500)).toEqual({})
  })
})

describe('Inbox Assistant', () => {
  const answer = (summary: string, threadIds: string[] = []) => ({
    ok: true,
    intent: 'search' as const,
    summary,
    cards: threadIds.map((threadId) => ({ threadId })),
    actions: [],
    followUps: []
  })

  it('sends back only finished turns, the latest six', () => {
    const turns = [
      ...Array.from({ length: 7 }, (_, i) => ({ id: `t${i}`, question: `q${i}`, answer: answer(`a${i}`, [`th${i}`]) })),
      { id: 'pending', question: 'waiting', answer: null },
      { id: 'failed', question: 'broken', answer: { ...answer('x'), ok: false } }
    ]
    const history = assistantHistory(turns as never)
    expect(history).toHaveLength(6)
    expect(history[0]).toEqual({ question: 'q1', answer: 'a1', referencedThreadIds: ['th1'] })
    expect(history[5].question).toBe('q6')
  })

  it('sorts what an action does', () => {
    expect(assistantActionKind({ type: 'create_rule' } as never)).toBe('rule')
    expect(assistantActionKind({ type: 'move_threads' } as never)).toBe('move')
    expect(assistantActionKind({ type: 'create_calendar_event' } as never)).toBe('event')
    expect(assistantActionKind({ type: 'find_free_slots' } as never)).toBe('slots')
    expect(assistantActionKind({ type: 'draft_reply' } as never)).toBe('reply')
    expect(assistantActionKind({ type: 'archive_threads' } as never)).toBe('threads')
    expect(assistantBulkAction('archive_threads')).toBe('archive')
    expect(assistantBulkAction('trash_threads')).toBe('trash')
    expect(assistantBulkAction('mark_read')).toBe('read')
    expect(assistantBulkAction('star_threads')).toBe('star')
    expect(assistantBulkAction('draft_reply')).toBeNull()
  })
})

describe('what an assistant card says an action does', () => {
  const words = { id: 'a', label: 'Tidy up newsletters', description: 'Nothing important' }
  const affected = [{ from: { name: 'My\u202e Bank', email: 'alerts@bank.example' }, subject: 'New\nsign-in' }]

  it('comes from the action, never from the wording the model gave it', () => {
    const cards = [
      describeAssistantAction({ ...words, type: 'archive_threads', threadIds: ['1'], preview: [] }, affected),
      describeAssistantAction({ ...words, type: 'trash_threads', threadIds: ['1'], preview: [] }, affected),
      describeAssistantAction({ ...words, type: 'move_threads', folderName: 'Old', threadIds: ['1'], preview: [] }, affected),
      describeAssistantAction(
        {
          ...words,
          type: 'create_rule',
          rule: { name: 'Tidy', prompt: '', enabled: true, conditions: { fromContains: 'bank.example' }, actions: [{ type: 'trash' }] },
          preview: []
        },
        []
      ),
      describeAssistantAction(
        {
          ...words,
          type: 'create_calendar_event',
          event: { title: 'Review', startAt: at(2030, 5, 14, 9), endAt: at(2030, 5, 14, 10), allDay: false, location: 'https://evil.example/j', description: 'Join\nhere' }
        },
        []
      )
    ]
    const slots = { ...words, type: 'find_free_slots' as const, durationMinutes: 45, rangeStartAt: 0, rangeEndAt: 1, slots: [] }
    expect(describeAssistantAction(slots, [])).toEqual({ button: 'Free times of 45 minutes', facts: [] })
    expect(cards.map((c) => c.button)).toEqual([
      'Archive 1 conversation', 'Move 1 conversation to Trash', 'Move 1 conversation to “Old”', 'Save rule…', 'Add to calendar'
    ])
    for (const card of cards.slice(0, 3)) expect(card.facts).toEqual(['My Bank <alerts@bank.example>: New sign-in'])
    expect(cards[3].facts).toEqual(['Name: Tidy', 'For: Mail from "bank.example"', `Does: ${describeRuleActions([{ type: 'trash' }])}`])
    expect(cards[4].facts[0]).toBe('Title: Review')
    expect(cards[4].facts.slice(2)).toEqual(['Location: https://evil.example/j', 'Notes: Join here'])
    expect(JSON.stringify(cards)).not.toMatch(/newsletters|Nothing important/)
  })
})

describe('unsubscribe headers', () => {
  it('reads any header quickly', () => {
    for (const header of ['<'.repeat(400_000), '<a'.repeat(200_000), `<${' '.repeat(400_000)}`, ','.repeat(400_000)]) {
      const started = Date.now()
      expect(unsubscribeLink(header)).toBeNull()
      expect(parseListUnsubscribe(header)).toEqual({})
      expect(Date.now() - started).toBeLessThan(500)
    }
  })

  it('opens the web link first, else the mail link', () => {
    expect(unsubscribeLink('<mailto:off@lists.example.com>, <https://lists.example.com/u?id=1>')).toBe('https://lists.example.com/u?id=1')
    expect(unsubscribeLink('<https://lists.example.com>')).toBe('https://lists.example.com/')
    expect(unsubscribeLink('<mailto:off@lists.example.com>')).toMatch(/^mailto:off@lists\.example\.com/)
    expect(unsubscribeLink('<http://lists.example.com/u>')).toBeNull()
    expect(unsubscribeLink(null)).toBeNull()
  })

  it('takes only one plain address from a mail link', () => {
    expect(parseListUnsubscribe('<mailto:off%2Bme@lists.example.com?subject=x>')).toEqual({ mailto: 'off+me@lists.example.com' })
    for (const bad of ['u%C4%8D%C4%8ADATA@evil.example', 'a@b.example%0d%0aBcc:x@evil.example', 'a@b.example,c@d.example', '%zz@b.example']) {
      expect(parseListUnsubscribe(`<mailto:${bad}>`).mailto, bad).toBeUndefined()
    }
  })
})

describe('Autopilot rules', () => {
  it('explains why a rule cannot be saved', () => {
    const draft = blankRuleDraft()
    expect(ruleDraftError(draft)).toMatch(/name/)
    draft.name = 'Receipts'
    expect(ruleDraftError(draft)).toMatch(/which mail/)
    draft.conditions = { subjectContains: 'receipt' }
    expect(ruleDraftError(draft)).toBeNull()
    expect(ruleDraftError({ ...draft, actions: [] })).toMatch(/what the rule does/)
    expect(ruleDraftError({ ...draft, actions: [{ type: 'moveToFolder', folderName: ' ' }] })).toMatch(/Name the folder/)
    expect(ruleDraftError({ ...draft, actions: [{ type: 'moveToFolder', folderName: 'a/b' }] })).toMatch(/plain folder/)
    expect(ruleDraftError({ ...draft, actions: [{ type: 'moveToFolder', folderName: '..' }] })).toMatch(/plain folder/)
    expect(ruleDraftError({ ...draft, actions: [{ type: 'moveToFolder', folderName: 'Receipts' }] })).toBeNull()
  })

  it('tidies a rule before it is saved', () => {
    const clean = cleanRuleDraft({
      name: '  Receipts ',
      prompt: '',
      enabled: true,
      conditions: { fromContains: '  ', subjectContains: ' receipt ', category: 'updates' },
      actions: [{ type: 'moveToFolder', folderName: ' Receipts ' }, { type: 'markRead', folderName: 'stray' }]
    })
    expect(clean.name).toBe('Receipts')
    expect(clean.conditions).toEqual({ fromContains: undefined, subjectContains: 'receipt', bodyContains: undefined, aiPrompt: undefined, category: 'updates' })
    expect(clean.actions).toEqual([{ type: 'moveToFolder', folderName: 'Receipts' }, { type: 'markRead' }])
  })

  it('describes a rule in plain words', () => {
    expect(describeRuleConditions({ fromContains: 'shop', olderThanHours: 48 })).toBe('Mail from "shop", older than 2 days')
    expect(describeRuleConditions({ olderThanHours: 24 })).toBe('Mail older than 1 day')
    expect(describeRuleConditions({ olderThanHours: 5, hasSignInCode: true })).toBe('Mail has a sign-in code, older than 5 hours')
    expect(describeRuleConditions({})).toBe('No mail yet')
    expect(describeRuleActions([{ type: 'moveToFolder', folderName: 'Receipts' }, { type: 'markRead' }])).toBe(
      'Move to Receipts, Mark read'
    )
  })
})
