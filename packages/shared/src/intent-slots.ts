import type { AutopilotAction, AutopilotCondition, AutopilotRule, Folder } from './types'

export type IntentSlotKind = 'target' | 'filter' | 'action' | 'folder'
export type IntentBarMode = 'rule' | 'action'
export type IntentPillColor = 'blue' | 'green' | 'purple' | 'amber'

export interface IntentThreadLike {
  id: string
  accountId: string
  subject: string
  snippet?: string
  lastMessageAt: number
  isRead: boolean
  isStarred: boolean
  hasAttachments: boolean
  category: 'people' | 'updates'
  folderRole: Folder['role']
  folderName?: string
  signInCode?: string
  unsubscribeUrl?: string
  latestFrom: {
    name: string
    email: string
  }
}

export interface IntentFolderLike {
  id: string
  accountId: string
  name: string
  role: Folder['role']
  isHidden?: boolean
}

export type IntentTargetOption =
  | {
      id: string
      kind: 'sender_domain'
      value: string // '@domain.com'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }
  | {
      id: string
      kind: 'sender_email'
      value: string // 'exact@domain.com'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }
  | {
      id: string
      kind: 'category_updates'
      value: 'updates'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }
  | {
      id: string
      kind: 'category_people'
      value: 'people'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }
  | {
      id: string
      kind: 'has_sign_in_code'
      value: 'sign_in_code'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }
  | {
      id: string
      kind: 'has_attachments'
      value: 'has_attachments'
      label: string
      sublabel?: string
      color: IntentPillColor
      matchCount: number
    }

export type IntentFilterOption =
  | {
      id: string
      kind: 'unread'
      label: string
      color: IntentPillColor
    }
  | {
      id: string
      kind: 'has_attachments'
      label: string
      color: IntentPillColor
    }
  | {
      id: string
      kind: 'older_24h'
      label: string
      color: IntentPillColor
    }
  | {
      id: string
      kind: 'none'
      label: string
      color: IntentPillColor
    }

export type IntentActionType = 'archive' | 'moveToFolder' | 'markRead' | 'star' | 'notify' | 'preDraft'

export interface IntentActionOption {
  id: string
  type: IntentActionType
  label: string
  color: IntentPillColor
  needsFolder: boolean
}

export interface IntentFolderOption {
  id: string
  name: string
  label: string
  color: IntentPillColor
}

export interface IntentSlotCatalog {
  targets: IntentTargetOption[]
  filters: IntentFilterOption[]
  actions: IntentActionOption[]
  folders: IntentFolderOption[]
}

const GENERIC_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'fastmail.com'
])

function normalizeEmail(raw: string): string {
  return (raw || '').trim().toLowerCase()
}

function extractDomain(email: string): string | null {
  const at = email.lastIndexOf('@')
  if (at <= 0 || at === email.length - 1) return null
  return email.slice(at + 1).toLowerCase()
}

export function matchIntentThreads<T extends IntentThreadLike>(
  threads: T[],
  target: IntentTargetOption | null,
  filter: IntentFilterOption | null,
  nowMs = Date.now()
): T[] {
  const inbox = threads.filter((t) => t.folderRole === 'inbox')
  if (!target && (!filter || filter.kind === 'none')) return []

  return inbox.filter((t) => {
    if (target) {
      const fromEmail = normalizeEmail(t.latestFrom?.email || '')
      if (target.kind === 'sender_domain') {
        if (!fromEmail.endsWith(target.value.toLowerCase())) return false
      } else if (target.kind === 'sender_email') {
        if (fromEmail !== target.value.toLowerCase()) return false
      } else if (target.kind === 'category_updates') {
        if (t.category !== 'updates' && !t.unsubscribeUrl) return false
      } else if (target.kind === 'category_people') {
        if (t.category !== 'people') return false
      } else if (target.kind === 'has_sign_in_code') {
        if (!t.signInCode) return false
      } else if (target.kind === 'has_attachments') {
        if (!t.hasAttachments) return false
      }
    }

    if (filter && filter.kind !== 'none') {
      if (filter.kind === 'unread' && t.isRead) return false
      if (filter.kind === 'has_attachments' && !t.hasAttachments) return false
      if (filter.kind === 'older_24h' && nowMs - t.lastMessageAt < 24 * 3600_000) return false
    }

    return true
  })
}

export function formatIntentOutcomeLabel(
  action: IntentActionOption | null,
  folder: IntentFolderOption | null
): string {
  if (!action) return 'Matched'
  switch (action.type) {
    case 'moveToFolder':
      return `Inbox → ${folder?.name || 'Folder'}`
    case 'archive':
      return 'Inbox → Archive'
    case 'markRead':
      return '✓ Marked Read'
    case 'star':
      return '★ Starred'
    case 'notify':
      return '🔔 Desktop Notify'
    case 'preDraft':
      return '✦ Pre-draft Reply'
    default:
      return action.label
  }
}

export function buildIntentSlotCatalog(opts: {
  threads: IntentThreadLike[]
  folders?: IntentFolderLike[]
  mode: IntentBarMode
  allowMoveToFolder?: boolean
}): IntentSlotCatalog {
  const inbox = opts.threads.filter((t) => t.folderRole === 'inbox')
  const allowMove = opts.allowMoveToFolder !== false

  // Count top senders & domains from real Inbox threads
  const domainMap = new Map<string, { count: number; sampleName: string }>()
  const emailMap = new Map<string, { count: number; name: string }>()

  for (const t of inbox) {
    const email = normalizeEmail(t.latestFrom?.email || '')
    if (!email || !email.includes('@')) continue
    const name = (t.latestFrom?.name || '').trim() || email
    const domain = extractDomain(email)

    const existingEmail = emailMap.get(email)
    if (existingEmail) {
      existingEmail.count += 1
    } else {
      emailMap.set(email, { count: 1, name })
    }

    if (domain && !GENERIC_MAIL_DOMAINS.has(domain)) {
      const key = `@${domain}`
      const existingDom = domainMap.get(key)
      if (existingDom) {
        existingDom.count += 1
      } else {
        domainMap.set(key, { count: 1, sampleName: name })
      }
    }
  }

  const targets: IntentTargetOption[] = []

  // Top non-generic domains (up to 6)
  const topDomains = [...domainMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 6)
  for (const [domain, info] of topDomains) {
    targets.push({
      id: `dom:${domain}`,
      kind: 'sender_domain',
      value: domain,
      label: domain,
      sublabel: info.sampleName,
      color: 'blue',
      matchCount: info.count
    })
  }

  // Top individual people / generic-domain senders (up to 6, skipping ones already covered by a single-email domain)
  const topEmails = [...emailMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .filter(([email]) => {
      const dom = extractDomain(email)
      if (!dom) return false
      if (GENERIC_MAIL_DOMAINS.has(dom)) return true
      // Keep exact person option if there are multiple senders or if not in topDomains
      return !domainMap.has(`@${dom}`) || (domainMap.get(`@${dom}`)?.count ?? 0) > (emailMap.get(email)?.count ?? 0)
    })
    .slice(0, 6)
  for (const [email, info] of topEmails) {
    targets.push({
      id: `email:${email}`,
      kind: 'sender_email',
      value: email,
      label: info.name !== email ? info.name : email,
      sublabel: email,
      color: 'blue',
      matchCount: info.count
    })
  }

  // Built-in structural targets
  const updatesCount = inbox.filter((t) => t.category === 'updates' || Boolean(t.unsubscribeUrl)).length
  if (updatesCount > 0 || opts.mode === 'rule') {
    targets.push({
      id: 'cat:updates',
      kind: 'category_updates',
      value: 'updates',
      label: 'Newsletters & Updates',
      color: 'amber',
      matchCount: updatesCount
    })
  }

  const peopleCount = inbox.filter((t) => t.category === 'people').length
  if (peopleCount > 0 || opts.mode === 'rule') {
    targets.push({
      id: 'cat:people',
      kind: 'category_people',
      value: 'people',
      label: 'Real People',
      color: 'blue',
      matchCount: peopleCount
    })
  }

  const codeCount = inbox.filter((t) => Boolean(t.signInCode)).length
  if (codeCount > 0 || opts.mode === 'rule') {
    targets.push({
      id: 'sig:2fa',
      kind: 'has_sign_in_code',
      value: 'sign_in_code',
      label: '2FA Sign-In Codes',
      color: 'amber',
      matchCount: codeCount
    })
  }

  const attachCount = inbox.filter((t) => t.hasAttachments).length
  if (attachCount > 0 && opts.mode === 'action') {
    targets.push({
      id: 'sig:attach',
      kind: 'has_attachments',
      value: 'has_attachments',
      label: 'Has Attachments',
      color: 'amber',
      matchCount: attachCount
    })
  }

  const filters: IntentFilterOption[] = [
    { id: 'f:unread', kind: 'unread', label: 'Unread only', color: 'amber' },
    { id: 'f:attach', kind: 'has_attachments', label: 'Has attachment', color: 'amber' },
    ...(opts.mode === 'rule'
      ? [{ id: 'f:24h', kind: 'older_24h' as const, label: 'Older than 24h', color: 'amber' as const }]
      : []),
    { id: 'f:none', kind: 'none', label: 'No extra filter', color: 'amber' }
  ]

  // Deduped custom folders
  const folderNames = new Set<string>()
  const folders: IntentFolderOption[] = []
  for (const f of opts.folders || []) {
    if (f.role !== 'custom' || f.isHidden) continue
    const clean = (f.name || '').trim()
    if (!clean || folderNames.has(clean.toLowerCase())) continue
    folderNames.add(clean.toLowerCase())
    folders.push({
      id: f.id,
      name: clean,
      label: clean,
      color: 'purple'
    })
  }
  folders.sort((a, b) => a.name.localeCompare(b.name))

  const actions: IntentActionOption[] =
    opts.mode === 'rule'
      ? [
          ...(allowMove && folders.length > 0
            ? [{ id: 'a:move', type: 'moveToFolder' as const, label: 'Move to folder', color: 'green' as const, needsFolder: true }]
            : []),
          { id: 'a:archive', type: 'archive', label: 'Archive', color: 'green', needsFolder: false },
          { id: 'a:read', type: 'markRead', label: 'Mark as Read', color: 'green', needsFolder: false },
          { id: 'a:star', type: 'star', label: 'Star', color: 'green', needsFolder: false },
          { id: 'a:notify', type: 'notify', label: 'Desktop Notify', color: 'green', needsFolder: false },
          { id: 'a:predraft', type: 'preDraft', label: 'Pre-draft reply', color: 'green', needsFolder: false }
        ]
      : [
          { id: 'a:archive', type: 'archive', label: 'Archive', color: 'green', needsFolder: false },
          ...(allowMove && folders.length > 0
            ? [{ id: 'a:move', type: 'moveToFolder' as const, label: 'Move to folder', color: 'green' as const, needsFolder: true }]
            : []),
          { id: 'a:read', type: 'markRead', label: 'Mark as Read', color: 'green', needsFolder: false },
          { id: 'a:star', type: 'star', label: 'Star', color: 'green', needsFolder: false }
        ]

  return { targets, filters, actions, folders }
}

export function buildAutopilotRuleFromSlots(opts: {
  target: IntentTargetOption
  filter: IntentFilterOption | null
  action: IntentActionOption
  folder: IntentFolderOption | null
}): Omit<AutopilotRule, 'id' | 'runCount' | 'lastRunAt' | 'createdAt'> | null {
  if (opts.action.needsFolder && !opts.folder) return null

  const conditions: AutopilotCondition = {}
  if (opts.target.kind === 'sender_domain' || opts.target.kind === 'sender_email') {
    conditions.fromContains = opts.target.value
  } else if (opts.target.kind === 'category_updates') {
    conditions.category = 'updates'
  } else if (opts.target.kind === 'category_people') {
    conditions.category = 'people'
  } else if (opts.target.kind === 'has_sign_in_code') {
    conditions.hasSignInCode = true
  } else {
    return null
  }

  if (opts.filter?.kind === 'older_24h') {
    conditions.olderThanHours = 24
  }

  const actionObj: AutopilotAction =
    opts.action.type === 'moveToFolder'
      ? { type: 'moveToFolder', folderName: opts.folder!.name }
      : { type: opts.action.type }

  const filterPart = opts.filter && opts.filter.kind !== 'none' ? ` (${opts.filter.label})` : ''
  const actionPart =
    opts.action.type === 'moveToFolder' ? `Move to ${opts.folder!.name}` : opts.action.label
  const name = `${opts.target.label}${filterPart} → ${actionPart}`
  const prompt = `Whenever email matches ${opts.target.label}${filterPart}, ${actionPart}`

  return {
    name,
    prompt,
    enabled: true,
    conditions,
    actions: [actionObj],
    source: 'manual'
  }
}
