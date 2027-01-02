import { getRandomBytes } from 'expo-crypto'
import { cancelPost, getSecret, postJson, setSecret } from '../../modules/everybox-mail-native/src'
import {
  COMPANION_MAX_KNOWN_MESSAGE_HASHES,
  agreePairing,
  hashCompanionMessageId,
  newPairingKeys,
  openCompanionReply,
  openPairingAnswer,
  pairingCommitment,
  sealCompanionRequest
} from '@everybox/shared/companion'
import {
  parseSchedulingHoldBatches,
  parseSenderRules,
  type AssistantHistoryTurn,
  type AssistantResponse,
  type AutopilotRule,
  type ConfirmSchedulingHoldPayload,
  type ConfirmSchedulingHoldResult,
  type CreateSchedulingHoldBatchPayload,
  type CreateSchedulingHoldsResult,
  type ReleaseSchedulingHoldsResult,
  type Reminder,
  type SchedulingHoldBatch,
  type SenderRule,
  type SubscriptionGroup,
  type Workspace
} from '@everybox/shared'
import { meetingLink } from '../data/calendarLogic'
import { httpsUrlOnly } from '../data/workflowLogic'
import type { GmailNormalizedMessage } from './gmailRest'
import type { StoredAccount, StoredCalendarEventRow } from '../db/mobileDatabase'
import type { MobileFolder, MobileFolderRole, MobileImplicitEvent, MobileInvite } from '../data/demoData'

export interface CompanionDesktopAccount {
  id: string
  provider: string
  name: string
  email: string
  color: string
  icon: string
  calendarEnabled: boolean
}

/** What a phone keeps per companion account: its device id and key, and which desktop issued them. */
export interface CompanionCredentials {
  deviceId: string
  key: string
  desktopId: string
}

export function companionSecretKey(accountId: string): string {
  return `companion_token:${accountId}`
}

const lastWorkingUrlByList = new Map<string, string>()
const lastVerifiedAtByUrl = new Map<string, number>()
const inFlightProbeByKey = new Map<string, Promise<void>>()

// Happy Eyeballs stagger between preferred and fallback URLs on idempotent calls
export const HAPPY_EYEBALLS_STAGGER_MS = 300
// A URL verified within this window is trusted directly without an extra /accounts probe
const RECENTLY_VERIFIED_URL_MS = 30_000

/** Resets cached working URLs and refused-key timers (for unit tests). */
export function resetBridgeUrlCacheForTesting(): void {
  lastWorkingUrlByList.clear()
  lastVerifiedAtByUrl.clear()
  inFlightProbeByKey.clear()
  refusedKeys.clear()
}

// A computer that no longer knows this phone's key takes only a few requests under it a minute, and pairing
// again needs those. So a key that an address turned away rests there, for every account that shares it.
const REFUSED_KEY_REST_MS = 60_000
const refusedKeys = new Map<string, number>()

// Far above any real reply; what an unknown host at the address may make this device hold in memory
const BRIDGE_REPLY_MAX_BYTES = 64 * 1024 * 1024
// Longer than the two minutes the person has to compare the codes on the desktop
const PAIRING_WAIT_MS = 130_000
const BRIDGE_REFUSED =
  'The computer at that address did not answer as your paired EveryBox Desktop. If you unpaired this phone, pair it again.'
const LINK_USED =
  'EveryBox Desktop did not accept this pairing link. A link works once and for five minutes: make a new QR code on your computer.'
const PAIRING_STOPPED = 'Pairing was stopped.'
const UPDATE_DESKTOP = 'Update EveryBox on your computer, then pair this phone again.'
const BRIDGE_UNREACHABLE =
  'Could not reach EveryBox Desktop. Make sure your PC is awake and on the same Wi-Fi (or VPN).'

type BridgeCallOpts = {
  /** For a request the desktop needs a while to answer, such as a question for its AI */
  slowAnswerMs?: number
  /** For a request that must not be carried out twice: once an address took it, no other is tried */
  once?: boolean
  /** Opt-in Happy Eyeballs racing across multiple addresses for lightweight, side-effect-free reads */
  idempotent?: boolean
  /** Safe read that should never be raced in parallel across live addresses, but may retry on another URL if the single target fails */
  retryFallback?: boolean
  /** Asks even while the key rests: whether the computer still knows it is the question */
  evenIfRefused?: boolean
  /** Ends the request when the person walks away from it: the desktop sees the phone hang up */
  signal?: AbortSignal
}

type BridgeAttemptOutcome =
  | { kind: 'ok'; base: string; body: Record<string, unknown> }
  | { kind: 'auth_error'; base: string; err: Error }
  | { kind: 'fail'; base: string; err: Error; connected: boolean; priority: number }

async function sendBridgeToSingleUrl(
  base: string,
  cacheKey: string,
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  opts: BridgeCallOpts | undefined,
  patient: boolean,
  inFlightNonces: Set<string>,
  isCancelled: () => boolean
): Promise<BridgeAttemptOutcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (isCancelled() || opts?.signal?.aborted) {
      return { kind: 'fail', base, err: new Error(PAIRING_STOPPED), connected: false, priority: 0 }
    }
    const envelope = sealCompanionRequest(secret, deviceId, path, body, Date.now(), getRandomBytes)
    inFlightNonces.add(envelope.n)
    const hangUp = (): void => void cancelPost(envelope.n)
    opts?.signal?.addEventListener('abort', hangUp)
    const answer = await postJson(
      `${base}/api/companion`,
      JSON.stringify(envelope),
      patient ? 10_000 : 2_500,
      Math.max(15_000, opts?.slowAnswerMs ?? 0),
      BRIDGE_REPLY_MAX_BYTES,
      envelope.n
    ).finally(() => {
      inFlightNonces.delete(envelope.n)
      opts?.signal?.removeEventListener('abort', hangUp)
    })
    if (isCancelled()) {
      return { kind: 'fail', base, err: new Error(PAIRING_STOPPED), connected: answer.connected, priority: 0 }
    }
    const reply = openCompanionReply(secret, envelope.n, parseJson(answer.body))
    if (!reply) {
      if (answer.status === 0) {
        if (opts?.signal?.aborted) {
          return { kind: 'fail', base, err: new Error(PAIRING_STOPPED), connected: answer.connected, priority: 3 }
        }
        if (answer.connected && opts?.once) {
          return {
            kind: 'auth_error',
            base,
            err: new Error('EveryBox Desktop took the request but did not confirm it in time.')
          }
        }
        return { kind: 'fail', base, err: new Error(BRIDGE_UNREACHABLE), connected: answer.connected, priority: 1 }
      }
      if (answer.status === 429 || answer.status === 503) {
        const err = Object.assign(
          new Error(
            answer.status === 429
              ? 'Too many attempts. Try again in a minute.'
              : 'EveryBox Desktop is temporarily unavailable. Retrying…'
          ),
          { status: answer.status, retryable: true, ...(answer.status === 429 ? { retryAfterMs: 60_000 } : {}) }
        )
        return { kind: 'fail', base, err, connected: true, priority: 2 }
      }
      const err = new Error(answer.status === 401 && !deviceId ? LINK_USED : BRIDGE_REFUSED)
      if (answer.status === 401 && deviceId) refusedKeys.set(`${deviceId} ${base}`, Date.now())
      return { kind: 'fail', base, err, connected: true, priority: 2 }
    }
    lastWorkingUrlByList.set(cacheKey, base)
    lastVerifiedAtByUrl.set(base, Date.now())
    refusedKeys.delete(`${deviceId} ${base}`)
    if (reply.status !== 200 || reply.body.ok === false) {
      const isRestartRetry =
        attempt === 0 &&
        (reply.body.code === 'bridge_restarted' || (reply.status === 503 && reply.body.retryable === true))
      if (isRestartRetry) {
        continue
      }
      const err = new Error(
        typeof reply.body.error === 'string' ? reply.body.error : `Desktop companion ${reply.status}`
      ) as Error & { status?: number; code?: string; retryable?: boolean; retryAfterMs?: number }
      err.status = reply.status
      if (typeof reply.body.code === 'string') err.code = reply.body.code
      if (typeof reply.body.retryable === 'boolean') err.retryable = reply.body.retryable
      if (typeof reply.body.retryAfterMs === 'number' && Number.isFinite(reply.body.retryAfterMs) && reply.body.retryAfterMs > 0) {
        err.retryAfterMs = reply.body.retryAfterMs
      }
      return { kind: 'auth_error', base, err }
    }
    return { kind: 'ok', base, body: reply.body }
  }
  return { kind: 'fail', base, err: new Error(BRIDGE_UNREACHABLE), connected: false, priority: 1 }
}

/**
 * Races multiple candidate URLs with a 300 ms Happy Eyeballs stagger for idempotent requests.
 * Cancels all losing in-flight posts immediately via `cancelPost(nonce)` once an authenticated
 * reply opens, and updates `lastWorkingUrlByList` so concurrent/subsequent calls use the winner.
 */
function raceBridgeUrls(
  ordered: string[],
  cacheKey: string,
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  opts: BridgeCallOpts | undefined
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const inFlightNonces = new Set<string>()
    let settled = false
    let nextIdx = 0
    let finishedCount = 0
    let staggerTimer: ReturnType<typeof setTimeout> | null = null
    let bestErr: Error = new Error(BRIDGE_UNREACHABLE)
    let bestErrPriority = 0

    const cancelAllOthers = (): void => {
      if (staggerTimer) {
        clearTimeout(staggerTimer)
        staggerTimer = null
      }
      for (const nonce of inFlightNonces) {
        void cancelPost(nonce)
      }
      inFlightNonces.clear()
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cancelAllOthers()
      reject(new Error(PAIRING_STOPPED))
    }
    opts?.signal?.addEventListener('abort', onAbort)

    const cleanup = (): void => {
      opts?.signal?.removeEventListener('abort', onAbort)
      cancelAllOthers()
    }

    const scheduleNext = (): void => {
      if (settled || nextIdx >= ordered.length || staggerTimer) return
      staggerTimer = setTimeout(() => {
        staggerTimer = null
        launchNext()
      }, HAPPY_EYEBALLS_STAGGER_MS)
    }

    const launchNext = (): void => {
      if (settled || nextIdx >= ordered.length) return
      const idx = nextIdx++
      const base = ordered[idx]
      const patient = idx === ordered.length - 1 || idx === 0
      if (nextIdx < ordered.length) scheduleNext()

      void sendBridgeToSingleUrl(
        base,
        cacheKey,
        secret,
        deviceId,
        path,
        body,
        opts,
        patient,
        inFlightNonces,
        () => settled
      ).then((outcome) => {
        if (settled) return
        if (outcome.kind === 'ok') {
          settled = true
          cleanup()
          resolve(outcome.body)
          return
        }
        if (outcome.kind === 'auth_error') {
          settled = true
          cleanup()
          reject(outcome.err)
          return
        }
        if (outcome.priority >= bestErrPriority) {
          bestErrPriority = outcome.priority
          bestErr = outcome.err
        }
        finishedCount += 1
        if (finishedCount >= ordered.length) {
          settled = true
          cleanup()
          reject(bestErr)
          return
        }
        // Current URL failed early before the 300 ms stagger elapsed: start the next candidate right away
        if (nextIdx < ordered.length) {
          if (staggerTimer) {
            clearTimeout(staggerTimer)
            staggerTimer = null
          }
          launchNext()
        }
      })
    }

    launchNext()
  })
}

/**
 * Deduplicated lightweight `/accounts` probe across candidate URLs so concurrent calls sharing the
 * same desktop URL list run at most one Happy Eyeballs race and route all actual requests to the
 * single winning URL.
 */
function probeWorkingBridgeUrl(
  candidates: string[],
  cacheKey: string,
  secret: string,
  deviceId: string,
  opts: BridgeCallOpts | undefined
): Promise<void> {
  const probeKey = `${deviceId}|${cacheKey}|${candidates.join(',')}`
  // Don't coalesce caller-abortable probes with non-abortable ones
  if (!opts?.signal) {
    const existing = inFlightProbeByKey.get(probeKey)
    if (existing) return existing
  }
  const run = raceBridgeUrls(candidates, cacheKey, secret, deviceId, '/accounts', {}, {
    evenIfRefused: opts?.evenIfRefused,
    signal: opts?.signal
  }).then(() => undefined)
  if (!opts?.signal) {
    inFlightProbeByKey.set(probeKey, run)
    const clear = (): void => {
      if (inFlightProbeByKey.get(probeKey) === run) inFlightProbeByKey.delete(probeKey)
    }
    run.then(clear, clear)
  }
  return run
}

/**
 * Sends one sealed request to the paired desktop. Only lightweight reads explicitly marked
 * `idempotent: true` race multiple addresses with the 300 ms Happy Eyeballs stagger; every other
 * authenticated multi-URL call (all mutations, AI calls, uploads, and heavy sync/attachment reads)
 * selects a single live URL via a lightweight `/accounts` probe when needed and sends the request
 * solely to that address so a slow response never executes twice on two reachable addresses.
 * An answer that does not open under `secret` (another host on that address, an error page, plain
 * JSON) counts as an unreachable address: the next one is tried, the host is never remembered, and
 * nothing it wrote is shown or acted on, only its status code.
 */
async function callBridge(
  rawUrls: string,
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  opts?: BridgeCallOpts
): Promise<Record<string, unknown>> {
  // Addresses were checked when the pairing link was read; only that list is ever stored
  const urls = rawUrls.split(',').filter(Boolean)
  if (urls.length === 0) {
    throw new Error('No Desktop Companion URL configured.')
  }
  if (opts?.signal?.aborted) throw new Error(PAIRING_STOPPED)
  const cacheKey = urls.join(',')
  const isResting = (base: string): boolean =>
    !opts?.evenIfRefused && Math.abs(Date.now() - (refusedKeys.get(`${deviceId} ${base}`) ?? 0)) < REFUSED_KEY_REST_MS
  const getOrdered = (): string[] => {
    const preferred = lastWorkingUrlByList.get(cacheKey)
    return (
      preferred && urls.includes(preferred)
        ? [preferred, ...urls.filter((u) => u !== preferred)]
        : urls
    ).filter((base) => !isResting(base))
  }

  let ordered = getOrdered()
  if (ordered.length === 0) {
    throw new Error(BRIDGE_REFUSED)
  }

  // Opt-in Happy Eyeballs race ONLY for lightweight, side-effect-free reads (`idempotent: true`)
  if (opts?.idempotent === true && !opts?.once && ordered.length > 1) {
    return raceBridgeUrls(ordered, cacheKey, secret, deviceId, path, body, opts)
  }

  // All other authenticated multi-URL calls (mutations, uploads, AI, and heavy reads):
  // never send the request in parallel to two URLs. Probe `/accounts` first when the preferred URL
  // has not been verified recently, then send solely to the single winner.
  if (deviceId && ordered.length > 1) {
    const preferred = lastWorkingUrlByList.get(cacheKey)
    const recentlyVerified =
      Boolean(preferred) &&
      ordered.includes(preferred!) &&
      Date.now() - (lastVerifiedAtByUrl.get(preferred!) ?? 0) < RECENTLY_VERIFIED_URL_MS

    if (!recentlyVerified) {
      await probeWorkingBridgeUrl(ordered, cacheKey, secret, deviceId, opts)
      ordered = getOrdered()
    }
    const targetUrl = ordered[0]
    const nonces = new Set<string>()
    const outcome = await sendBridgeToSingleUrl(
      targetUrl,
      cacheKey,
      secret,
      deviceId,
      path,
      body,
      opts,
      true,
      nonces,
      () => false
    )
    if (outcome.kind === 'ok') return outcome.body
    if (outcome.kind === 'auth_error') throw outcome.err
    // Only fall back to another URL if nothing reached the desktop (`!outcome.connected`), OR this
    // is an explicitly retry-safe read (`retryFallback: true` without `once: true`).
    const mayRetryAlternate =
      !outcome.connected || (opts?.retryFallback === true && !opts?.once)
    if (mayRetryAlternate) {
      lastVerifiedAtByUrl.delete(targetUrl)
      const alternates = ordered.filter((u) => u !== targetUrl)
      if (alternates.length > 0) {
        await probeWorkingBridgeUrl(alternates, cacheKey, secret, deviceId, opts)
        const winner = lastWorkingUrlByList.get(cacheKey)
        if (winner && winner !== targetUrl) {
          const retryNonces = new Set<string>()
          const retryOutcome = await sendBridgeToSingleUrl(
            winner,
            cacheKey,
            secret,
            deviceId,
            path,
            body,
            opts,
            true,
            retryNonces,
            () => false
          )
          if (retryOutcome.kind === 'ok') return retryOutcome.body
          throw retryOutcome.err
        }
      }
    }
    throw outcome.err
  }

  // Single URL (or unauthenticated pairing `once: true` sequential fallback)
  let lastErr = new Error(BRIDGE_UNREACHABLE)
  const preferred = lastWorkingUrlByList.get(cacheKey)
  for (let i = 0; i < ordered.length; i++) {
    const base = ordered[i]
    const patient = i === ordered.length - 1 || base === preferred
    const nonces = new Set<string>()
    const outcome = await sendBridgeToSingleUrl(
      base,
      cacheKey,
      secret,
      deviceId,
      path,
      body,
      opts,
      patient,
      nonces,
      () => false
    )
    if (outcome.kind === 'ok') return outcome.body
    if (outcome.kind === 'auth_error') throw outcome.err
    lastErr = outcome.err
  }
  throw lastErr
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function loadCredentials(mobileAccountId: string): Promise<CompanionCredentials> {
  const raw = await getSecret(companionSecretKey(mobileAccountId))
  // Accounts paired before Phone Sync was encrypted hold a bare token: they must pair again
  if (!raw || !raw.startsWith('{')) {
    throw new Error('Companion pairing missing. Re-pair with EveryBox Desktop.')
  }
  return JSON.parse(raw) as CompanionCredentials
}

/** Loads companion pairing credentials once so multi-chunk downloads avoid repeated Keystore IPC. */
export function loadCompanionCredentials(mobileAccountId: string): Promise<CompanionCredentials> {
  return loadCredentials(mobileAccountId)
}

/**
 * Pairs with the desktop named by a pairing link that `parsePairingLink` accepted. The request is
 * sealed under the link's secret, so only the desktop that showed the QR code can answer it.
 * `onCode` gets the code to show while the person confirms on the desktop that it shows the same one.
 *
 * Any computer can name itself with another desktop's id, so each account already paired is first
 * asked about under the key it was given then. `provenAccountIds` holds the ones the new computer
 * could answer for. (Asked before pairing, which replaces this phone's old key on the desktop.) Those
 * accounts get the new key at once, so they keep working when the person leaves without choosing any.
 *
 * Aborting `signal` hangs up, which takes the question off the desktop.
 */
export async function pairWithDesktopBridge(
  link: { urls: string[]; secret: string; deviceName?: string },
  phoneAccounts: StoredAccount[] = [],
  onCode?: (code: string) => void,
  signal?: AbortSignal
): Promise<{
  baseUrl: string
  credentials: CompanionCredentials
  hostName: string
  accounts: CompanionDesktopAccount[]
  provenAccountIds: Set<string>
}> {
  let phoneId = await getSecret('companion_phone_id')
  if (!phoneId) {
    phoneId = newRequestId()
    await setSecret('companion_phone_id', phoneId)
  }
  const baseUrl = link.urls.join(',')
  const provenAccountIds = new Set<string>()
  const answered = new Map<string, boolean>()
  for (const account of phoneAccounts) {
    if (account.provider !== 'companion') continue
    const saved = await loadCredentials(account.id).catch(() => null)
    if (!saved) continue
    if (!answered.has(saved.deviceId)) {
      const proof = callBridge(baseUrl, saved.key, saved.deviceId, '/accounts', {}, { evenIfRefused: true, idempotent: true, signal })
      answered.set(saved.deviceId, await proof.then(() => true, () => false))
    }
    if (answered.get(saved.deviceId)) provenAccountIds.add(account.id)
  }
  const keys = newPairingKeys(getRandomBytes)
  const pairBody: Record<string, unknown> = { phoneId, commitment: pairingCommitment(keys.publicKey) }
  if (typeof link.deviceName === 'string' && link.deviceName.trim()) {
    pairBody.deviceName = link.deviceName.trim().slice(0, 80)
  }
  const offer = await callBridge(baseUrl, link.secret, undefined, '/pair/start', pairBody, { once: true, signal }).catch((err: Error & { status?: number }) => {
    // A desktop from before the codes: it left the link and the key this phone has as they were
    if (err.status === 404) throw new Error(UPDATE_DESKTOP)
    throw err
  })
  const agreed = typeof offer.desktopKey === 'string' ? agreePairing(keys.secretKey, keys.publicKey, offer.desktopKey, 'phone') : null
  if (!agreed) throw new Error(UPDATE_DESKTOP)
  onCode?.(agreed.code)
  const reply = await callBridge(baseUrl, link.secret, undefined, '/pair/confirm', { phoneKey: keys.publicKey }, { once: true, slowAnswerMs: PAIRING_WAIT_MS, signal })
  const data = openPairingAnswer(agreed.key, reply.answer)
  if (!data) throw new Error('EveryBox could not confirm who answered. Pairing was stopped.')
  const accounts = (Array.isArray(data.accounts) ? data.accounts : []) as CompanionDesktopAccount[]
  const ids = new Set(accounts.map((a) => a.id))
  const emails = new Set(accounts.map((a) => String(a.email).trim().toLowerCase()))
  if (ids.size !== accounts.length || emails.size !== accounts.length) {
    throw new Error('EveryBox Desktop listed the same account twice. Pairing was stopped.')
  }
  const credentials = { deviceId: String(data.deviceId), key: String(data.deviceKey), desktopId: String(data.desktopId) }
  for (const accountId of provenAccountIds) {
    if ((await loadCredentials(accountId)).desktopId === credentials.desktopId) await saveCompanionToken(accountId, credentials)
  }
  return {
    baseUrl,
    credentials,
    hostName: typeof data.hostName === 'string' && data.hostName ? data.hostName : 'EveryBox Desktop',
    accounts,
    provenAccountIds
  }
}

function newRequestId(): string {
  return Array.from(getRandomBytes(16), (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function saveCompanionToken(accountId: string, credentials: CompanionCredentials): Promise<void> {
  await setSecret(companionSecretKey(accountId), JSON.stringify(credentials))
}

export interface CompanionAccountChoice {
  account: CompanionDesktopAccount
  /**
   * new: not on this phone yet; refresh: a companion account from this same desktop;
   * unproven: the computer names itself as that desktop but could not answer under the key this
   * phone holds from it, so connecting it is the person's decision;
   * direct: already signed in directly on this phone; other-desktop: a companion account paired
   * with a different desktop, which is never overwritten (remove it first).
   */
  state: 'new' | 'refresh' | 'unproven' | 'direct' | 'other-desktop'
  existing?: StoredAccount
}

/** Decides, per desktop account (one row per email), what pairing may do with this phone's accounts. */
export async function planCompanionAccounts(
  desktopAccounts: CompanionDesktopAccount[],
  desktopId: string,
  phoneAccounts: StoredAccount[],
  provenAccountIds: ReadonlySet<string> = new Set()
): Promise<CompanionAccountChoice[]> {
  const byEmail = new Map(phoneAccounts.map((a) => [a.email.trim().toLowerCase(), a]))
  const seen = new Set<string>()
  const choices: CompanionAccountChoice[] = []
  for (const account of desktopAccounts) {
    const email = account.email.trim().toLowerCase()
    if (seen.has(email)) continue
    seen.add(email)
    const existing = byEmail.get(email)
    if (!existing) {
      choices.push({ account, state: 'new' })
    } else if (existing.provider !== 'companion') {
      choices.push({ account, state: 'direct', existing })
    } else {
      const raw = await getSecret(companionSecretKey(existing.id))
      let savedDesktopId: string | undefined
      if (raw && raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw) as Partial<CompanionCredentials>
          if (typeof parsed.desktopId === 'string' && parsed.desktopId.trim().length > 0) {
            savedDesktopId = parsed.desktopId
          }
        } catch {
          // Legacy or malformed secret — treat as refreshable
        }
      }
      const sameDesktop = savedDesktopId === desktopId
      const state = !sameDesktop ? 'other-desktop' : provenAccountIds.has(existing.id) ? 'refresh' : 'unproven'
      choices.push({ account, state, existing })
    }
  }
  return choices
}

const VALID_COMPANION_ROLES = new Set<GmailNormalizedMessage['folderRole']>([
  'inbox',
  'sent',
  'drafts',
  'archive',
  'trash',
  'junk',
  'custom'
])

function normalizeCompanionRole(raw?: string): GmailNormalizedMessage['folderRole'] {
  const lower = (raw || '').toLowerCase() as GmailNormalizedMessage['folderRole']
  return VALID_COMPANION_ROLES.has(lower) ? lower : 'inbox'
}

/** One conversation as the desktop sends it, in `/sync` and in a folder's listing. */
interface CompanionWireThread {
  id: string
  subject: string
  snippet: string
  folderRole: string
  folderName?: string | null
  labels?: unknown
  category?: string
  signInCode?: string | null
  scamWarning?: string | null
  trackersBlocked?: number
  listUnsubscribe?: string | null
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  implicitEvent?: unknown
  messages: Array<{
    id: string
    remoteId: string
    calendarInvite?: unknown
    messageId?: string
    messageIdHeader?: string
    folderRole?: string
    folderName?: string | null
    labels?: unknown
    fromName: string
    fromEmail: string
    to?: Array<{ name?: string; email: string }>
    cc?: Array<{ name?: string; email: string }>
    bcc?: Array<{ name?: string; email: string }>
    subject: string
    snippet: string
    bodyText: string
    bodyHtml: string
    bodyOmitted?: boolean
    sentAt: number
    isRead?: boolean
    isStarred?: boolean
    isSelf: boolean
    /** Whether the receiving mail server vouched for the sender's domain; absent from an older desktop */
    senderVerified?: boolean
    listUnsubscribe?: string | null
    attachments?: Array<{
      id?: string
      filename: string
      contentType?: string
      mimeType?: string
      size: number
    }>
  }>
}

function text(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.slice(0, max) : ''
}

/** A meeting invite as the desktop sends it; anything without an id, a title or valid times is dropped. */
export function parseCompanionInvite(raw: unknown): MobileInvite | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const uid = text(v.uid, 1000)
  const startIso = text(v.startIso, 64)
  const endIso = text(v.endIso, 64)
  if (!uid || !Number.isFinite(Date.parse(startIso)) || !Number.isFinite(Date.parse(endIso))) return null
  const attendees: MobileInvite['attendees'] = []
  if (Array.isArray(v.attendees)) {
    for (const item of v.attendees.slice(0, 50)) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      const email = text(a.email, 320)
      if (!email) continue
      attendees.push({ name: text(a.name, 200) || undefined, email, status: text(a.status, 32) || undefined })
    }
  }
  return {
    uid,
    summary: text(v.summary, 500) || '(No title)',
    description: text(v.description, 2000),
    location: text(v.location, 500),
    meetingUrl: meetingLink(text(v.meetingUrl, 2000))?.url,
    startIso,
    endIso,
    allDay: v.allDay === true,
    organizerEmail: text(v.organizerEmail, 320) || undefined,
    organizerName: text(v.organizerName, 200) || undefined,
    attendees,
    attendeeCount: typeof v.attendeeCount === 'number' ? v.attendeeCount : attendees.length,
    method: text(v.method, 32) || undefined,
    status: text(v.status, 32) || undefined,
    calendarEventId: text(v.calendarEventId, 1000) || undefined,
    calendarMismatch: v.calendarMismatch === true,
    canRsvp: v.canRsvp === true,
    canRemoveCancelled: v.canRemoveCancelled === true,
    canProposeNewTime: v.canProposeNewTime === true,
    canForward: v.canForward === true
  }
}

export function parseCompanionImplicitEvent(raw: unknown): MobileImplicitEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const title = text(v.title, 500)
  const startIso = text(v.startIso, 64)
  if (!title || !Number.isFinite(Date.parse(startIso))) return null
  const endIso = text(v.endIso, 64)
  return {
    title,
    startIso,
    endIso: Number.isFinite(Date.parse(endIso)) ? endIso : undefined,
    location: text(v.location, 500) || undefined,
    confidence: typeof v.confidence === 'number' ? v.confidence : 0,
    addedEventId: text(v.addedEventId, 1000) || undefined
  }
}

function cleanLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((l): l is string => typeof l === 'string' && l.length > 0).slice(0, 100)
}

/** The desktop's folder list for one account, keyed for this device; anything malformed is dropped. */
function parseCompanionFolders(mobileAccountId: string, raw: unknown): MobileFolder[] | null {
  if (!Array.isArray(raw)) return null
  const folders: MobileFolder[] = []
  for (const item of raw.slice(0, 500)) {
    if (!item || typeof item !== 'object') continue
    const f = item as Record<string, unknown>
    if (typeof f.id !== 'string' || !f.id || typeof f.name !== 'string' || !f.name.trim()) continue
    const role = normalizeCompanionRole(typeof f.role === 'string' ? f.role : 'custom')
    folders.push({
      id: `${mobileAccountId}|${f.id}`,
      accountId: mobileAccountId,
      remoteId: f.id,
      name: f.name,
      path: typeof f.path === 'string' && f.path ? f.path : f.name,
      role,
      parentPath: typeof f.parentPath === 'string' && f.parentPath ? f.parentPath : null,
      delimiter: typeof f.delimiter === 'string' && f.delimiter ? f.delimiter : '/',
      unreadCount: typeof f.unreadCount === 'number' ? f.unreadCount : 0,
      totalCount: typeof f.totalCount === 'number' ? f.totalCount : 0,
      color: typeof f.color === 'string' && f.color ? f.color : null,
      sortOrder: typeof f.sortOrder === 'number' ? f.sortOrder : 0,
      isPinned: f.isPinned === true
    })
  }
  return folders
}

function normalizeCompanionThreads(
  threads: CompanionWireThread[] | undefined
): GmailNormalizedMessage[] {
  const messages: GmailNormalizedMessage[] = []
  for (const t of threads || []) {
    const threadFolderRole = normalizeCompanionRole(t.folderRole)
    const threadFolderName =
      threadFolderRole === 'custom' && typeof t.folderName === 'string' ? t.folderName : undefined
    const threadLabels = cleanLabels(t.labels)
    const threadCategory: 'people' | 'updates' | undefined =
      t.category === 'updates' || t.category === 'people' ? t.category : undefined
    const threadSignInCode = t.signInCode ?? null
    const threadScamWarning = t.scamWarning ?? null
    const threadTrackersBlocked = typeof t.trackersBlocked === 'number' ? t.trackersBlocked : undefined
    const threadListUnsubscribe = t.listUnsubscribe ?? null
    // The desktop always says whether there is one, so "none" clears what was stored
    const threadImplicitEvent = parseCompanionImplicitEvent(t.implicitEvent)

    for (const m of t.messages || []) {
      const toAddresses = m.to || []
      const ccAddresses = m.cc || []
      const bccAddresses = m.bcc || []
      const toLabel =
        toAddresses.length > 0
          ? `to ${toAddresses.map((addr) => addr.name || addr.email).join(', ')}`
          : 'to you'
      const msgFolderRole = m.folderRole ? normalizeCompanionRole(m.folderRole) : threadFolderRole
      messages.push({
        localId: m.id,
        remoteId: t.id, // store Desktop threadId so mutations relay directly to Desktop
        threadId: t.id,
        folderRole: msgFolderRole,
        // Always set (empty when none) so a message taken out of a folder loses the name here too
        folderName:
          msgFolderRole === 'custom' ? (typeof m.folderName === 'string' ? m.folderName : threadFolderName) || '' : '',
        labels: cleanLabels(m.labels),
        messageIdHeader: m.messageIdHeader || m.messageId || '',
        fromName: m.fromName || m.fromEmail || 'Unknown',
        fromEmail: m.fromEmail || '',
        toLabel,
        toAddresses,
        ccAddresses,
        bccAddresses,
        subject: m.subject || t.subject || '(No subject)',
        snippet: m.snippet || t.snippet || '',
        bodyText: m.bodyOmitted ? '' : m.bodyText || m.snippet || '',
        bodyHtml: m.bodyOmitted ? '' : m.bodyHtml || '',
        bodyOmitted: Boolean(m.bodyOmitted),
        listUnsubscribe: m.listUnsubscribe || threadListUnsubscribe || undefined,
        sentAt: m.sentAt || Date.now(),
        isRead: typeof m.isRead === 'boolean' ? m.isRead : Boolean(t.isRead),
        isStarred: typeof m.isStarred === 'boolean' ? m.isStarred : Boolean(t.isStarred),
        isReplied: Boolean(t.isReplied),
        // The desktop decides by where the server filed the message; a draft is the person's own as well
        isSelf: Boolean(m.isSelf) || msgFolderRole === 'drafts',
        senderVerified: typeof m.senderVerified === 'boolean' ? m.senderVerified : undefined,
        attachments: (m.attachments || []).map((a) => ({
          id: a.id,
          filename: a.filename,
          contentType: a.contentType || a.mimeType || 'application/octet-stream',
          mimeType: a.mimeType || a.contentType || 'application/octet-stream',
          size: a.size || 0
        })),
        threadCategory,
        threadSignInCode,
        threadScamWarning,
        threadTrackersBlocked,
        threadListUnsubscribe,
        threadFolderRole,
        threadFolderName,
        threadLabels,
        threadIsRead: Boolean(t.isRead),
        threadIsStarred: Boolean(t.isStarred),
        threadIsReplied: Boolean(t.isReplied),
        calendarInvite: parseCompanionInvite(m.calendarInvite),
        threadImplicitEvent
      })
    }
  }
  return messages
}

/** Packs the ids of messages this device already holds, so the desktop sends their bodies only once. */
function addKnownMessages(reqBody: Record<string, unknown>, knownMessageIds?: string[]): void {
  if (!knownMessageIds || knownMessageIds.length === 0) return
  // Keep the first 1,000 raw IDs for compatibility with older desktops, and pack compact 64-bit
  // hashes for any additional cached messages so large mailboxes do not re-download full bodies.
  reqBody.knownMessageIds = knownMessageIds.slice(0, 1000)
  if (knownMessageIds.length > 1000) {
    const overflow = knownMessageIds.slice(1000, 1000 + COMPANION_MAX_KNOWN_MESSAGE_HASHES)
    let packed = ''
    for (const id of overflow) {
      if (id) packed += hashCompanionMessageId(id)
    }
    if (packed) reqBody.knownMessageHashes = packed
  }
}

/** Default target wire size per page for resumable paginated Companion `/sync` (~1 MiB). */
export const COMPANION_SYNC_PAGE_BYTES = 1024 * 1024

export interface CompanionSyncResult {
  desktopProvider?: string
  messages: GmailNormalizedMessage[]
  /** The account's folder list, or null when the reply carried none (unchanged mail, or an older desktop) */
  folders: MobileFolder[] | null
  calendarEvents: StoredCalendarEventRow[]
  mailSyncToken: string | null
  inboxThreadIds: string[] | null
  inboxTruncated: boolean
  calendarFingerprint: string | null
  calendarSynced: boolean
  /** The desktop had more events than fit in its reply, so one that is missing may still exist */
  calendarCut: boolean
  unchanged: boolean
  /** True while more ~1 MiB pages remain in a paginated `/sync`; false/absent on final page or older desktop */
  hasMore: boolean
  /** Opaque desktop cursor to pass on the next paginated `/sync` page */
  nextCursor: string | null
  /** True when the desktop returned only changed/new conversations relative to `mailSyncToken` */
  incremental: boolean
  /** True when the desktop supports per-device incremental sync and `omitKnownMessages` */
  incrementalCapable: boolean
  /** True when the phone omitted `knownMessageIds` but the desktop has no cached state for its token */
  needKnownMessages: boolean
}

export async function syncCompanionAccount(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopAccountId: string
  limit?: number
  mailSyncToken?: string | null
  calendarFingerprint?: string | null
  knownMessageIds?: string[]
  omitKnownMessages?: boolean
  pageBytes?: number
  cursor?: string | null
  includeCalendar?: boolean
  includeFolders?: boolean
  /** Also asks what kind of account it is on the desktop */
  askProvider?: boolean
}): Promise<CompanionSyncResult> {
  const creds = await loadCredentials(opts.mobileAccountId)
  const reqBody: Record<string, unknown> = {
    accountId: opts.desktopAccountId,
    limit: opts.limit ?? 120,
    includeCalendar: opts.includeCalendar !== false,
    includeFolders: opts.includeFolders !== false
  }
  if (opts.mailSyncToken) reqBody.mailSyncToken = opts.mailSyncToken
  if (opts.calendarFingerprint) reqBody.calendarFingerprint = opts.calendarFingerprint
  if (opts.pageBytes && opts.pageBytes > 0) reqBody.pageBytes = Math.floor(opts.pageBytes)
  if (opts.cursor) reqBody.cursor = opts.cursor
  if (opts.omitKnownMessages) {
    reqBody.omitKnownMessages = true
  } else {
    addKnownMessages(reqBody, opts.knownMessageIds)
  }
  const data = (await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/sync', reqBody, {
    retryFallback: true
  })) as {
    ok: boolean
    unchanged?: boolean
    hasMore?: boolean
    nextCursor?: string
    incremental?: boolean
    incrementalCapable?: boolean
    needKnownMessages?: boolean
    mailSyncToken?: string
    inboxThreadIds?: string[]
    inboxTruncated?: boolean
    calendarFingerprint?: string
    calendarSynced?: boolean
    calendarCut?: boolean
    threads?: CompanionWireThread[]
    folders?: unknown
    calendarEvents?: Array<{
      id: string
      calendarId: string
      calendarName: string
      remoteId: string
      title: string
      description: string
      location: string
      startAt: number
      endAt: number
      allDay: boolean
      meetingUrl?: string
      attendees: Array<{ name?: string; email: string; status?: string; organizer?: boolean }>
      /** Missing from older desktops */
      status?: string
    }>
  }

  // Every desktop version answers this; without an answer it is asked again on the next sync
  const known = opts.askProvider
    ? await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/accounts', {}, { idempotent: true }).catch(() => undefined)
    : undefined
  const desktopAccounts = (Array.isArray(known?.accounts) ? known.accounts : []) as CompanionDesktopAccount[]

  const messages = normalizeCompanionThreads(data.threads)

  const calendarEvents: StoredCalendarEventRow[] = (data.calendarEvents || []).map((ev) => ({
    id: `comp|${opts.mobileAccountId}|${ev.id}`,
    accountId: opts.mobileAccountId,
    calendarId: ev.calendarId || 'companion',
    calendarName: ev.calendarName || 'Desktop Calendar',
    remoteId: ev.id, // store Desktop eventId so /calendar/delete relays directly to Desktop
    title: ev.title,
    description: ev.description || '',
    location: ev.location || '',
    startAt: ev.startAt,
    endAt: ev.endAt,
    allDay: Boolean(ev.allDay),
    meetingUrl: meetingLink(ev.meetingUrl)?.url,
    attendees: ev.attendees || [],
    status: ev.status === 'cancelled' || ev.status === 'tentative' ? ev.status : 'confirmed',
    source: 'companion' as StoredCalendarEventRow['source']
  }))

  const hasMore = data.hasMore === true
  const needKnownMessages = data.needKnownMessages === true
  const inboxThreadIds =
    hasMore || needKnownMessages
      ? null
      : Array.isArray(data.inboxThreadIds)
        ? data.inboxThreadIds
        : !opts.pageBytes && Array.isArray(data.threads) && data.threads.length > 0
          ? data.threads.filter((t) => normalizeCompanionRole(t.folderRole) === 'inbox').map((t) => t.id)
          : null

  return {
    desktopProvider: desktopAccounts.find((a) => a.id === opts.desktopAccountId)?.provider,
    messages,
    folders: parseCompanionFolders(opts.mobileAccountId, data.folders),
    calendarEvents,
    mailSyncToken: !hasMore && !needKnownMessages && typeof data.mailSyncToken === 'string' ? data.mailSyncToken : null,
    inboxThreadIds,
    inboxTruncated: Boolean(data.inboxTruncated),
    calendarFingerprint: typeof data.calendarFingerprint === 'string' ? data.calendarFingerprint : null,
    calendarSynced: Boolean(data.calendarSynced),
    calendarCut: Boolean(data.calendarCut),
    unchanged: Boolean(data.unchanged),
    hasMore,
    nextCursor: hasMore && typeof data.nextCursor === 'string' && data.nextCursor.length > 0 ? data.nextCursor : null,
    incremental: data.incremental === true,
    incrementalCapable: data.incrementalCapable === true || data.incremental === true,
    needKnownMessages
  }
}

export async function applyCompanionMutation(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopThreadId: string
  action: 'archive' | 'unarchive' | 'trash' | 'read' | 'unread' | 'star' | 'unstar' | 'delete'
}): Promise<void> {
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/mutate', {
    threadId: opts.desktopThreadId,
    action: opts.action
  })
}

export const mutateCompanionThread = applyCompanionMutation

function companionTarget(account: StoredAccount): { baseUrl: string; desktopAccountId: string } {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  return { baseUrl: account.imapHost, desktopAccountId: account.username }
}

/** The account's folders as the desktop lists them now. */
export async function listCompanionFolders(account: StoredAccount): Promise<MobileFolder[]> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/folders', { accountId: desktopAccountId }, { idempotent: true })
  return parseCompanionFolders(account.id, data.folders) ?? []
}

/** The conversations filed in one custom folder, newest first. */
export async function fetchCompanionFolderThreads(
  account: StoredAccount,
  folder: MobileFolder,
  opts?: { limit?: number; knownMessageIds?: string[] }
): Promise<{ messages: GmailNormalizedMessage[]; threadIds: string[]; truncated: boolean }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const reqBody: Record<string, unknown> = {
    accountId: desktopAccountId,
    folderId: folder.remoteId,
    limit: opts?.limit ?? 60
  }
  addKnownMessages(reqBody, opts?.knownMessageIds)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/threads', reqBody, {
    retryFallback: true
  })) as {
    threads?: CompanionWireThread[]
    threadIds?: unknown
    truncated?: unknown
  }
  return {
    messages: normalizeCompanionThreads(data.threads),
    threadIds: Array.isArray(data.threadIds)
      ? data.threadIds.filter((id): id is string => typeof id === 'string')
      : (data.threads || []).map((t) => t.id),
    truncated: data.truncated === true
  }
}

export async function createCompanionFolder(
  account: StoredAccount,
  name: string,
  parent?: MobileFolder | null
): Promise<void> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/create', {
    accountId: desktopAccountId,
    name,
    ...(parent ? { parentFolderId: parent.remoteId } : {})
  })
}

export async function renameCompanionFolder(
  account: StoredAccount,
  folder: MobileFolder,
  newName: string
): Promise<string | null> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/rename', {
    folderId: folder.remoteId,
    newName
  })
  // The folder's full name after the rename, parents included
  const renamed = data.folder as { name?: unknown } | undefined
  return renamed && typeof renamed.name === 'string' && renamed.name ? renamed.name : null
}

/** Deletes one folder on the desktop and its server. The mail in it is kept (moved to Archive, or unlabelled). */
export async function deleteCompanionFolder(account: StoredAccount, folder: MobileFolder): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/folders/delete', { folderId: folder.remoteId })
}

/**
 * Moves conversations to a folder. With `targetAccount` they are moved into that account, which
 * must be shared by the same desktop; `pending` means the desktop is still copying the mail across.
 */
export async function moveCompanionThreads(opts: {
  account: StoredAccount
  desktopThreadIds: string[]
  folderRole: Exclude<MobileFolderRole, 'sent' | 'drafts'>
  folderName?: string | null
  targetAccount?: StoredAccount | null
  /** The person said it is spam, or is not; an older desktop only moves it */
  spam?: boolean
}): Promise<{ pending: boolean }> {
  const { baseUrl } = companionTarget(opts.account)
  const creds = await loadCredentials(opts.account.id)
  const body: Record<string, unknown> = {
    threadIds: opts.desktopThreadIds,
    folderRole: opts.folderRole
  }
  if (opts.folderRole === 'custom' && opts.folderName) body.folderName = opts.folderName
  if (opts.spam !== undefined) body.spam = opts.spam
  if (opts.targetAccount) body.targetAccountId = companionTarget(opts.targetAccount).desktopAccountId
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/move', body, { once: true })
  return { pending: data.pending === true }
}

export async function sendCompanionMessage(opts: {
  mobileAccountId: string
  baseUrl: string
  desktopAccountId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  bodyText: string
  inReplyTo?: string
  references?: string
  threadId?: string
  schedulingHoldBatchIds?: string[]
}): Promise<void> {
  const creds = await loadCredentials(opts.mobileAccountId)
  await callBridge(opts.baseUrl, creds.key, creds.deviceId, '/send', {
    accountId: opts.desktopAccountId,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: opts.subject,
    bodyText: opts.bodyText,
    inReplyTo: opts.inReplyTo,
    references: opts.references,
    threadId: opts.threadId,
    ...(opts.schedulingHoldBatchIds?.length ? { schedulingHoldBatchIds: opts.schedulingHoldBatchIds } : {})
  }, { once: true })
}

export async function createCompanionCalendarEvent(
  account: StoredAccount,
  payload: {
    title: string
    startAt: number
    endAt: number
    allDay: boolean
    location?: string
    description?: string
    calendarId?: string
    attendees?: string[]
    recurrence?: string
    timeZone?: string
    showAs?: 'tentative' | 'busy'
  }
): Promise<{ ok: boolean; id?: string; error?: string }> {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const creds = await loadCredentials(account.id)
  const data = await callBridge(account.imapHost, creds.key, creds.deviceId, '/calendar/create', {
    requestId: newRequestId(),
    accountId: account.username,
    title: payload.title,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    location: payload.location,
    description: payload.description,
    calendarId: payload.calendarId,
    attendees: payload.attendees,
    recurrence: payload.recurrence,
    timeZone: payload.timeZone,
    ...(payload.showAs ? { showAs: payload.showAs } : {})
  }, { once: true })
  return {
    ok: data.ok !== false,
    id: typeof data.id === 'string' ? data.id : undefined,
    error: typeof data.error === 'string' ? data.error : undefined
  }
}

export async function deleteCompanionCalendarEvent(
  account: StoredAccount,
  eventId: string,
  opts?: { allowSeriesDelete?: boolean }
): Promise<{ ok: boolean; error?: string; code?: string }> {
  if (!account.imapHost || !account.username) {
    throw new Error('No Desktop Companion URL configured.')
  }
  const creds = await loadCredentials(account.id)
  const data = await callBridge(account.imapHost, creds.key, creds.deviceId, '/calendar/delete', {
    accountId: account.username,
    eventId,
    ...(opts?.allowSeriesDelete ? { allowSeriesDelete: true } : {})
  })
  return {
    ok: data.ok !== false,
    error: typeof data.error === 'string' ? data.error : undefined,
    code: typeof data.code === 'string' ? data.code : undefined
  }
}

export async function updateCompanionCalendarEvent(
  account: StoredAccount,
  desktopEventId: string,
  payload: {
    title: string
    startAt: number
    endAt: number
    allDay: boolean
    location?: string
    description?: string
    attendees?: string[]
    sendUpdates?: 'all' | 'none'
    showAs?: 'tentative' | 'busy'
  }
): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/calendar/update', {
    eventId: desktopEventId,
    title: payload.title,
    startAt: payload.startAt,
    endAt: payload.endAt,
    allDay: payload.allDay,
    location: payload.location ?? '',
    description: payload.description ?? '',
    ...(payload.attendees ? { attendees: payload.attendees } : {}),
    ...(payload.sendUpdates ? { sendUpdates: payload.sendUpdates } : {}),
    ...(payload.showAs ? { showAs: payload.showAs } : {})
  })
}

/** Adds the meeting the desktop found in a conversation to that account's calendar; returns its id there. */
export async function createCompanionEventFromImplicit(
  account: StoredAccount,
  desktopThreadId: string
): Promise<string | null> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/calendar/create-from-implicit', {
    threadId: desktopThreadId
  }, { once: true })
  return typeof data.id === 'string' ? data.id : null
}

/** One invite on the desktop, named by its conversation and message there. */
export interface CompanionInviteRef {
  account: StoredAccount
  desktopThreadId: string
  desktopMessageId: string
}

async function callInvite(
  ref: CompanionInviteRef,
  path: string,
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const { baseUrl } = companionTarget(ref.account)
  const creds = await loadCredentials(ref.account.id)
  return callBridge(baseUrl, creds.key, creds.deviceId, path, {
    threadId: ref.desktopThreadId,
    messageId: ref.desktopMessageId,
    ...extra
  }, path === '/invite/conflicts' ? { idempotent: true } : { once: true })
}

export async function respondCompanionInvite(
  ref: CompanionInviteRef,
  response: 'accepted' | 'tentative' | 'declined'
): Promise<{ eventId: string | null }> {
  const data = await callInvite(ref, '/invite/respond', { response })
  return { eventId: typeof data.eventId === 'string' ? data.eventId : null }
}

export interface CompanionInviteConflict {
  id: string
  title: string
  startAt: number
  endAt: number
  calendarName: string
}

/** The calendar entries, across every account the desktop shares, that overlap an invite. */
export async function fetchCompanionInviteConflicts(ref: CompanionInviteRef): Promise<CompanionInviteConflict[]> {
  const data = await callInvite(ref, '/invite/conflicts')
  if (!Array.isArray(data.conflicts)) return []
  const out: CompanionInviteConflict[] = []
  for (const item of data.conflicts.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue
    const c = item as Record<string, unknown>
    if (typeof c.startAt !== 'number' || typeof c.endAt !== 'number') continue
    out.push({
      id: text(c.id, 1000),
      title: text(c.title, 500) || '(No title)',
      startAt: c.startAt,
      endAt: c.endAt,
      calendarName: text(c.calendarName, 200)
    })
  }
  return out
}

export async function removeCompanionCancelledInvite(ref: CompanionInviteRef): Promise<void> {
  await callInvite(ref, '/invite/remove-cancelled')
}

/** `counter`: sent as a calendar counter-proposal. `email`: sent as an email with the time attached. */
export async function proposeCompanionInviteTime(
  ref: CompanionInviteRef,
  proposal: { startAt: number; endAt: number; comment?: string }
): Promise<'counter' | 'email'> {
  const data = await callInvite(ref, '/invite/propose-time', {
    startAt: proposal.startAt,
    endAt: proposal.endAt,
    ...(proposal.comment ? { comment: proposal.comment } : {})
  })
  return data.delivery === 'email' ? 'email' : 'counter'
}

export async function forwardCompanionInvite(
  ref: CompanionInviteRef,
  payload: { to: string[]; note?: string }
): Promise<void> {
  await callInvite(ref, '/invite/forward', { to: payload.to, ...(payload.note ? { note: payload.note } : {}) })
}

// ---- Attachments, composing and search ------------------------------------------------------

/** Upload chunks stay at 256 KiB to stay comfortably under the bridge's 1 MiB incoming request cap. */
export const COMPANION_FILE_CHUNK_BYTES = 256 * 1024
/** Download chunks request up to 1 MiB (supported by newer desktops; older desktops cap to 256 KiB). */
export const COMPANION_FILE_FETCH_CHUNK_BYTES = 1024 * 1024

export interface CompanionAttachmentChunk {
  filename: string
  mimeType: string
  size: number
  offset: number
  /** Standard base64 */
  data: string
  done: boolean
  /** Optional full-file hex SHA-256 when provided by the desktop */
  sha256?: string
}

/** One piece of a received attachment, read from the mail server by the desktop. */
export async function fetchCompanionAttachmentChunk(
  account: StoredAccount,
  ref: { threadId: string; messageId: string; attachmentId: string },
  offset: number,
  opts?: { chunkBytes?: number; creds?: CompanionCredentials }
): Promise<CompanionAttachmentChunk> {
  const { baseUrl } = companionTarget(account)
  const creds = opts?.creds ?? (await loadCredentials(account.id))
  const reqBody: Record<string, unknown> = { ...ref, offset }
  if (typeof opts?.chunkBytes === 'number' && opts.chunkBytes > 0) {
    reqBody.chunkBytes = opts.chunkBytes
  }
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/fetch', reqBody, {
    retryFallback: true
  })
  if (typeof data.data !== 'string' || typeof data.size !== 'number') {
    throw new Error('EveryBox Desktop sent an attachment this app could not read. Update EveryBox on your computer.')
  }
  return {
    filename: typeof data.filename === 'string' ? data.filename : 'attachment',
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'application/octet-stream',
    size: data.size,
    offset: typeof data.offset === 'number' ? data.offset : offset,
    data: data.data,
    done: data.done === true,
    sha256: typeof data.sha256 === 'string' ? data.sha256 : undefined
  }
}

/** Sends one piece of a file being attached; pieces go in order starting at 0. */
export async function uploadCompanionAttachmentChunk(
  account: StoredAccount,
  uploadId: string,
  offset: number,
  base64: string
): Promise<number> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/upload', {
    uploadId,
    offset,
    data: base64
  })
  return typeof data.received === 'number' ? data.received : -1
}

export async function discardCompanionUpload(account: StoredAccount, uploadId: string): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/attachment/upload', { uploadId, discard: true })
}

/** Sends through the desktop, optionally with uploaded files, a synced draft to promote, and a later send time. */
export async function sendCompanionMessageWithExtras(
  account: StoredAccount,
  message: {
    to: string[]
    cc?: string[]
    bcc?: string[]
    subject: string
    bodyText: string
    inReplyTo?: string
    references?: string
    threadId?: string
    attachments?: Array<{ uploadId: string; filename: string; mimeType: string }>
    scheduleAt?: number
    draftThreadId?: string
    draftMessageId?: string
    preserveDraftHtml?: boolean
    keepDraftAttachmentIds?: string[]
    schedulingHoldBatchIds?: string[]
    /** Names this message; the same on every try, so the desktop can tell a repeat from a new message */
    requestId?: string
  }
): Promise<{ scheduledId?: string }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/send', {
    ...(message.requestId ? { requestId: message.requestId } : {}),
    accountId: desktopAccountId,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    bodyText: message.bodyText,
    inReplyTo: message.inReplyTo,
    references: message.references,
    threadId: message.threadId,
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    ...(message.scheduleAt ? { scheduleAt: message.scheduleAt } : {}),
    ...(message.draftThreadId ? { draftThreadId: message.draftThreadId } : {}),
    ...(message.draftMessageId ? { draftMessageId: message.draftMessageId } : {}),
    ...(message.preserveDraftHtml ? { preserveDraftHtml: true } : {}),
    ...(message.keepDraftAttachmentIds ? { keepDraftAttachmentIds: message.keepDraftAttachmentIds } : {}),
    ...(message.schedulingHoldBatchIds?.length ? { schedulingHoldBatchIds: message.schedulingHoldBatchIds } : {})
    // The desktop answers once the mail server has taken the whole message, attachments included
  }, { once: true, slowAnswerMs: 60_000 })
  return { scheduledId: typeof data.scheduledId === 'string' ? data.scheduledId : undefined }
}

export async function searchCompanionContacts(
  account: StoredAccount,
  query: string,
  limit = 8
): Promise<Array<{ email: string; name: string }>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/contacts/search', { query, limit }, { idempotent: true })
  if (!Array.isArray(data.contacts)) return []
  const out: Array<{ email: string; name: string }> = []
  for (const raw of data.contacts) {
    const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    if (typeof c.email === 'string' && c.email.includes('@')) {
      out.push({ email: c.email, name: typeof c.name === 'string' ? c.name : '' })
    }
  }
  return out
}

export interface CompanionScheduledMessage {
  id: string
  /** The phone's id of the account it goes out from */
  accountId: string
  to: string[]
  subject: string
  preview: string
  sendAt: number
  status: 'pending' | 'failed'
  error?: string
  attachmentCount: number
}

/** Messages the desktop is holding to send later, for the accounts this phone was shown. */
export async function listCompanionScheduled(
  account: StoredAccount,
  companionAccounts: StoredAccount[]
): Promise<CompanionScheduledMessage[]> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = await callBridge(baseUrl, creds.key, creds.deviceId, '/scheduled/list', {}, { idempotent: true })
  if (!Array.isArray(data.scheduled)) return []
  const byDesktopId = new Map(companionAccounts.map((a) => [a.username, a.id]))
  const out: CompanionScheduledMessage[] = []
  for (const raw of data.scheduled) {
    const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const mobileAccountId = typeof s.accountId === 'string' ? byDesktopId.get(s.accountId) : undefined
    if (typeof s.id !== 'string' || typeof s.sendAt !== 'number' || !mobileAccountId) continue
    out.push({
      id: s.id,
      accountId: mobileAccountId,
      to: Array.isArray(s.to) ? s.to.filter((t): t is string => typeof t === 'string') : [],
      subject: typeof s.subject === 'string' ? s.subject : '',
      preview: typeof s.preview === 'string' ? s.preview : '',
      sendAt: s.sendAt,
      status: s.status === 'failed' ? 'failed' : 'pending',
      error: typeof s.error === 'string' ? s.error : undefined,
      attachmentCount: typeof s.attachmentCount === 'number' ? s.attachmentCount : 0
    })
  }
  return out.sort((a, b) => a.sendAt - b.sendAt)
}

export async function cancelCompanionScheduled(account: StoredAccount, id: string): Promise<void> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  await callBridge(baseUrl, creds.key, creds.deviceId, '/scheduled/cancel', { id })
}

/** Snippets as the desktop keeps them; each change answers with the full list. */
export async function companionSnippets(
  account: StoredAccount,
  change?: { save: { id: string; title: string; shortcut: string; body: string } } | { deleteId: string }
): Promise<unknown> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = !change
    ? await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/list', {}, { idempotent: true })
    : 'save' in change
      ? await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/save', { snippet: change.save })
      : await callBridge(baseUrl, creds.key, creds.deviceId, '/snippets/delete', { id: change.deleteId })
  return data.snippets
}

export interface CompanionImageSettings {
  senders: string[]
  blockRemoteImages?: boolean
}

/** Reads or updates the desktop's trusted image senders and remote-image blocking policy. */
export async function companionImageSettings(
  account: StoredAccount,
  change?: { add: string } | { remove: string } | { blockRemoteImages: boolean }
): Promise<CompanionImageSettings> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = !change
    ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/list', {}, { idempotent: true })
    : 'blockRemoteImages' in change
      ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/policy', {
          blockRemoteImages: change.blockRemoteImages
        })
      : 'add' in change
        ? await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/add', { sender: change.add })
        : await callBridge(baseUrl, creds.key, creds.deviceId, '/image-trust/remove', { sender: change.remove })
  return {
    senders: Array.isArray(data.senders) ? data.senders.filter((s): s is string => typeof s === 'string') : [],
    blockRemoteImages: typeof data.blockRemoteImages === 'boolean' ? data.blockRemoteImages : undefined
  }
}

/** The desktop's list of blocked and allowed senders, after it took in what was decided here. */
export async function companionSenderRules(
  account: StoredAccount,
  change?: { added: SenderRule[]; removed: string[] }
): Promise<SenderRule[]> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = change
    ? await callBridge(baseUrl, creds.key, creds.deviceId, '/sender-rules/change', change)
    : await callBridge(baseUrl, creds.key, creds.deviceId, '/sender-rules/list', {}, { idempotent: true })
  return parseSenderRules((data as { rules?: unknown }).rules)
}

/** The senders whose pictures the desktop loads without asking; a change answers with the new list. */
export async function companionTrustedSenders(
  account: StoredAccount,
  change?: { add: string } | { remove: string }
): Promise<string[]> {
  const res = await companionImageSettings(account, change)
  return res.senders
}

/** Asks Desktop to resolve inline `cid:` images for a thread and return the updated HTML per message. */
export async function companionResolveInlineImages(
  account: StoredAccount,
  desktopThreadId: string
): Promise<Array<{ id: string; bodyHtml: string }>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/thread/inline-images', {
    threadId: desktopThreadId
  }, { retryFallback: true })) as { messages?: unknown }
  if (!Array.isArray(data.messages)) return []
  return data.messages
    .filter(
      (m): m is { id: string; bodyHtml: string } =>
        Boolean(m) && typeof (m as { id?: unknown }).id === 'string' && typeof (m as { bodyHtml?: unknown }).bodyHtml === 'string'
    )
    .map((m) => ({ id: m.id, bodyHtml: m.bodyHtml }))
}

/** Searches all the mail the desktop holds for this account, not only what this phone has synced. */
export async function searchCompanionMail(
  account: StoredAccount,
  query: string,
  filters: Record<string, unknown>,
  opts?: { knownMessageIds?: string[]; includeTrashAndJunk?: boolean }
): Promise<{ messages: GmailNormalizedMessage[]; threadIds: string[]; truncated: boolean }> {
  const { baseUrl, desktopAccountId } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  const reqBody: Record<string, unknown> = {
    query,
    filters,
    accountIds: [desktopAccountId],
    includeTrashAndJunk: opts?.includeTrashAndJunk === true
  }
  addKnownMessages(reqBody, opts?.knownMessageIds)
  const data = (await callBridge(baseUrl, creds.key, creds.deviceId, '/search', reqBody, {
    retryFallback: true
  })) as {
    threads?: CompanionWireThread[]
    threadIds?: unknown
    truncated?: unknown
  }
  return {
    messages: normalizeCompanionThreads(data.threads),
    threadIds: Array.isArray(data.threadIds) ? data.threadIds.filter((id): id is string => typeof id === 'string') : [],
    truncated: data.truncated === true
  }
}

// ---- Workflow tools kept by the desktop: snooze, reminders, workspaces, subscriptions, AI, rules ----

async function bridgeCall(
  account: StoredAccount,
  path: string,
  body: Record<string, unknown> = {},
  opts?: { slowAnswerMs?: number; idempotent?: boolean; once?: boolean }
): Promise<Record<string, unknown>> {
  const { baseUrl } = companionTarget(account)
  const creds = await loadCredentials(account.id)
  return callBridge(baseUrl, creds.key, creds.deviceId, path, body, opts)
}

/** The desktop's id of the account a paired account stands for. */
export function companionDesktopAccountId(account: StoredAccount): string {
  return companionTarget(account).desktopAccountId
}

/** Which conversations the desktop has snoozed, its open reminders, and active scheduling holds. */
export async function companionWorkflowState(
  account: StoredAccount
): Promise<{
  snoozed: Array<{ threadId: string; accountId: string; until: number }>
  reminders: Reminder[]
  schedulingHolds: SchedulingHoldBatch[]
}> {
  const data = await bridgeCall(account, '/workflow/state', {}, { idempotent: true })
  const snoozed = Array.isArray(data.snoozed)
    ? (data.snoozed as Array<Record<string, unknown>>)
        .filter((s) => s && typeof s.threadId === 'string' && typeof s.accountId === 'string' && typeof s.until === 'number')
        .map((s) => ({ threadId: String(s.threadId), accountId: String(s.accountId), until: Number(s.until) }))
    : []
  return {
    snoozed,
    reminders: Array.isArray(data.reminders) ? (data.reminders as Reminder[]) : [],
    schedulingHolds: parseSchedulingHoldBatches(data.schedulingHolds)
  }
}

export async function createCompanionSchedulingHolds(
  account: StoredAccount,
  payload: CreateSchedulingHoldBatchPayload
): Promise<CreateSchedulingHoldsResult & { schedulingHolds?: SchedulingHoldBatch[] }> {
  const { desktopAccountId } = companionTarget(account)
  const desktopThreadId =
    payload.threadId && payload.threadId.startsWith(`${account.id}::`)
      ? payload.threadId.slice(account.id.length + 2)
      : payload.threadId ?? null
  const data = await bridgeCall(account, '/scheduling-holds/create', {
    accountId: desktopAccountId,
    threadId: desktopThreadId,
    draftKey: payload.draftKey ?? null,
    sentAt: payload.sentAt ?? null,
    subject: payload.subject,
    recipients: payload.recipients,
    title: payload.title,
    timeZone: payload.timeZone,
    secondaryTimeZone: payload.secondaryTimeZone ?? null,
    slots: payload.slots
  })
  const parsedBatch = parseSchedulingHoldBatches(data.batch ? [data.batch] : [])[0]
  return {
    ok: data.ok === true,
    batch: parsedBatch,
    created: typeof data.created === 'number' ? data.created : 0,
    failed: typeof data.failed === 'number' ? data.failed : 0,
    error: typeof data.error === 'string' ? data.error : undefined,
    schedulingHolds: Array.isArray(data.schedulingHolds) ? parseSchedulingHoldBatches(data.schedulingHolds) : undefined
  }
}

export async function confirmCompanionSchedulingHold(
  account: StoredAccount,
  payload: ConfirmSchedulingHoldPayload
): Promise<ConfirmSchedulingHoldResult & { schedulingHolds?: SchedulingHoldBatch[] }> {
  const data = await bridgeCall(account, '/scheduling-holds/confirm', {
    batchId: payload.batchId,
    eventId: payload.eventId,
    title: payload.title,
    attendees: payload.attendees,
    description: payload.description,
    sendUpdates: payload.sendUpdates
  })
  const parsedBatch = parseSchedulingHoldBatches(data.batch ? [data.batch] : [])[0]
  return {
    ok: data.ok === true,
    confirmedEventId: typeof data.confirmedEventId === 'string' ? data.confirmedEventId : undefined,
    releasedCount: typeof data.releasedCount === 'number' ? data.releasedCount : undefined,
    failedReleaseCount: typeof data.failedReleaseCount === 'number' ? data.failedReleaseCount : undefined,
    batch: parsedBatch,
    error: typeof data.error === 'string' ? data.error : undefined,
    schedulingHolds: Array.isArray(data.schedulingHolds) ? parseSchedulingHoldBatches(data.schedulingHolds) : undefined
  }
}

export async function releaseCompanionSchedulingHolds(
  account: StoredAccount,
  desktopBatchId: string
): Promise<ReleaseSchedulingHoldsResult & { schedulingHolds?: SchedulingHoldBatch[] }> {
  const data = await bridgeCall(account, '/scheduling-holds/release', { batchId: desktopBatchId })
  return {
    ok: data.ok === true,
    releasedCount: typeof data.releasedCount === 'number' ? data.releasedCount : 0,
    failedCount: typeof data.failedCount === 'number' ? data.failedCount : 0,
    error: typeof data.error === 'string' ? data.error : undefined,
    schedulingHolds: Array.isArray(data.schedulingHolds) ? parseSchedulingHoldBatches(data.schedulingHolds) : undefined
  }
}

/** Snoozes conversations on the desktop until a time, or wakes them when the time is null. */
export async function snoozeCompanionThreads(
  account: StoredAccount,
  desktopThreadIds: string[],
  until: number | null
): Promise<void> {
  await bridgeCall(account, '/snooze', { threadIds: desktopThreadIds, until })
}

export async function createCompanionReminder(
  account: StoredAccount,
  input: { desktopThreadId?: string; title?: string; dueAt: number; onlyIfNoReply?: boolean }
): Promise<Reminder> {
  const data = await bridgeCall(account, '/reminders/create', {
    threadId: input.desktopThreadId,
    title: input.title,
    dueAt: input.dueAt,
    onlyIfNoReply: input.onlyIfNoReply === true
  })
  return data.reminder as Reminder
}

/** Completes, moves or deletes a reminder on the desktop; answers with the reminders left. */
export async function changeCompanionReminder(
  account: StoredAccount,
  change: { complete: string } | { delete: string } | { snooze: string; dueAt: number }
): Promise<Reminder[]> {
  const data =
    'complete' in change
      ? await bridgeCall(account, '/reminders/complete', { id: change.complete })
      : 'delete' in change
        ? await bridgeCall(account, '/reminders/delete', { id: change.delete })
        : await bridgeCall(account, '/reminders/snooze', { id: change.snooze, dueAt: change.dueAt })
  return Array.isArray(data.reminders) ? (data.reminders as Reminder[]) : []
}

/** Saved workspaces as the desktop keeps them; each change answers with the full list. */
export async function companionWorkspaces(
  account: StoredAccount,
  change?: { save: { id?: string; name: string; accountIds: string[]; color: string } } | { deleteId: string }
): Promise<Workspace[]> {
  const data = !change
    ? await bridgeCall(account, '/workspaces/list', {}, { idempotent: true })
    : 'save' in change
      ? await bridgeCall(account, '/workspaces/save', change.save)
      : await bridgeCall(account, '/workspaces/delete', { id: change.deleteId })
  return Array.isArray(data.workspaces) ? (data.workspaces as Workspace[]) : []
}

export async function listCompanionSubscriptions(account: StoredAccount): Promise<SubscriptionGroup[]> {
  const data = await bridgeCall(account, '/subscriptions/list', {}, { idempotent: true })
  if (!Array.isArray(data.subscriptions)) return []
  return (data.subscriptions as SubscriptionGroup[]).map((g) => ({
    ...g,
    unsubscribeUrl: httpsUrlOnly(g.unsubscribeUrl)
  }))
}

/** Archives all Inbox mail from a mailing list, and for an unsubscribe also answers with its link. */
export async function actOnCompanionSubscription(
  account: StoredAccount,
  input: { kind: 'archive-all' | 'unsubscribe'; desktopAccountId: string; senderEmail: string; archive?: boolean }
): Promise<{ archived: number; unsubscribeUrl?: string; unsubscribeMailto?: string }> {
  const data = await bridgeCall(account, `/subscriptions/${input.kind}`, {
    accountId: input.desktopAccountId,
    senderEmail: input.senderEmail,
    archive: input.archive === true
  })
  return {
    archived: Number(data.archived) || 0,
    unsubscribeUrl: httpsUrlOnly(typeof data.unsubscribeUrl === 'string' ? data.unsubscribeUrl : undefined),
    unsubscribeMailto: typeof data.unsubscribeMailto === 'string' ? data.unsubscribeMailto : undefined
  }
}

/** How long the phone waits for the desktop's AI before giving up on an answer. */
export const COMPANION_ASSISTANT_WAIT_MS = 120_000

/** Asks the desktop's Inbox Assistant, which answers with its own private AI. */
export async function askCompanionAssistant(
  account: StoredAccount,
  input: {
    question: string
    history: AssistantHistoryTurn[]
    desktopAccountIds: string[]
    about?: { subject: string; text: string }
  }
): Promise<AssistantResponse> {
  // An older desktop takes an empty list for all its accounts, which the person has just filtered out
  if (input.desktopAccountIds.length === 0) {
    throw new Error('The accounts you are showing are not on your computer, which answers for the assistant. Show another account or all accounts, then ask again.')
  }
  const data = await bridgeCall(
    account,
    '/assistant/ask',
    { question: input.question, history: input.history, accountIds: input.desktopAccountIds, about: input.about },
    { slowAnswerMs: COMPANION_ASSISTANT_WAIT_MS }
  )
  return data.answer as AssistantResponse
}

/** Autopilot rules as the desktop keeps them; a change answers with the full list. */
export async function companionAutopilotRules(
  account: StoredAccount,
  change?: { save: Record<string, unknown> } | { toggle: string; enabled: boolean } | { deleteId: string }
): Promise<AutopilotRule[]> {
  const data = !change
    ? await bridgeCall(account, '/autopilot/list', {}, { idempotent: true })
    : 'save' in change
      ? await bridgeCall(account, '/autopilot/save', { rule: change.save })
      : 'toggle' in change
        ? await bridgeCall(account, '/autopilot/toggle', { id: change.toggle, enabled: change.enabled })
        : await bridgeCall(account, '/autopilot/delete', { id: change.deleteId })
  return Array.isArray(data.rules) ? (data.rules as AutopilotRule[]) : []
}

/** Has the desktop turn a plain-language description into a rule to review; nothing is saved. */
export async function compileCompanionRule(
  account: StoredAccount,
  prompt: string
): Promise<{ rule: Record<string, unknown>; usedAI: boolean }> {
  const data = await bridgeCall(account, '/autopilot/compile', { prompt }, { slowAnswerMs: 60_000 })
  return { rule: (data.rule || {}) as Record<string, unknown>, usedAI: data.usedAI === true }
}
