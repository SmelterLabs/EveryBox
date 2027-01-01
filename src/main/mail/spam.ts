import {
  decideSender,
  judgedKeys,
  parseSenderRules,
  rememberJudged,
  senderRuleChange,
  sortArrivedMail,
  undoSenderRuleChange,
  type SenderRule,
  type SenderRuleChange
} from '../../../packages/shared/src/sender-rules'
import type { Folder, Message, ThreadDetail } from '../../shared/types'
import type { GlassmailDB } from '../db/database'
import { moveSnapshot, type SyncManager, type ThreadMutationSnapshot } from './sync-manager'

const RULES_KEY = 'sender_rules'

type RemoteMoves = Pick<SyncManager, 'syncThreadMutationToRemote'>

export interface SpamResult {
  ok: boolean
  threadIds: string[]
  change: SenderRuleChange
  /** The moves as the mail server is told them */
  snapshots: ThreadMutationSnapshot[]
}

export function getSenderRules(db: GlassmailDB): SenderRule[] {
  return parseSenderRules(db.getRawKv(RULES_KEY))
}

export function saveSenderRules(db: GlassmailDB, rules: readonly SenderRule[]): void {
  db.setRawKv(RULES_KEY, JSON.stringify(rules))
}

const ownEmails = (db: GlassmailDB): string[] => db.listAccounts().map((a) => a.email)

const received = (thread: ThreadDetail): Message[] => thread.messages.filter((m) => !m.isSent && !m.isDraft)

/**
 * Spam or Not spam: files the conversations in Junk or the Inbox here, and remembers what that says about who wrote
 * the newest message of each. The caller tells the mail server, with the snapshots this gives back.
 */
export function markSpam(db: GlassmailDB, threadIds: string[], spam: boolean, now = Date.now()): SpamResult {
  const threads = [...new Set(threadIds)]
    .map((id) => db.getThreadMetadata(id, { includeDuplicates: true }))
    .filter((t): t is ThreadDetail => t !== null)
  const ids = threads.map((t) => t.id)
  const snapshots = threads.map((t): ThreadMutationSnapshot => ({ ...moveSnapshot(t), report: spam ? 'junk' : 'notJunk' }))
  const before = getSenderRules(db)
  const own = ownEmails(db)
  const after = threads.reduce((rules, t) => {
    const mail = received(t)
    const newest = (spam ? undefined : mail.filter((m) => m.folderRole === 'junk').at(-1)) ?? mail.at(-1)
    return newest ? decideSender(rules, { email: newest.from.email, verified: newest.senderVerified }, spam, own, now) : rules
  }, before)
  db.runTransaction(() => {
    db.moveThreads(ids, spam ? 'junk' : 'inbox')
    saveSenderRules(db, after)
  })
  return { ok: true, threadIds: ids, change: senderRuleChange(before, after), snapshots }
}

/** Takes a Spam or Not spam back: the conversations return to where they were, and the list to what it said. */
export function undoSpam(
  db: GlassmailDB,
  sync: RemoteMoves,
  threads: { id: string; folderRole: Folder['role']; folderName?: string }[],
  change: SenderRuleChange,
  wasSpam: boolean
): void {
  db.runTransaction(() => {
    saveSenderRules(db, undoSenderRuleChange(getSenderRules(db), change))
  })
  for (const t of threads) {
    const stored = db.getThreadMetadata(t.id, { includeDuplicates: true })
    if (!stored) continue
    const snapshot: ThreadMutationSnapshot = { ...moveSnapshot(stored), report: wasSpam ? 'notJunk' : 'junk' }
    db.moveThreads([t.id], t.folderRole, t.folderName, { undo: true })
    void sync.syncThreadMutationToRemote([t.id], 'move', t.folderRole, [snapshot], t.folderName)
  }
}

/**
 * Files conversations that a sync just brought new mail for, by the person's list of blocked and allowed senders.
 * Runs before anything is shown, announced or given to the AI. Returns whether it moved any.
 */
export function sortArrivals(db: GlassmailDB, sync: RemoteMoves, accountId: string, threadIds: readonly string[]): boolean {
  const rules = getSenderRules(db)
  if (rules.length === 0 || threadIds.length === 0) return false
  const judgedKey = `sender_judged:${accountId}`
  const stored = db.getRawKv(judgedKey)
  const known = judgedKeys(stored)
  const judged: string[] = []
  const moves: Record<'junk' | 'inbox', ThreadDetail[]> = { junk: [], inbox: [] }

  for (const id of threadIds) {
    const thread = db.getThreadMetadata(id, { includeDuplicates: true })
    if (!thread || (thread.folderRole !== 'inbox' && thread.folderRole !== 'junk')) continue
    const result = sortArrivedMail(
      rules,
      thread.messages.map((m) => ({
        key: m.messageIdHeader || m.id,
        email: m.from.email,
        verified: m.senderVerified,
        receivedAt: m.date,
        folderRole: m.folderRole,
        own: m.isSent || m.isDraft
      })),
      (key) => known.has(key)
    )
    judged.push(...result.judged)
    if (result.moveTo) moves[result.moveTo].push(thread)
  }
  if (judged.length === 0) return false

  db.runTransaction(() => {
    db.setRawKv(judgedKey, rememberJudged(stored, judged))
    for (const role of ['junk', 'inbox'] as const) db.moveThreads(moves[role].map((t) => t.id), role)
  })
  for (const role of ['junk', 'inbox'] as const) {
    if (moves[role].length === 0) continue
    void sync.syncThreadMutationToRemote(moves[role].map((t) => t.id), 'move', role, moves[role].map((t) => moveSnapshot(t)))
  }
  return moves.junk.length + moves.inbox.length > 0
}
