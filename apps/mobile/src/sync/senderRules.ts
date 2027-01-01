// The person's blocked and allowed senders on this device. Accounts signed in here are sorted here; an account that
// syncs through EveryBox Desktop is sorted there, and the two share one list.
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
} from '@everybox/shared'
import {
  enqueueThreadMove,
  getKvSetting,
  listAccounts,
  loadSenderFacts,
  setKvSetting,
  type StoredAccount
} from '../db/mobileDatabase'
import { companionSenderRules } from './companionClient'

const RULES_KV = 'senderRules'
// What was decided here that the desktop has not been told yet, by sender; null when the sender was removed
const UNTOLD_KV = 'senderRulesUntold'

type Untold = Record<string, SenderRule | null>

export function getSenderRules(): SenderRule[] {
  return parseSenderRules(getKvSetting(RULES_KV))
}

function readUntold(): Untold {
  try {
    return (JSON.parse(getKvSetting(UNTOLD_KV) || '{}') as Untold | null) ?? {}
  } catch {
    return {}
  }
}

function decide(after: SenderRule[], before: SenderRule[]): SenderRuleChange {
  const change = senderRuleChange(before, after)
  const untold = readUntold()
  for (const r of change.removed) untold[r.sender] = null
  for (const r of change.added) untold[r.sender] = r
  setKvSetting(RULES_KV, JSON.stringify(after))
  setKvSetting(UNTOLD_KV, JSON.stringify(untold))
  return change
}

/** What marking these conversations says about who wrote the newest message of each; `keep` saves it. */
export function decideThreadSenders(threadIds: readonly string[], spam: boolean, keep: boolean): SenderRuleChange {
  const before = getSenderRules()
  const own = listAccounts().map((a) => a.email)
  const now = Date.now()
  const after = threadIds.reduce((rules, id) => {
    const received = loadSenderFacts(id).filter((m) => !m.own)
    const newest = (spam ? undefined : received.filter((m) => m.folderRole === 'junk').at(-1)) ?? received.at(-1)
    return newest ? decideSender(rules, newest, spam, own, now) : rules
  }, before)
  return keep ? decide(after, before) : senderRuleChange(before, after)
}

export function undoDecision(change: SenderRuleChange): void {
  const before = getSenderRules()
  decide(undoSenderRuleChange(before, change), before)
}

export function removeSenderRule(sender: string): SenderRule[] {
  const before = getSenderRules()
  decide(
    before.filter((r) => r.sender !== sender),
    before
  )
  return getSenderRules()
}

let sharing: Promise<void> = Promise.resolve()

/**
 * Tells the desktop what was decided here, then takes its list, which is the one that counts. One at a time: a slow
 * answer must not replace what a later one brought.
 */
export function shareSenderRules(account: StoredAccount): Promise<void> {
  const mine = sharing.then(() => shareNow(account))
  sharing = mine.catch(() => undefined)
  return mine
}

async function shareNow(account: StoredAccount): Promise<void> {
  const told = readUntold()
  const entries = Object.entries(told)
  const answer = await companionSenderRules(
    account,
    entries.length === 0
      ? undefined
      : {
          added: entries.flatMap(([, rule]) => (rule ? [rule] : [])),
          removed: entries.flatMap(([sender, rule]) => (rule ? [] : [sender]))
        }
  )
  // A decision made while the answer was on its way still stands, and goes up next time
  const untold = Object.fromEntries(
    Object.entries(readUntold()).filter(([sender, rule]) => JSON.stringify(told[sender]) !== JSON.stringify(rule))
  )
  setKvSetting(UNTOLD_KV, JSON.stringify(untold))
  const kept = Object.values(untold).filter((r): r is SenderRule => r !== null)
  setKvSetting(RULES_KV, JSON.stringify([...answer.filter((r) => !(r.sender in untold)), ...kept]))
}

/**
 * Files conversations that a sync just brought new mail for, by the list. Runs before anybody is notified. Returns
 * where each one went; the moves are queued for the mail server.
 */
export function sortArrivals(accountId: string, threadIds: readonly string[]): Map<string, 'junk' | 'inbox'> {
  const sorted = new Map<string, 'junk' | 'inbox'>()
  const rules = getSenderRules()
  if (rules.length === 0) return sorted
  const judgedKey = `senderJudged:${accountId}`
  const stored = getKvSetting(judgedKey)
  const known = judgedKeys(stored)
  const judged: string[] = []
  for (const threadId of threadIds) {
    const result = sortArrivedMail(rules, loadSenderFacts(threadId), (key) => known.has(key))
    judged.push(...result.judged)
    if (!result.moveTo) continue
    enqueueThreadMove({ accountId, threadId, targetRole: result.moveTo, messageIds: result.moving })
    sorted.set(threadId, result.moveTo)
  }
  if (judged.length > 0) setKvSetting(judgedKey, rememberJudged(stored, judged))
  return sorted
}
