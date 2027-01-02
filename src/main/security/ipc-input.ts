import type {
  Account,
  AISettings,
  AutopilotRule,
  ComposerAttachment,
  Folder,
  MCPSettings,
  SendEmailPayload,
  VoiceProfile
} from '../../shared/types'
import { ollamaCloudModelInUse } from '../ai/provider'
import { normalizeCalDavUrl } from '../calendar/caldav-sync'
import type { MainProcessConfirmPrompt } from './calendar-confirm'

// Everything the page sends over IPC is unchecked data: TypeScript types do not exist at
// runtime. These functions are the one place that data is checked before the main
// process acts on it.

function text(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be text.`)
  return value
}

function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined || value === null ? undefined : text(value, field)
}

function textList(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be a list.`)
  return value.map((item) => text(item, field))
}

/** The stored attachment a forwarded file comes from. */
export function parseForwardOf(value: unknown): NonNullable<ComposerAttachment['forwardOf']> {
  if (typeof value !== 'object' || value === null) throw new TypeError('Forwarded file must be an object.')
  const f = value as Record<string, unknown>
  return {
    messageId: text(f.messageId, 'Forwarded message id'),
    attachmentId: text(f.attachmentId, 'Forwarded attachment id')
  }
}

function attachment(value: unknown): ComposerAttachment {
  if (typeof value !== 'object' || value === null) throw new TypeError('Attachment must be an object.')
  const a = value as Record<string, unknown>
  if (typeof a.size !== 'number' || !Number.isFinite(a.size)) throw new TypeError('Attachment size must be a number.')
  return {
    id: text(a.id, 'Attachment id'),
    filename: text(a.filename, 'Attachment filename'),
    mimeType: text(a.mimeType, 'Attachment type'),
    size: a.size,
    localPath: optionalText(a.localPath, 'Attachment path'),
    remoteMessageId: optionalText(a.remoteMessageId, 'Attachment message id'),
    remoteAttachmentId: optionalText(a.remoteAttachmentId, 'Attachment remote id'),
    ...(a.forwardOf ? { forwardOf: parseForwardOf(a.forwardOf) } : {})
  }
}

// A message to send or save. Bodies must be plain strings: the mail library treats an
// object in a body field as "read this file", which would let the page mail out any file.
export function parseSendEmailPayload(raw: unknown): SendEmailPayload {
  if (typeof raw !== 'object' || raw === null) throw new TypeError('Message must be an object.')
  const p = raw as Record<string, unknown>
  if (p.scheduleAt !== undefined && (typeof p.scheduleAt !== 'number' || !Number.isFinite(p.scheduleAt))) {
    throw new TypeError('Schedule time must be a number.')
  }
  return {
    accountId: text(p.accountId, 'Account'),
    to: textList(p.to ?? [], 'To'),
    cc: p.cc === undefined ? undefined : textList(p.cc, 'Cc'),
    bcc: p.bcc === undefined ? undefined : textList(p.bcc, 'Bcc'),
    subject: text(p.subject ?? '', 'Subject'),
    bodyHtml: text(p.bodyHtml ?? '', 'Message body'),
    bodyText: text(p.bodyText ?? '', 'Message text'),
    replyToMessageId: optionalText(p.replyToMessageId, 'Reply reference'),
    threadId: optionalText(p.threadId, 'Thread'),
    draftThreadId: optionalText(p.draftThreadId, 'Draft thread'),
    draftRemoteId: optionalText(p.draftRemoteId, 'Draft id'),
    attachments: p.attachments === undefined ? undefined : (p.attachments as unknown[]).map(attachment),
    scheduleAt: p.scheduleAt as number | undefined,
    schedulingHoldBatchIds:
      p.schedulingHoldBatchIds === undefined
        ? undefined
        : textList(p.schedulingHoldBatchIds, 'Scheduling hold batches').slice(0, 20)
  }
}

function hostOf(url: string | undefined): string {
  const normalized = normalizeCalDavUrl(url)
  return normalized && URL.canParse(normalized) ? new URL(normalized).host.toLowerCase() : (url || '').trim().toLowerCase()
}

// Servers that would start receiving this account's saved password if the update were
// applied: a different mail or calendar host, or encryption switched off.
export function newCredentialDestinations(prev: Account, next: Account): string[] {
  const changes: string[] = []
  const hostChanged = (a: string | undefined, b: string | undefined): boolean =>
    Boolean(b) && (a || '').trim().toLowerCase() !== (b || '').trim().toLowerCase()
  if (hostChanged(prev.imapHost, next.imapHost)) changes.push(`incoming mail server ${next.imapHost}`)
  if (hostChanged(prev.smtpHost, next.smtpHost)) changes.push(`outgoing mail server ${next.smtpHost}`)
  if (next.caldavUrl && hostOf(prev.caldavUrl) !== hostOf(next.caldavUrl)) {
    changes.push(`calendar server ${hostOf(next.caldavUrl)}`)
  }
  if (prev.imapSecure !== false && next.imapSecure === false && next.imapPort !== prev.imapPort) {
    changes.push(`incoming mail on port ${next.imapPort} without required encryption`)
  }
  if (prev.smtpSecure !== false && next.smtpSecure === false && next.smtpPort !== prev.smtpPort) {
    changes.push(`outgoing mail on port ${next.smtpPort} without required encryption`)
  }
  return changes
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const AI_URL_FIELDS = ['localOpenAiUrl', 'ollamaUrl', 'lmStudioUrl'] as const

// AI server addresses in the new settings that point somewhere other than this computer
// and were not already in use. Email content is sent to these.
export function newRemoteAiHosts(prev: AISettings, next: AISettings): string[] {
  if (typeof next !== 'object' || next === null) {
    throw new TypeError('AI settings must be an object.')
  }
  const hosts: string[] = []
  for (const field of AI_URL_FIELDS) {
    const url = (next[field] || '').trim()
    if (!url || url === (prev?.[field] || '').trim()) continue
    // new URL() also reads "http:/host", which the request would send to a host named "http"
    if (!/^https?:\/\/[^/\\]/i.test(url) || !URL.canParse(url)) {
      throw new TypeError(`AI server address must be an http or https URL: ${url.slice(0, 80)}`)
    }
    const parsed = new URL(url)
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) hosts.push(parsed.host)
  }
  return hosts
}

const CLOUD_AI_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic (api.anthropic.com)',
  gemini: 'Google Gemini (generativelanguage.googleapis.com)',
  openai: 'OpenAI (api.openai.com)',
  grok: 'xAI Grok (api.x.ai)',
  'claude-cli': 'Claude CLI (Anthropic)',
  'codex-cli': 'Codex CLI (OpenAI)',
  'antigravity-cli': 'Antigravity CLI (Google)'
}

const CLOUD_DECISION_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  jev: 'Jev Decision AI (api.typesafe.ai)',
  'openrouter-jev': 'OpenRouter Decision AI (openrouter.ai)',
  'gemini-decisions': 'Google Gemini Decision AI (generativelanguage.googleapis.com)',
  'openai-decisions': 'OpenAI Decision AI (api.openai.com)'
}

const AI_PROVIDERS = new Set(['unconfigured', 'local-openai', 'ollama', 'lmstudio', ...Object.keys(CLOUD_AI_PROVIDER_LABELS)])
const DECISION_PROVIDERS = new Set(['auto', 'local-fast', 'off', ...Object.keys(CLOUD_DECISION_PROVIDER_LABELS)])

// Only providers this app knows: any other name would pass the checks below without a question
export function cleanAiSettings(next: AISettings, prev: AISettings): AISettings {
  if (typeof next !== 'object' || next === null) throw new TypeError('AI settings must be an object.')
  const check = (known: ReadonlySet<string>, name: string | undefined, saved: string | undefined): void => {
    if (name && name !== saved && !known.has(name)) throw new TypeError(`Unknown AI provider: ${String(name).slice(0, 40)}`)
  }
  check(AI_PROVIDERS, next.provider, prev?.provider)
  check(AI_PROVIDERS, next.backgroundProvider, prev?.backgroundProvider)
  check(DECISION_PROVIDERS, next.decision?.provider, prev?.decision?.provider)
  return next
}

// Cloud AI providers newly selected for interactive AI, background failover AI, or Decision AI.
export function newCloudAiProviders(prev: AISettings, next: AISettings): string[] {
  if (typeof next !== 'object' || next === null) {
    throw new TypeError('AI settings must be an object.')
  }
  const destinations: string[] = []
  const addUnique = (label: string): void => {
    if (!destinations.includes(label)) destinations.push(label)
  }

  if (next.provider && next.provider !== prev?.provider) {
    const label = CLOUD_AI_PROVIDER_LABELS[next.provider]
    if (label) addUnique(label)
  }

  // codex-cli and antigravity-cli are stripped from backgroundProvider before saving
  const nextBg =
    next.backgroundProvider &&
    next.backgroundProvider !== ('codex-cli' as string) &&
    next.backgroundProvider !== ('antigravity-cli' as string)
      ? next.backgroundProvider
      : undefined
  if (nextBg && nextBg !== prev?.backgroundProvider) {
    const label = CLOUD_AI_PROVIDER_LABELS[nextBg]
    if (label) addUnique(`${label} (background AI)`)
  }

  // Ollama's own cloud models look local (same server address) but are not
  const ollamaCloud = ollamaCloudModelInUse(next)
  if (ollamaCloud && ollamaCloud !== prev?.ollamaCloudApproved) {
    addUnique(`Ollama's cloud service (${ollamaCloud})`)
  }

  const nextDec = next.decision?.provider
  const prevDec = prev?.decision?.provider
  const prevDecEnabled = prev?.decision?.enabled !== false
  const nextDecEnabled = next.decision?.enabled !== false
  if (nextDec && CLOUD_DECISION_PROVIDER_LABELS[nextDec]) {
    if (nextDec !== prevDec || (!prevDecEnabled && nextDecEnabled)) {
      addUnique(CLOUD_DECISION_PROVIDER_LABELS[nextDec])
    }
  }

  return destinations
}

function parseMcpStringList(raw: unknown, field: string): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new TypeError(`MCP ${field} must be a list.`)
  return raw.map((item) => text(item, `MCP ${field}`).trim()).filter(Boolean)
}

// Privacy relaxations in Settings › MCP that expose more mail or calendar data to local agents.
export function widenedMcpVisibility(
  prev: MCPSettings,
  next: MCPSettings,
  accountEmailsById?: ReadonlyMap<string, string>
): string[] {
  if (typeof next !== 'object' || next === null) {
    throw new TypeError('MCP settings must be an object.')
  }
  const changes: string[] = []

  if (!prev?.enabled && Boolean(next.enabled)) {
    changes.push('enabling local AI agent (MCP) access')
  }

  const prevAccounts = (prev?.hiddenAccountIds || []).map((s) => String(s).trim()).filter(Boolean)
  const nextAccounts = new Set(parseMcpStringList(next.hiddenAccountIds, 'hiddenAccountIds'))
  const unhiddenAccounts = Array.from(new Set(prevAccounts.filter((id) => !nextAccounts.has(id))))
  if (unhiddenAccounts.length > 0) {
    const labels = unhiddenAccounts.map((id) => accountEmailsById?.get(id) || id).slice(0, 5)
    changes.push(
      `sharing ${unhiddenAccounts.length === 1 ? 'account' : 'accounts'} ${labels.join(', ')}${
        unhiddenAccounts.length > 5 ? ` (+${unhiddenAccounts.length - 5} more)` : ''
      }`
    )
  }

  const prevFolders = (prev?.hiddenFolders || []).map((s) => String(s).trim()).filter(Boolean)
  const nextFolders = new Set(parseMcpStringList(next.hiddenFolders, 'hiddenFolders').map((s) => s.toLowerCase()))
  const unhiddenFolders = Array.from(
    new Map(prevFolders.filter((f) => !nextFolders.has(f.toLowerCase())).map((f) => [f.toLowerCase(), f])).values()
  )
  if (unhiddenFolders.length > 0) {
    changes.push(
      `unhiding ${unhiddenFolders.length === 1 ? 'folder' : 'folders'} ${unhiddenFolders.slice(0, 5).join(', ')}${
        unhiddenFolders.length > 5 ? ` (+${unhiddenFolders.length - 5} more)` : ''
      }`
    )
  }

  const prevSenders = (prev?.hiddenSenders || []).map((s) => String(s).trim()).filter(Boolean)
  const nextSenders = new Set(parseMcpStringList(next.hiddenSenders, 'hiddenSenders').map((s) => s.toLowerCase()))
  const unhiddenSenders = Array.from(
    new Map(prevSenders.filter((s) => !nextSenders.has(s.toLowerCase())).map((s) => [s.toLowerCase(), s])).values()
  )
  if (unhiddenSenders.length > 0) {
    changes.push(
      `unhiding ${unhiddenSenders.length === 1 ? 'sender' : 'senders'} ${unhiddenSenders.slice(0, 5).join(', ')}${
        unhiddenSenders.length > 5 ? ` (+${unhiddenSenders.length - 5} more)` : ''
      }`
    )
  }

  return changes
}

export function buildCrossAccountMovePrompt(opts: {
  sourceEmails: string[]
  targetAccount: Pick<Account, 'email' | 'name'>
  targetFolderRole: Folder['role']
  targetFolderName?: string
  threadCount: number
  firstSubject?: string
}): MainProcessConfirmPrompt | null {
  const uniqueSources = Array.from(new Set(opts.sourceEmails.map((s) => s.trim()).filter(Boolean)))
  if (opts.threadCount <= 0 || uniqueSources.length === 0) return null

  const folderLabel =
    opts.targetFolderName?.trim() ||
    opts.targetFolderRole.charAt(0).toUpperCase() + opts.targetFolderRole.slice(1)
  const convLabel =
    opts.threadCount === 1 ? 'this conversation' : `${opts.threadCount} conversations`
  const subjectPreview = opts.firstSubject?.trim()
    ? `"${opts.firstSubject.trim().slice(0, 80)}"${opts.threadCount > 1 ? ` and ${opts.threadCount - 1} more ` : ' '}`
    : ''

  return {
    message: `Move ${convLabel} to ${opts.targetAccount.email}?`,
    detail: `${subjectPreview}will be uploaded from ${uniqueSources.join(', ')} to ${opts.targetAccount.email} (${folderLabel}) and moved to Trash in the original ${uniqueSources.length === 1 ? 'account' : 'accounts'}.`,
    confirmLabel: 'Move to account'
  }
}

export function buildAutopilotRuleDeletePrompt(rule: Pick<AutopilotRule, 'name'>): MainProcessConfirmPrompt {
  const name = (rule.name || 'Untitled rule').trim().slice(0, 80)
  return {
    message: `Delete the Autopilot rule "${name}"?`,
    detail:
      'This permanently removes the rule from EveryBox so future incoming mail will no longer trigger it. Past actions already taken are not undone.',
    confirmLabel: 'Delete rule'
  }
}

export function buildVoiceProfileDeletePrompt(profile: Pick<VoiceProfile, 'name'>): MainProcessConfirmPrompt {
  const name = (profile.name || 'Untitled').trim().slice(0, 80)
  return {
    message: `Delete the "${name}" voice profile?`,
    detail: 'This permanently removes the learned writing style and custom voice notes from EveryBox.',
    confirmLabel: 'Delete voice profile'
  }
}

// Fixed safe document, media, and archive extensions eligible for OS file-icon probing.
// Executables, shortcuts, installers, scripts, icon/cursor resources, macro docs, and HTML/SVG
// never invoke Windows SHGetFileInfo and always render bundled icons instead.
export const SAFE_FILE_ICON_EXTENSIONS: ReadonlySet<string> = new Set([
  // Documents & structured data
  '.pdf',
  '.txt',
  '.md',
  '.csv',
  '.rtf',
  '.doc',
  '.docx',
  '.odt',
  '.xls',
  '.xlsx',
  '.ods',
  '.ppt',
  '.pptx',
  '.odp',
  '.ics',
  '.vcf',
  '.eml',
  '.json',
  '.xml',
  // Images (excluding .ico/.cur/.ani/.svg which invoke per-file parsers or shell handlers)
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.avif',
  // Audio
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  // Video
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.avi',
  '.mkv',
  // Archives
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.tgz'
])

export const MAX_FILE_ICON_CACHE_ENTRIES = 64

export function normalizeSafeFileIconExtension(rawExt: unknown): string | null {
  if (typeof rawExt !== 'string') return null
  const ext = rawExt.trim().toLowerCase()
  return SAFE_FILE_ICON_EXTENSIONS.has(ext) ? ext : null
}

export class FileIconLruCache {
  private readonly map = new Map<string, string | null>()
  private readonly maxEntries: number

  constructor(maxEntries = MAX_FILE_ICON_CACHE_ENTRIES) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries))
  }

  get size(): number {
    return this.map.size
  }

  keys(): string[] {
    return Array.from(this.map.keys())
  }

  get(ext: string): string | null | undefined {
    if (!this.map.has(ext)) return undefined
    const value = this.map.get(ext) ?? null
    this.map.delete(ext)
    this.map.set(ext, value)
    return value
  }

  set(ext: string, value: string | null): void {
    if (this.map.has(ext)) {
      this.map.delete(ext)
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) {
        this.map.delete(oldest)
      }
    }
    this.map.set(ext, value)
  }

  clear(): void {
    this.map.clear()
  }
}
