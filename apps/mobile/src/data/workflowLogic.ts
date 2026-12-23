// The rules behind the workflow tools: snooze, follow-up reminders, saved workspaces, triage,
// subscriptions, the Inbox Assistant and Autopilot rules. Nothing here touches the screen, the
// database or the network, so every decision can be checked on its own.
import { stripHiddenCharacters } from '@everybox/shared'
import { linkToOpen } from '../components/emailDocument'
import { formatTimeRange } from './calendarLogic'
import { isPlainAddress } from './composeLogic'
import type {
  AssistantHistoryTurn,
  AssistantProposedAction,
  AssistantResponse,
  AutopilotAction,
  AutopilotCondition,
  AutopilotRule
} from '@everybox/shared'

const HOUR = 3_600_000
const DAY = 24 * HOUR

export interface TimePreset {
  key: string
  label: string
  at: number
}

function atHour(base: Date, addDays: number, hour: number): number {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + addDays, hour, 0, 0, 0).getTime()
}

/** The quick choices for hiding a conversation until later. */
export function snoozePresets(now: number): TimePreset[] {
  const base = new Date(now)
  const hour = base.getHours()
  const day = base.getDay()
  const presets: TimePreset[] = []
  if (hour < 20) {
    // Three hours on, rounded up to the next half hour so the time reads cleanly
    const later = Math.ceil((now + 3 * HOUR) / (30 * 60_000)) * 30 * 60_000
    presets.push({ key: 'later', label: 'Later today', at: later })
  }
  if (hour < 16) presets.push({ key: 'evening', label: 'This evening', at: atHour(base, 0, 18) })
  presets.push({ key: 'tomorrow', label: 'Tomorrow morning', at: atHour(base, 1, 8) })
  // Saturday of this week, unless the weekend has already begun
  if (day >= 1 && day <= 4) presets.push({ key: 'weekend', label: 'This weekend', at: atHour(base, 6 - day, 9) })
  const daysToMonday = (8 - day) % 7 || 7
  if (daysToMonday > 1) presets.push({ key: 'monday', label: 'Next week', at: atHour(base, daysToMonday, 8) })
  return presets
}

/** The quick choices for when to be reminded to follow up. */
export function reminderPresets(now: number): TimePreset[] {
  const base = new Date(now)
  return [
    { key: 'tomorrow', label: 'Tomorrow', at: atHour(base, 1, 9) },
    { key: '3days', label: 'In 3 days', at: atHour(base, 3, 9) },
    { key: 'week', label: 'In a week', at: atHour(base, 7, 9) }
  ]
}

/** Conversation id to the moment it comes back to the Inbox. */
export type SnoozeMap = Record<string, number>

export function parseSnoozeMap(raw: unknown, now: number): SnoozeMap {
  const out: SnoozeMap = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, until] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof until === 'number' && Number.isFinite(until) && until > now) out[id] = until
  }
  return out
}

export function isSnoozed(map: SnoozeMap, threadId: string, now: number): boolean {
  const until = map[threadId]
  return typeof until === 'number' && until > now
}

export interface MobileReminder {
  id: string
  /** This device's id of the conversation it is about, when it is about one */
  threadId?: string
  accountId?: string
  title: string
  subject?: string
  sender?: string
  dueAt: number
  onlyIfNoReply: boolean
  /** Where it is kept: on this device, or with EveryBox on the computer */
  origin: 'device' | 'desktop'
}

export function parseReminders(raw: unknown): MobileReminder[] {
  if (!Array.isArray(raw)) return []
  const out: MobileReminder[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.id !== 'string' || !r.id || typeof r.title !== 'string' || typeof r.dueAt !== 'number') continue
    out.push({
      id: r.id,
      threadId: typeof r.threadId === 'string' ? r.threadId : undefined,
      accountId: typeof r.accountId === 'string' ? r.accountId : undefined,
      title: r.title.slice(0, 200),
      subject: typeof r.subject === 'string' ? r.subject : undefined,
      sender: typeof r.sender === 'string' ? r.sender : undefined,
      dueAt: r.dueAt,
      onlyIfNoReply: r.onlyIfNoReply === true,
      origin: r.origin === 'desktop' ? 'desktop' : 'device'
    })
  }
  return out.sort((a, b) => a.dueAt - b.dueAt)
}

export function dueReminders(reminders: MobileReminder[], now: number): MobileReminder[] {
  return reminders.filter((r) => r.dueAt <= now)
}

/** Conversation id to its earliest reminder, for the marker on a row. */
export function remindersByThread(reminders: MobileReminder[]): Record<string, MobileReminder> {
  const out: Record<string, MobileReminder> = {}
  for (const r of reminders) {
    if (r.threadId && (!out[r.threadId] || r.dueAt < out[r.threadId].dueAt)) out[r.threadId] = r
  }
  return out
}

/** A short "when" for a marker or a list: "3:30 PM", "Tomorrow", "Fri", "Mar 4". */
export function shortWhen(at: number, now: number): string {
  const d = new Date(at)
  const today = new Date(now)
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round((dayStart(d) - dayStart(today)) / DAY)
  if (diffDays === 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (diffDays === 1) return 'Tomorrow'
  if (diffDays === -1) return 'Yesterday'
  if (diffDays > 1 && diffDays < 7) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

// ---- Saved workspaces ----

export interface MobileWorkspace {
  id: string
  name: string
  /** This device's account ids; empty means every account */
  accountIds: string[]
  color: string
  origin: 'device' | 'desktop'
}

export const WORKSPACE_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6']

export function parseWorkspaces(raw: unknown): MobileWorkspace[] {
  if (!Array.isArray(raw)) return []
  const out: MobileWorkspace[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const w = item as Record<string, unknown>
    if (typeof w.id !== 'string' || !w.id || typeof w.name !== 'string' || !w.name.trim()) continue
    out.push({
      id: w.id,
      name: w.name.trim().slice(0, 60),
      accountIds: Array.isArray(w.accountIds) ? w.accountIds.filter((id): id is string => typeof id === 'string') : [],
      color: typeof w.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(w.color) ? w.color : WORKSPACE_COLORS[0],
      origin: w.origin === 'desktop' ? 'desktop' : 'device'
    })
  }
  return out
}

/** Why a workspace cannot be saved as entered, or null when it can. */
export function workspaceError(
  draft: { id?: string; name: string; accountIds: string[] },
  existing: MobileWorkspace[]
): string | null {
  const name = draft.name.trim()
  if (!name) return 'Give the workspace a name.'
  if (name.length > 60) return 'Keep the name under 60 characters.'
  if (existing.some((w) => w.id !== draft.id && w.name.toLowerCase() === name.toLowerCase())) {
    return 'Another workspace already has that name.'
  }
  if (draft.accountIds.length === 0) return 'Choose at least one account.'
  return null
}

/**
 * The accounts a workspace shows, limited to ones still switched on; null means every account.
 * A workspace whose accounts have all gone also shows everything, rather than an empty app.
 */
export function workspaceScope(workspace: MobileWorkspace | null | undefined, enabledAccountIds: string[]): string[] | null {
  if (!workspace || workspace.accountIds.length === 0) return null
  const kept = workspace.accountIds.filter((id) => enabledAccountIds.includes(id))
  return kept.length > 0 ? kept : null
}

/** Whether mail of an account shows, given the single account in focus and the workspace's accounts. */
export function accountInScope(accountId: string, focusAccountId: string | 'all', scope: string[] | null): boolean {
  if (focusAccountId !== 'all') return accountId === focusAccountId
  return scope === null || scope.includes(accountId)
}

// ---- Ids shared with the desktop ----

export function phoneThreadId(phoneAccountId: string, desktopThreadId: string): string {
  return `${phoneAccountId}::${desktopThreadId}`
}

/** The desktop's id of a conversation synced through it; null for mail this device fetched itself. */
export function desktopThreadIdOf(threadId: string): string | null {
  const sep = threadId.indexOf('::')
  return sep >= 0 ? threadId.slice(sep + 2) : null
}

// ---- Triage ----

export interface TriageCandidate {
  id: string
  accountId: string
  folderRole: string
  isRead: boolean
  lastMessageAt: number
}

/** The Inbox conversations to go through one at a time: unread first, then newest first. */
export function triageQueue<T extends TriageCandidate>(
  threads: T[],
  snoozed: SnoozeMap,
  now: number,
  inScope: (accountId: string) => boolean
): T[] {
  return threads
    .filter((t) => t.folderRole === 'inbox' && inScope(t.accountId) && !isSnoozed(snoozed, t.id, now))
    .sort((a, b) => Number(a.isRead) - Number(b.isRead) || b.lastMessageAt - a.lastMessageAt)
}

// ---- Subscriptions ----

export interface MobileSubscription {
  key: string
  accountId: string
  senderEmail: string
  senderName: string
  count: number
  latestAt: number
  unsubscribeUrl?: string
  unsubscribeMailto?: string
  /** This device's ids of the conversations it holds from this sender */
  threadIds: string[]
  origin: 'device' | 'desktop'
}

/** The entries of a List-Unsubscribe header. `[^<>]` keeps each match inside one entry, so any header takes linear time. */
function unsubscribeEntries(header: string | undefined | null): string[] {
  const text = (header || '').slice(0, 8000)
  return (text.match(/<[^<>]+>/g)?.map((p) => p.slice(1, -1)) ?? text.split(',')).map((p) => p.trim())
}

/** The web link and the address in a List-Unsubscribe header; only https and mailto are kept. */
export function parseListUnsubscribe(header: string | undefined | null): { url?: string; mailto?: string } {
  const out: { url?: string; mailto?: string } = {}
  for (const part of unsubscribeEntries(header)) {
    if (!out.url && /^https:\/\/[^\s<>"]+$/i.test(part)) out.url = part
    else if (!out.mailto && /^mailto:/i.test(part)) out.mailto = mailtoAddress(part)
  }
  return out
}

/** The one plain address a mailto link names, read as it will be used: with its escapes resolved. */
function mailtoAddress(link: string): string | undefined {
  try {
    const address = decodeURIComponent(link.slice('mailto:'.length).split('?')[0])
    return isPlainAddress(address) ? address : undefined
  } catch {
    return undefined
  }
}

/** The address the reader's Unsubscribe button opens: the first https link, else the first mailto link. */
export function unsubscribeLink(header: string | undefined | null): string | null {
  const safe = unsubscribeEntries(header)
    .map((entry) => linkToOpen(/^https:\/\/[^/]+$/i.test(entry) ? `${entry}/` : entry))
    .filter((link): link is string => link !== null)
  return safe.find((link) => link.startsWith('https://')) ?? safe[0] ?? null
}

/** A web address this device may open: https only. Anything else, including plain http, is dropped. */
export function httpsUrlOnly(url: string | undefined | null): string | undefined {
  return url && /^https:\/\/[^\s<>"]+$/i.test(url) ? url : undefined
}

export interface SubscriptionCandidate {
  id: string
  accountId: string
  folderRole: string
  lastMessageAt: number
  latestFrom: { name: string; email: string }
  listUnsubscribe?: string
}

/** Mailing lists among the mail this device holds, biggest sender first. */
export function groupLocalSubscriptions(threads: SubscriptionCandidate[]): MobileSubscription[] {
  const groups = new Map<string, MobileSubscription>()
  for (const t of threads) {
    if (t.folderRole === 'trash' || t.folderRole === 'junk') continue
    const links = parseListUnsubscribe(t.listUnsubscribe)
    if (!links.url && !links.mailto) continue
    const email = (t.latestFrom.email || 'unknown').toLowerCase()
    const key = `${t.accountId}|${email}`
    const group = groups.get(key)
    if (group) {
      group.count += 1
      group.threadIds.push(t.id)
      if (t.lastMessageAt > group.latestAt) group.latestAt = t.lastMessageAt
      group.unsubscribeUrl ??= links.url
      group.unsubscribeMailto ??= links.mailto
    } else {
      groups.set(key, {
        key,
        accountId: t.accountId,
        senderEmail: email,
        senderName: t.latestFrom.name || email,
        count: 1,
        latestAt: t.lastMessageAt,
        unsubscribeUrl: links.url,
        unsubscribeMailto: links.mailto,
        threadIds: [t.id],
        origin: 'device'
      })
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.latestAt - a.latestAt)
}

// ---- Inbox Assistant ----

export interface AssistantTurn {
  id: string
  question: string
  /** Null while the desktop is still answering */
  answer: AssistantResponse | null
  error?: string
}

/** The finished turns of a conversation, as the assistant wants them back for a follow-up. */
export function assistantHistory(turns: AssistantTurn[]): AssistantHistoryTurn[] {
  return turns
    .filter((t): t is AssistantTurn & { answer: AssistantResponse } => Boolean(t.answer && t.answer.ok))
    .slice(-6)
    .map((t) => ({
      question: t.question.slice(0, 400),
      answer: t.answer.summary.slice(0, 600),
      referencedThreadIds: t.answer.cards.map((c) => c.threadId).slice(0, 20)
    }))
}

export type AssistantActionKind = 'threads' | 'move' | 'event' | 'slots' | 'reply' | 'rule'

export function assistantActionKind(action: AssistantProposedAction): AssistantActionKind {
  switch (action.type) {
    case 'create_rule':
      return 'rule'
    case 'move_threads':
      return 'move'
    case 'create_calendar_event':
      return 'event'
    case 'find_free_slots':
      return 'slots'
    case 'draft_reply':
      return 'reply'
    default:
      return 'threads'
  }
}

/** What the store calls the change an assistant action asks for on a list of conversations. */
export function assistantBulkAction(
  type: AssistantProposedAction['type']
): 'archive' | 'trash' | 'read' | 'unread' | 'star' | null {
  if (type === 'archive_threads') return 'archive'
  if (type === 'trash_threads') return 'trash'
  if (type === 'mark_read') return 'read'
  if (type === 'mark_unread') return 'unread'
  if (type === 'star_threads') return 'star'
  return null
}

/**
 * What a proposed action really does, in the app's own words, taken from the action itself. The model
 * writes the action's label and description, and a received email can steer the model, so those two are
 * never what the person decides by. `affected` are the conversations on this device the action reaches.
 */
export function describeAssistantAction(
  action: AssistantProposedAction,
  affected: Array<{ from: { name: string; email: string }; subject: string }>
): { button: string; facts: string[] } {
  const clean = (value: string): string => stripHiddenCharacters(value.replace(/\s+/g, ' ')).trim()
  const count = `${affected.length} conversation${affected.length === 1 ? '' : 's'}`
  const conversations =
    affected.length > 0
      ? affected.map((t) => `${clean(t.from.name)} <${clean(t.from.email)}>: ${clean(t.subject) || '(no subject)'}`)
      : ['None of these conversations is on this device yet.']
  switch (action.type) {
    case 'archive_threads':
      return { button: `Archive ${count}`, facts: conversations }
    case 'trash_threads':
      return { button: `Move ${count} to Trash`, facts: conversations }
    case 'mark_read':
      return { button: `Mark ${count} as read`, facts: conversations }
    case 'mark_unread':
      return { button: `Mark ${count} as unread`, facts: conversations }
    case 'star_threads':
      return { button: `Star ${count}`, facts: conversations }
    case 'move_threads':
      return { button: `Move ${count} to “${clean(action.folderName)}”`, facts: conversations }
    case 'create_calendar_event': {
      const ev = action.event
      return {
        button: 'Add to calendar',
        facts: [
          `Title: ${clean(ev.title)}`,
          `When: ${formatTimeRange(ev.startAt, ev.endAt, ev.allDay)}`,
          ...(ev.location ? [`Location: ${clean(ev.location)}`] : []),
          ...(ev.description ? [`Notes: ${clean(ev.description)}`] : [])
        ]
      }
    }
    case 'create_rule':
      return {
        button: 'Save rule…',
        facts: [
          `Name: ${clean(action.rule.name)}`,
          `For: ${clean(describeRuleConditions(action.rule.conditions))}`,
          `Does: ${clean(describeRuleActions(action.rule.actions))}`
        ]
      }
    case 'draft_reply':
      return { button: `Draft a reply to ${clean(action.to)}`, facts: [`Subject: ${clean(action.subject)}`] }
    case 'find_free_slots':
      return { button: `Free times of ${action.durationMinutes} minutes`, facts: [] }
  }
}

// ---- Autopilot rules ----

export const RULE_ACTION_OPTIONS: Array<{ type: AutopilotAction['type']; label: string }> = [
  { type: 'archive', label: 'Archive' },
  { type: 'markRead', label: 'Mark read' },
  { type: 'star', label: 'Star' },
  { type: 'moveToFolder', label: 'Move to folder' },
  { type: 'notify', label: 'Notify me' },
  { type: 'preDraft', label: 'Prepare a reply' },
  { type: 'trash', label: 'Move to Trash' }
]

export type RuleDraft = Pick<AutopilotRule, 'name' | 'prompt' | 'enabled' | 'conditions' | 'actions'> & { id?: string }

export function blankRuleDraft(): RuleDraft {
  return { name: '', prompt: '', enabled: true, conditions: {}, actions: [{ type: 'archive' }] }
}

function hasCondition(c: AutopilotCondition): boolean {
  return Boolean(
    c.fromContains?.trim() ||
      c.subjectContains?.trim() ||
      c.bodyContains?.trim() ||
      c.category ||
      c.bundle ||
      c.hasSignInCode ||
      c.olderThanHours ||
      c.aiPrompt?.trim()
  )
}

/** Why a rule cannot be saved as entered, or null when it can. */
export function ruleDraftError(draft: RuleDraft): string | null {
  if (!draft.name.trim()) return 'Give the rule a name.'
  if (!hasCondition(draft.conditions)) return 'Say which mail the rule is for.'
  if (draft.actions.length === 0) return 'Choose what the rule does.'
  const move = draft.actions.find((a) => a.type === 'moveToFolder')
  if (move) {
    const folder = (move.folderName || '').trim()
    if (!folder) return 'Name the folder to move mail to.'
    if (/[\\/]/.test(folder) || /^\.+$/.test(folder)) return 'Use a plain folder name, without slashes.'
  }
  return null
}

/** The rule as it is sent to be saved: text trimmed, empty conditions left out. */
export function cleanRuleDraft(draft: RuleDraft): RuleDraft {
  const text = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined)
  const c = draft.conditions
  return {
    ...draft,
    name: draft.name.trim(),
    conditions: {
      ...c,
      fromContains: text(c.fromContains),
      subjectContains: text(c.subjectContains),
      bodyContains: text(c.bodyContains),
      aiPrompt: text(c.aiPrompt)
    },
    actions: draft.actions.map((a) =>
      a.type === 'moveToFolder' ? { type: a.type, folderName: (a.folderName || '').trim() } : { type: a.type }
    )
  }
}

/** One plain sentence saying which mail a rule is for. */
export function describeRuleConditions(c: AutopilotCondition): string {
  const parts: string[] = []
  if (c.fromContains) parts.push(`from "${c.fromContains}"`)
  if (c.subjectContains) parts.push(`subject has "${c.subjectContains}"`)
  if (c.bodyContains) parts.push(`text has "${c.bodyContains}"`)
  if (c.category) parts.push(c.category === 'people' ? 'from people' : 'in updates and newsletters')
  if (c.bundle) parts.push(`sorted as ${String(c.bundle).replace(/_/g, ' ')}`)
  if (c.hasSignInCode) parts.push('has a sign-in code')
  if (c.olderThanHours) {
    parts.push(
      c.olderThanHours % 24 === 0
        ? `older than ${c.olderThanHours / 24} day${c.olderThanHours === 24 ? '' : 's'}`
        : `older than ${c.olderThanHours} hours`
    )
  }
  if (c.aiPrompt) parts.push(`AI check: ${c.aiPrompt}`)
  return parts.length > 0 ? `Mail ${parts.join(', ')}` : 'No mail yet'
}

export function describeRuleActions(actions: AutopilotAction[]): string {
  return actions
    .map((a) => {
      if (a.type === 'moveToFolder') return `Move to ${a.folderName || 'a folder'}`
      return RULE_ACTION_OPTIONS.find((o) => o.type === a.type)?.label ?? a.type
    })
    .join(', ')
}
