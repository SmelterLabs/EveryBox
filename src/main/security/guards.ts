import { win32 } from 'path'
import type { AutopilotAction, AutopilotCondition, AutopilotRule } from '../../shared/types'

// Checks for values the page sends to main-process handlers. Each runs once where the
// value comes in; the handler then just uses the result.

// Windows PowerShell by absolute path, so a powershell.exe planted earlier on PATH or in
// the working folder is never started instead.
export const POWERSHELL_EXE = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
export const REG_EXE = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\reg.exe`
export const WHERE_EXE = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\where.exe`
export const TASKKILL_EXE = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\taskkill.exe`

// Picks the AI command-line tool to start from `where.exe` output. where.exe lists the working
// folder first, so a copy there or in the app's own folder (a file downloaded next to a
// portable build) is skipped. A real .exe wins over an npm .cmd launcher.
export function pickCliCandidate(whereOutput: string, ignoredDirs: string[]): { executable: string; isCmdShim: boolean } | undefined {
  const folder = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase()
  const ignored = ignoredDirs.map(folder)
  const candidates = whereOutput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((c) => c && !ignored.includes(folder(win32.dirname(c))))
  const exe = candidates.find((c) => /\.exe$/i.test(c))
  if (exe) return { executable: exe, isCmdShim: false }
  const shim = candidates.find((c) => /\.(cmd|bat)$/i.test(c))
  return shim ? { executable: shim, isCmdShim: true } : undefined
}

// "Detect local AI" may only probe this computer or an address already saved in Settings,
// so the page cannot use it to reach other machines on the network.
export function localAiDetectUrl(raw: unknown, savedUrls: (string | undefined)[]): string | undefined {
  const parse = (s: string): URL | undefined => {
    const t = s.trim()
    const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`
    return t && URL.canParse(withProto) ? new URL(withProto) : undefined
  }
  const url = typeof raw === 'string' ? parse(raw) : undefined
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
  const saved = savedUrls.some((s) => s && parse(s)?.origin === url.origin)
  return loopback || saved ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : undefined
}

export function isGmailHost(host: string): boolean {
  return /^imap\.(?:gmail|googlemail)\.com$/i.test(host.trim())
}

// A failed mail server test reports only the kind of failure, never the raw socket error
// or server banner, so the page cannot use it to read other services. `server` is the name as the
// person entered it, so that with two servers on the form they see which one to correct.
export function connectionFailureMessage(raw: string | undefined, imapHost = '', server = imapHost): string {
  const e = raw || ''
  const the = server.trim() ? `The server ${server.trim()}` : 'The server'
  if (/ECONNREFUSED/i.test(e)) return `${the} refused the connection. Check its name and port.`
  if (/ENOTFOUND|EAI_AGAIN/i.test(e)) {
    return `${the} could not be found. Check the spelling, or ask your mail provider for the right name.`
  }
  if (/timed? ?out|ETIMEDOUT/i.test(e)) return `${the} did not answer in time.`
  if (/certificate|self[- ]signed|\btls\b|\bssl\b/i.test(e)) return `The certificate of ${the.replace('The', 'the')} is not trusted.`
  if (/auth|credential|login|password/i.test(e)) {
    return isGmailHost(imapHost)
      ? 'Google did not accept this password. Your normal Gmail password does not work here: create an App Password in your Google Account and enter that instead.'
      : 'The email address or password was not accepted.'
  }
  return 'Could not connect to the mail server.'
}

const ACTION_TYPES: AutopilotAction['type'][] = ['archive', 'trash', 'markRead', 'star', 'moveToFolder', 'notify', 'preDraft']
const VALID_BUNDLES = new Set([
  'action',
  'waiting',
  'fyi',
  'finance',
  'shipping',
  'newsletter',
  'promo',
  'cold_outreach',
  'security'
])

// A rule needs at least one condition (an empty one would act on every message) and any
// folder it names must be a plain folder name.
export function parseAutopilotRule(raw: unknown): AutopilotRule {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const c = (r.conditions && typeof r.conditions === 'object' ? r.conditions : {}) as Record<string, unknown>
  const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.slice(0, max) : undefined)
  const conditions: AutopilotCondition = {
    fromContains: text(c.fromContains, 500),
    subjectContains: text(c.subjectContains, 500),
    bodyContains: text(c.bodyContains, 500),
    category: c.category === 'people' || c.category === 'updates' ? c.category : undefined,
    bundle:
      typeof c.bundle === 'string' && VALID_BUNDLES.has(c.bundle)
        ? (c.bundle as AutopilotCondition['bundle'])
        : undefined,
    hasSignInCode: c.hasSignInCode === true ? true : undefined,
    olderThanHours:
      typeof c.olderThanHours === 'number' && Number.isFinite(c.olderThanHours) && c.olderThanHours > 0 ? c.olderThanHours : undefined,
    aiPrompt: text(c.aiPrompt, 2000)
  }
  if (Object.values(conditions).every((v) => v === undefined)) throw new Error('A rule needs at least one condition.')
  if (!Array.isArray(r.actions) || r.actions.length === 0 || r.actions.length > 10) throw new Error('A rule needs an action.')
  const actions = r.actions.map((raw): AutopilotAction => {
    const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const type = ACTION_TYPES.find((t) => t === a.type)
    if (!type) throw new Error('Unknown rule action.')
    if (a.folderName === undefined && type !== 'moveToFolder') return { type }
    if (typeof a.folderName !== 'string' || !/^[^\\/\u0000-\u001f\u007f]{1,200}$/.test(a.folderName) || /^\.+$/.test(a.folderName)) {
      throw new Error('A rule folder must be a plain folder name.')
    }
    return { type, folderName: a.folderName }
  })
  return {
    id: typeof r.id === 'string' ? r.id : '',
    name: text(r.name, 200) || 'Rule',
    prompt: typeof r.prompt === 'string' ? r.prompt.slice(0, 2000) : '',
    enabled: r.enabled !== false,
    conditions,
    actions,
    runCount: typeof r.runCount === 'number' ? r.runCount : 0,
    lastRunAt: typeof r.lastRunAt === 'number' ? r.lastRunAt : null,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
    source: r.source === 'learned' ? 'learned' : 'manual'
  }
}
