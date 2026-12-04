import { describe, expect, it } from 'vitest'
import {
  buildAutopilotRuleFromSlots,
  buildIntentSlotCatalog,
  formatIntentOutcomeLabel,
  matchIntentThreads,
  type IntentFolderLike,
  type IntentThreadLike
} from '../packages/shared/src/intent-slots'

const NOW = 1_760_000_000_000

const SAMPLE_THREADS: IntentThreadLike[] = [
  {
    id: 't1',
    accountId: 'acc1',
    subject: 'Receipt #4821',
    lastMessageAt: NOW - 2 * 3600_000,
    isRead: false,
    isStarred: false,
    hasAttachments: true,
    category: 'updates',
    folderRole: 'inbox',
    latestFrom: { name: 'Stripe Billing', email: 'receipts@stripe.com' }
  },
  {
    id: 't2',
    accountId: 'acc1',
    subject: 'Invoice #4790 paid',
    lastMessageAt: NOW - 48 * 3600_000,
    isRead: true,
    isStarred: false,
    hasAttachments: true,
    category: 'updates',
    folderRole: 'inbox',
    latestFrom: { name: 'Stripe Billing', email: 'receipts@stripe.com' }
  },
  {
    id: 't3',
    accountId: 'acc1',
    subject: 'Q4 Launch Checklist',
    lastMessageAt: NOW - 1 * 3600_000,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'people',
    folderRole: 'inbox',
    latestFrom: { name: 'Maya Patel', email: 'maya@gmail.com' }
  },
  {
    id: 't4',
    accountId: 'acc1',
    subject: 'Your login code is 482910',
    lastMessageAt: NOW - 30 * 3600_000,
    isRead: false,
    isStarred: false,
    hasAttachments: false,
    category: 'updates',
    folderRole: 'inbox',
    signInCode: '482910',
    latestFrom: { name: 'Acme Security', email: 'noreply@acme.example' }
  },
  {
    id: 't5',
    accountId: 'acc1',
    subject: 'Already archived',
    lastMessageAt: NOW - 3 * 3600_000,
    isRead: true,
    isStarred: false,
    hasAttachments: false,
    category: 'updates',
    folderRole: 'archive',
    latestFrom: { name: 'Stripe Billing', email: 'receipts@stripe.com' }
  }
]

const SAMPLE_FOLDERS: IntentFolderLike[] = [
  { id: 'f1', accountId: 'acc1', name: 'Receipts', role: 'custom' },
  { id: 'f2', accountId: 'acc1', name: 'Clients', role: 'custom' },
  { id: 'f3', accountId: 'acc1', name: 'Hidden', role: 'custom', isHidden: true },
  { id: 'f4', accountId: 'acc1', name: 'Inbox', role: 'inbox' }
]

describe('intent-slots shared engine', () => {
  it('builds grounded targets, custom folders, and mode-appropriate actions', () => {
    const catalog = buildIntentSlotCatalog({
      threads: SAMPLE_THREADS,
      folders: SAMPLE_FOLDERS,
      mode: 'rule'
    })

    // Non-generic domain grouped as @stripe.com with Inbox-only count (2, excluding archived t5)
    const stripeDomain = catalog.targets.find((t) => t.kind === 'sender_domain' && t.value === '@stripe.com')
    expect(stripeDomain?.matchCount).toBe(2)

    // Generic gmail.com kept as exact email, never @gmail.com
    expect(catalog.targets.some((t) => t.kind === 'sender_domain' && t.value === '@gmail.com')).toBe(false)
    const mayaEmail = catalog.targets.find((t) => t.kind === 'sender_email' && t.value === 'maya@gmail.com')
    expect(mayaEmail?.matchCount).toBe(1)

    // Only visible custom folders included
    expect(catalog.folders.map((f) => f.name)).toEqual(['Clients', 'Receipts'])

    // Rule mode includes moveToFolder, archive, markRead, star, notify, preDraft
    expect(catalog.actions.map((a) => a.type)).toEqual([
      'moveToFolder',
      'archive',
      'markRead',
      'star',
      'notify',
      'preDraft'
    ])
  })

  it('matches Inbox threads deterministically with optional filters', () => {
    const catalog = buildIntentSlotCatalog({
      threads: SAMPLE_THREADS,
      folders: SAMPLE_FOLDERS,
      mode: 'action'
    })
    const stripeTarget = catalog.targets.find((t) => t.value === '@stripe.com')!
    const unreadFilter = catalog.filters.find((f) => f.kind === 'unread')!

    expect(matchIntentThreads(SAMPLE_THREADS, stripeTarget, null, NOW).map((t) => t.id)).toEqual(['t1', 't2'])
    expect(matchIntentThreads(SAMPLE_THREADS, stripeTarget, unreadFilter, NOW).map((t) => t.id)).toEqual(['t1'])
  })

  it('compiles deterministic AutopilotRule drafts and enforces folder requirement', () => {
    const catalog = buildIntentSlotCatalog({
      threads: SAMPLE_THREADS,
      folders: SAMPLE_FOLDERS,
      mode: 'rule'
    })
    const stripeTarget = catalog.targets.find((t) => t.value === '@stripe.com')!
    const moveAction = catalog.actions.find((a) => a.type === 'moveToFolder')!
    const receiptsFolder = catalog.folders.find((f) => f.name === 'Receipts')!

    // Missing folder returns null
    expect(
      buildAutopilotRuleFromSlots({ target: stripeTarget, filter: null, action: moveAction, folder: null })
    ).toBeNull()

    const built = buildAutopilotRuleFromSlots({
      target: stripeTarget,
      filter: null,
      action: moveAction,
      folder: receiptsFolder
    })
    expect(built).not.toBeNull()
    expect(built?.conditions).toEqual({ fromContains: '@stripe.com' })
    expect(built?.actions).toEqual([{ type: 'moveToFolder', folderName: 'Receipts' }])
    expect(formatIntentOutcomeLabel(moveAction, receiptsFolder)).toBe('Inbox → Receipts')
  })
})
