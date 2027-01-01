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
import { messagesActedOn } from './threading'

const RULES_KEY = 'sender_rules'

type RemoteMoves = Pick<SyncManager, 'syncThreadMutationToRemote'>

/** A message that was moved, and where it was before. */
export interface MovedMessage {
  id: string
  threadId: string
  folderRole: Folder['role']
  folderName?: string
}

export interface SpamResult {
  threadIds: string[]
  change: SenderRuleChange
  moved: MovedMessage[]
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

/**
 * Moves some messages of conversations here. Gives back the moves as the mail server is told them: by message, because
 * Gmail would otherwise take the whole conversation, with the person's own replies, deleted mail, and mail that is not
 * stored here.
 */
function moveMessages(
  db: GlassmailDB,
  moves: { thread: ThreadDetail; messages: Message[] }[],
  role: Folder['role'],
  opts: { report?: ThreadMutationSnapshot['report']; folderName?: string; undo?: boolean } = {}
): ThreadMutationSnapshot[] {
  const stay: string[] = []
  const snapshots = moves.map(({ thread, messages }) => {
    stay.push(...thread.messages.filter((m) => !messages.includes(m)).map((m) => m.id))
    const { folderRole, folderName } = messages[0] ?? thread
    return { ...moveSnapshot({ ...thread, folderRole, folderName, messages }), partial: true, byMessage: true, report: opts.report }
  })
  db.moveThreads(moves.map((m) => m.thread.id), role, opts.folderName, { undo: opts.undo, stay })
  return snapshots
}

/**
 * Spam or Not spam: files the conversations in Junk or the Inbox here, and remembers what that says about who wrote
 * the newest message it moves of each. The caller tells the mail server, with the snapshots this gives back.
 */
export function markSpam(db: GlassmailDB, threadIds: string[], spam: boolean, now = Date.now()): SpamResult {
  const role = spam ? 'junk' : 'inbox'
  const moves = [...new Set(threadIds)]
    .map((id) => db.getThreadMetadata(id, { includeDuplicates: true }))
    .filter((t): t is ThreadDetail => t !== null)
    .map((thread) => ({ thread, messages: messagesActedOn(thread.messages, thread, 'move', role, true) }))
  const moved = moves.flatMap(({ thread, messages }) =>
    messages.map(({ id, folderRole, folderName }) => ({ id, threadId: thread.id, folderRole, folderName }))
  )
  const before = getSenderRules(db)
  const own = ownEmails(db)
  const after = moves.reduce((rules, { messages }) => {
    const newest = messages.filter((m) => !m.isSent && !m.isDraft).at(-1)
    return newest ? decideSender(rules, { email: newest.from.email, verified: newest.senderVerified }, spam, own, now) : rules
  }, before)
  const snapshots = db.runTransaction(() => {
    saveSenderRules(db, after)
    return moveMessages(db, moves, role, { report: spam ? 'junk' : 'notJunk' })
  })
  return { threadIds: moves.map((m) => m.thread.id), change: senderRuleChange(before, after), moved, snapshots }
}

/** Takes a Spam or Not spam back: what it moved returns to where it was, unless moved again since, and so does the list. */
export function undoSpam(
  db: GlassmailDB,
  sync: RemoteMoves,
  moved: readonly MovedMessage[],
  change: SenderRuleChange,
  wasSpam: boolean
): void {
  saveSenderRules(db, undoSenderRuleChange(getSenderRules(db), change))
  const went = wasSpam ? 'junk' : 'inbox'
  const byFolder = new Map<string, MovedMessage[]>()
  for (const m of moved) {
    const key = JSON.stringify([m.threadId, m.folderRole, m.folderName])
    byFolder.set(key, [...(byFolder.get(key) ?? []), m])
  }
  for (const group of byFolder.values()) {
    const { threadId, folderRole, folderName } = group[0]
    const thread = db.getThreadMetadata(threadId, { includeDuplicates: true })
    if (!thread) continue
    const ids = new Set(group.map((m) => m.id))
    // On IMAP the moved message may have been stored a second time by now, under the id of its new folder
    // (anyone can reuse a Message-ID, so a copy also has the same sender)
    const nameOf = (m: Message): string => `${m.messageIdHeader} ${m.from.email.toLowerCase()}`
    const copies = db.getAccount(thread.accountId)?.provider === 'imap'
    const names = new Set(thread.messages.filter((m) => copies && ids.has(m.id) && m.messageIdHeader).map(nameOf))
    const messages = thread.messages.filter((m) => m.folderRole === went && (ids.has(m.id) || names.has(nameOf(m))))
    if (messages.length === 0) continue
    const snapshots = moveMessages(db, [{ thread, messages }], folderRole, {
      report: wasSpam ? 'notJunk' : 'junk',
      folderName,
      undo: true
    })
    void sync.syncThreadMutationToRemote([threadId], 'move', folderRole, snapshots, folderName)
  }
}

/**
 * Files the new mail of conversations that a sync just brought some for, by the person's list of blocked and allowed senders.
 * Runs before anything is shown, announced or given to the AI. Returns whether it moved any.
 */
export function sortArrivals(db: GlassmailDB, sync: RemoteMoves, accountId: string, threadIds: readonly string[]): boolean {
  const rules = getSenderRules(db)
  if (rules.length === 0 || threadIds.length === 0) return false
  const judgedKey = `sender_judged:${accountId}`
  const stored = db.getRawKv(judgedKey)
  const known = judgedKeys(stored)
  const judged: string[] = []
  const moves: Record<'junk' | 'inbox', { thread: ThreadDetail; messages: Message[] }[]> = { junk: [], inbox: [] }

  for (const id of threadIds) {
    const thread = db.getThreadMetadata(id, { includeDuplicates: true })
    if (!thread || (thread.folderRole !== 'inbox' && thread.folderRole !== 'junk')) continue
    const result = sortArrivedMail(
      rules,
      thread.messages.map((m) => ({
        id: m.id,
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
    if (result.moveTo) {
      moves[result.moveTo].push({ thread, messages: thread.messages.filter((m) => result.moving.includes(m.id)) })
    }
  }
  if (judged.length === 0) return false

  db.setRawKv(judgedKey, rememberJudged(stored, judged))
  for (const role of ['junk', 'inbox'] as const) {
    if (moves[role].length === 0) continue
    const snapshots = moveMessages(db, moves[role], role)
    void sync.syncThreadMutationToRemote(moves[role].map((m) => m.thread.id), 'move', role, snapshots)
  }
  return moves.junk.length + moves.inbox.length > 0
}
