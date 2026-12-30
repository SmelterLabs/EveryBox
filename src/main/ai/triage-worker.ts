import type { GlassmailDB } from '../db/database'
import type { SecretStore } from '../security/secrets'
import type { Message, ThreadAIBundle, ThreadAIMeta } from '../../shared/types'
import { evaluateEmailDecisions, readDecisionApiKeys } from './decisions'
import { extractImplicitCalendarEvent } from './extract-event'
import { trackOperation } from '../diagnostics/stall-logger'
import { AIPreemptedError, BackgroundAILimitError, classifyAIError, UnattendedAINotAllowedError } from './provider'

const BACKFILL_MAX_AGE_MS = 14 * 24 * 3600_000
const DEBOUNCE_MS = 500
const MAX_BATCH_PER_PASS = 20
const DEFAULT_MAX_RETRY_ATTEMPTS = 3
const DEFAULT_RETRY_BASE_DELAY_MS = 2_000
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000

const TIER0_AUTOMATED_SENDER_RE =
  /^(no-?reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounce|newsletter|digest|marketing|promo|promotions?|offers?|deals?|notifications?|alerts?|updates?|automated|robot|system|weekly|daily|editors?|news|calendar-notification|drive-shares|comments-noreply)[@._-]/i

const TIER0_PROMO_RE =
  /\b(%\s*off|sale\s+ends|black\s+friday|cyber\s+monday|promo\s*code|coupon|discount|limited[\s-]time\s+offer|special\s+offer|flash\s+sale|save\s+\$?\d+|shop\s+now|free\s+shipping|unsubscribe)\b/i

const TIER0_SECURITY_RE =
  /\b(sign-?in\s+code|verification\s+code|one-?time\s+(?:code|passcode|password)|2fa|two-?factor|security\s+alert|unrecognized\s+device|new\s+sign-?in|password\s+reset|reset\s+your\s+password|login\s+attempt|(?:verify|confirm)\s+your\s+(?:account|identity|password)|(?:account|access)\s+(?:has\s+been\s+|is\s+|was\s+)?(?:suspended|locked|limited|restricted|disabled)|unusual\s+(?:activity|sign-?in))\b/i

function matchesSenderPattern(email: string, patterns: string[]): boolean {
  const lower = email.toLowerCase().trim()
  if (!lower) return false
  return patterns.some((raw) => {
    const entry = raw.toLowerCase().trim()
    if (!entry) return false
    return entry.startsWith('@') ? lower.endsWith(entry) : lower === entry
  })
}

// These rules know what automated mail looks like, not whether it is genuine: the sender writes every sign
// they go by. So a reason never vouches for the mail, and mail about account access (needsCheck) is only
// labelled here when no AI can be asked.
function classifyTier0FastReject(
  latestMsg: Message,
  vipSenders: string[]
): { bundle: ThreadAIBundle; reason: string; needsCheck?: boolean } | null {
  // Never fast-reject sent mail or VIP senders
  if (latestMsg.isSent) return null
  const fromEmail = (latestMsg.from?.email || '').toLowerCase().trim()
  if (fromEmail && matchesSenderPattern(fromEmail, vipSenders)) return null

  // 1. Explicit 2FA / sign-in code
  if (latestMsg.signInCode) {
    return { bundle: 'security', reason: 'Contains a sign-in code. Sender not checked.' }
  }

  const subjectAndSnippet = `${latestMsg.subject || ''} ${latestMsg.snippet || ''}`

  // 2. List-Unsubscribe header present
  if (latestMsg.unsubscribeUrl || latestMsg.unsubscribeMailto) {
    if (TIER0_SECURITY_RE.test(subjectAndSnippet)) {
      return { bundle: 'security', reason: 'About account access. Not checked for phishing.', needsCheck: true }
    }
    if (TIER0_PROMO_RE.test(subjectAndSnippet)) {
      return { bundle: 'promo', reason: 'Promotional email with unsubscribe.' }
    }
    return { bundle: 'newsletter', reason: 'Automated email with an unsubscribe link.' }
  }

  // 3. Automated / no-reply sender address
  if (fromEmail && TIER0_AUTOMATED_SENDER_RE.test(fromEmail)) {
    if (TIER0_SECURITY_RE.test(subjectAndSnippet)) {
      return { bundle: 'security', reason: 'About account access. Not checked for phishing.', needsCheck: true }
    }
    if (TIER0_PROMO_RE.test(subjectAndSnippet)) {
      return { bundle: 'promo', reason: 'Automated promotional message.' }
    }
    return { bundle: 'newsletter', reason: 'Automated notification or digest.' }
  }

  return null
}

interface QueuedThreadOpts {
  force: boolean
  skipAgeLimit: boolean
  attempts: number
  readyAt: number
}

export interface TriageWorkerOptions {
  debounceMs?: number
  maxRetryAttempts?: number
  retryBaseDelayMs?: number
  retryMaxDelayMs?: number
}

export class TriageWorker {
  private queue = new Map<string, QueuedThreadOpts>()
  private debounceTimer: NodeJS.Timeout | null = null
  private nextDrainAt = 0
  private draining = false
  private stopped = false
  private readonly debounceMs: number
  private readonly maxRetryAttempts: number
  private readonly retryBaseDelayMs: number
  private readonly retryMaxDelayMs: number

  constructor(
    private db: GlassmailDB,
    private secrets: SecretStore,
    private onUpdated: () => void,
    opts?: TriageWorkerOptions
  ) {
    this.debounceMs = opts?.debounceMs ?? DEBOUNCE_MS
    this.maxRetryAttempts = opts?.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS
    this.retryBaseDelayMs = opts?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
    this.retryMaxDelayMs = opts?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS
  }

  stop(): void {
    this.stopped = true
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.nextDrainAt = 0
    this.queue.clear()
  }

  enqueueThreads(
    threadIds: string[],
    opts?: { force?: boolean; skipAgeLimit?: boolean }
  ): void {
    if (this.stopped || threadIds.length === 0) return
    const force = Boolean(opts?.force)
    const skipAgeLimit = Boolean(opts?.skipAgeLimit || force)

    for (const id of threadIds) {
      if (!id) continue
      const existing = this.queue.get(id)
      if (existing) {
        existing.force = existing.force || force
        existing.skipAgeLimit = existing.skipAgeLimit || skipAgeLimit
        if (force) {
          existing.readyAt = 0
          existing.attempts = 0
        }
      } else {
        this.queue.set(id, { force, skipAgeLimit, attempts: 0, readyAt: 0 })
      }
    }

    this.scheduleDrain()
  }

  enqueueRecentInbox(limit = 40): void {
    if (this.stopped) return
    const settings = this.db.getSettings()
    if (settings.ai.decision?.enabled === false || settings.ai.decision?.provider === 'off') {
      return
    }
    const cutoff = Date.now() - BACKFILL_MAX_AGE_MS
    const inboxThreads = this.db.listThreads({ mailbox: 'inbox', limit })
    const sentThreads = this.db.listThreads({ mailbox: 'sent', limit: Math.min(15, limit) })
    const recentIds: string[] = []
    for (const t of [...inboxThreads, ...sentThreads]) {
      if (t.lastMessageAt >= cutoff) {
        recentIds.push(t.id)
      }
    }
    if (recentIds.length > 0) {
      this.enqueueThreads(recentIds, { force: false, skipAgeLimit: false })
    }
  }

  async classifyThreadNow(threadId: string, force = true): Promise<ThreadAIMeta | null> {
    const meta = await this.classifySingleThread(threadId, {
      force,
      skipAgeLimit: true,
      priority: 'interactive'
    })
    if (meta) {
      this.onUpdated()
    }
    return meta
  }

  private scheduleDrain(): void {
    if (this.stopped || this.queue.size === 0) return
    const now = Date.now()
    let earliestReadyAt = Number.POSITIVE_INFINITY
    for (const opts of this.queue.values()) {
      if (opts.readyAt < earliestReadyAt) earliestReadyAt = opts.readyAt
    }
    const waitMs =
      earliestReadyAt <= now ? this.debounceMs : Math.max(this.debounceMs, earliestReadyAt - now)
    const targetAt = now + waitMs

    // If a timer is already scheduled to fire sooner (or at the same time), keep it.
    if (this.debounceTimer && this.nextDrainAt <= targetAt) return
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.nextDrainAt = targetAt
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.nextDrainAt = 0
      void this.drainQueue()
    }, waitMs)
  }

  private async drainQueue(): Promise<void> {
    if (this.stopped || this.draining || this.queue.size === 0) return
    this.draining = true
    let updatedCount = 0

    try {
      const now = Date.now()
      const batch: [string, QueuedThreadOpts][] = []
      for (const entry of this.queue.entries()) {
        if (entry[1].readyAt <= now) {
          batch.push(entry)
          if (batch.length >= MAX_BATCH_PER_PASS) break
        }
      }
      for (const [threadId] of batch) {
        this.queue.delete(threadId)
      }

      for (let i = 0; i < batch.length; i++) {
        if (this.stopped) break
        const [threadId, opts] = batch[i]
        try {
          const meta = await trackOperation('ai:triage', () =>
            this.classifySingleThread(threadId, {
              force: opts.force,
              skipAgeLimit: opts.skipAgeLimit,
              priority: 'background'
            })
          )
          if (meta) {
            updatedCount++
          }
        } catch (err) {
          // Preempted by an interactive user request: requeue this thread and the remainder
          // of the batch cleanly without burning retry attempts, then yield.
          // At the daily limit the same, until the limit frees up: mail waits, none is dropped.
          if (err instanceof AIPreemptedError || err instanceof BackgroundAILimitError) {
            const requeueAt = Date.now() + Math.max(this.debounceMs, err.retryAfterMs ?? 0)
            for (let j = i; j < batch.length; j++) {
              const [remId, remOpts] = batch[j]
              const existing = this.queue.get(remId)
              this.queue.set(remId, {
                force: Boolean(existing?.force || remOpts.force),
                skipAgeLimit: Boolean(existing?.skipAgeLimit || remOpts.skipAgeLimit),
                attempts: existing ? Math.min(existing.attempts, remOpts.attempts) : remOpts.attempts,
                readyAt: Math.max(requeueAt, existing?.readyAt ?? 0)
              })
            }
            break
          }
          // Expected when the chosen provider is an agent CLI: incoming mail is not sent to it.
          if (err instanceof UnattendedAINotAllowedError) continue
          const classified = classifyAIError(err)
          if (classified.category === 'unattended-blocked') continue

          if (classified.category === 'transient') {
            const nextAttempt = opts.attempts + 1
            if (nextAttempt <= this.maxRetryAttempts) {
              const expDelay = this.retryBaseDelayMs * Math.pow(2, nextAttempt - 1)
              const delayMs = Math.min(
                this.retryMaxDelayMs,
                Math.max(expDelay, classified.retryAfterMs ?? 0)
              )
              const existing = this.queue.get(threadId)
              this.queue.set(threadId, {
                force: Boolean(existing?.force || opts.force),
                skipAgeLimit: Boolean(existing?.skipAgeLimit || opts.skipAgeLimit),
                attempts: nextAttempt,
                readyAt: Date.now() + delayMs
              })
              continue
            }
            console.warn('[EveryBox TriageWorker] dropping thread after max transient retries', {
              threadId,
              attempts: opts.attempts,
              maxRetryAttempts: this.maxRetryAttempts,
              category: classified.category,
              status: classified.status,
              error: classified.message
            })
            continue
          }

          console.warn('[EveryBox TriageWorker] classification failed permanently for thread', {
            threadId,
            category: classified.category,
            status: classified.status,
            error: classified.message
          })
        }
      }
    } finally {
      this.draining = false
      if (updatedCount > 0 && !this.stopped) {
        this.onUpdated()
      }
      if (this.queue.size > 0 && !this.stopped) {
        this.scheduleDrain()
      }
    }
  }

  private async classifySingleThread(
    threadId: string,
    opts: { force: boolean; skipAgeLimit: boolean; priority: 'interactive' | 'background' }
  ): Promise<ThreadAIMeta | null> {
    const settings = this.db.getSettings()
    const decisionCfg = settings.ai.decision
    if (decisionCfg?.enabled === false || decisionCfg?.provider === 'off') {
      return null
    }

    // Pre-check lightweight thread metadata (folder_role, age cutoff, existing thread_ai_meta)
    // before loading message bodies unless `opts.force === true`.
    let preloadedMeta: ReturnType<GlassmailDB['getThreadMetadata']> = null
    if (!opts.force) {
      if (typeof this.db.getThreadHeader === 'function') {
        const header = this.db.getThreadHeader(threadId)
        if (!header) return null
        if (['trash', 'junk', 'drafts'].includes(header.folderRole)) return null
        if (!opts.skipAgeLimit && header.lastMessageAt > 0 && Date.now() - header.lastMessageAt > BACKFILL_MAX_AGE_MS) {
          return null
        }
        if (header.lastMessageAt > 0) {
          const existingHeaderMeta = this.db.getThreadAiMeta(threadId)
          if (existingHeaderMeta && existingHeaderMeta.classifiedMsgAt === header.lastMessageAt && existingHeaderMeta.modelLabel) {
            return null
          }
        }
      }
      if (typeof this.db.getThreadMetadata === 'function') {
        preloadedMeta = this.db.getThreadMetadata(threadId)
        if (!preloadedMeta || preloadedMeta.messages.length === 0) return null
        if (['trash', 'junk', 'drafts'].includes(preloadedMeta.folderRole)) return null
      }
    }

    const baseDetail = preloadedMeta ?? this.db.getThreadDetail(threadId)
    if (!baseDetail || baseDetail.messages.length === 0) return null

    // Ignore drafts, trash, and junk during background triage unless explicitly forced
    if (!opts.force && ['trash', 'junk', 'drafts'].includes(baseDetail.folderRole)) {
      return null
    }

    // Use the latest non-draft message (falling back to latest message)
    const nonDrafts = baseDetail.messages.filter((m) => !m.isDraft)
    const latestMetaMsg =
      nonDrafts.length > 0 ? nonDrafts[nonDrafts.length - 1] : baseDetail.messages[baseDetail.messages.length - 1]
    if (!latestMetaMsg || latestMetaMsg.isDraft) return null

    const latestMsgAt = baseDetail.lastMessageAt || latestMetaMsg.date

    // Backfill age guard: never hammer APIs on initial sync of old history
    if (!opts.skipAgeLimit && Date.now() - latestMsgAt > BACKFILL_MAX_AGE_MS) {
      return null
    }

    // Skip if already classified at the exact same latest message timestamp
    const existing = this.db.getThreadAiMeta(threadId)
    if (!opts.force && existing && existing.classifiedMsgAt === latestMsgAt && existing.modelLabel) {
      return null
    }

    // Clear waiting_since if an inbound reply has arrived on a thread that was marked waiting
    if (!latestMetaMsg.isSent && baseDetail.waitingSince) {
      this.db.setThreadWaitingSince(threadId, null)
    }

    // Tier 0: deterministic 0-token fast-reject for automated/2FA/newsletter/promo mail (uses metadata only, 0 body reads)
    const vipSenders = settings.autopilot?.preDraftAlwaysSenders || []
    const fromEmail = (latestMetaMsg.from?.email || '').toLowerCase().trim()
    const senderProfile = fromEmail ? this.db.getSenderProfile(fromEmail) : null
    const isLearnedVip = senderProfile?.preference === 'vip'
    const tier0 = isLearnedVip ? null : classifyTier0FastReject(latestMetaMsg, vipSenders)
    const saveTier0 = (found: NonNullable<typeof tier0>): ThreadAIMeta => {
      const meta: ThreadAIMeta = {
        threadId,
        classifiedMsgAt: latestMsgAt,
        bundle: found.bundle,
        urgency: 0,
        needsReply: false,
        replyConfidence: 0,
        autoDraftWorthy: false,
        aiReason: found.reason,
        hasImplicitEvent: false,
        implicitEvent: null,
        // Not a verdict: with the label below, 0 means nobody assessed it
        phishingRisk: 0,
        matchedRuleIds: [],
        modelLabel: 'tier0-rules',
        updatedAt: Date.now()
      }
      this.db.upsertThreadAiMeta(meta)
      return meta
    }
    // Someone who asks for a mail to be classified again wants more than the same fixed answer
    if (tier0 && !tier0.needsCheck && opts.priority === 'background') return saveTier0(tier0)

    // Load full body + calendar invite only once the thread actually reaches Tier 1A Decision AI
    const detail = preloadedMeta ? this.db.getThreadDetail(threadId) : baseDetail
    if (!detail || detail.messages.length === 0) return null
    const fullNonDrafts = detail.messages.filter((m) => !m.isDraft)
    const latestMsg =
      fullNonDrafts.length > 0 ? fullNonDrafts[fullNonDrafts.length - 1] : detail.messages[detail.messages.length - 1]
    if (!latestMsg || latestMsg.isDraft) return null

    // Gather enabled Autopilot rules with semantic aiPrompt to evaluate in the same single pass
    const aiRules = this.db
      .listAutopilotRules()
      .filter((r) => r.enabled && Boolean(r.conditions.aiPrompt?.trim()))
      .map((r) => ({ id: r.id, prompt: r.conditions.aiPrompt!.trim() }))

    const apiKeys = readDecisionApiKeys(this.secrets)

    // Tier 1A: Single-pass Decision AI classification
    const decision = await evaluateEmailDecisions(
      {
        threadId,
        subject: latestMsg.subject || detail.subject,
        fromName: latestMsg.from?.name || '',
        fromEmail: latestMsg.from?.email || '',
        toEmails: (latestMsg.to || []).map((a) => a.email).filter(Boolean),
        dateMs: latestMsg.date,
        snippet: latestMsg.snippet || detail.snippet,
        bodyText: latestMsg.bodyText,
        isSent: latestMsg.isSent,
        hasCalendarInvite: Boolean(latestMsg.calendarInvite),
        hasUnsubscribe: Boolean(latestMsg.unsubscribeUrl || latestMsg.unsubscribeMailto),
        signInCode: latestMsg.signInCode,
        accountEmail: detail.accountEmail,
        rules: aiRules,
        priority: opts.priority
      },
      settings.ai,
      apiKeys,
      this.secrets
    ).catch((err) => {
      if (!tier0 || classifyAIError(err).category === 'transient') throw err
      return null
    })
    if (!decision) return tier0 && saveTier0(tier0)

    // Outbound Sent-mail Waiting-On tracking
    if (latestMsg.isSent) {
      if (decision.expectsReply === true) {
        this.db.setThreadWaitingSince(threadId, latestMsg.date)
      } else if (decision.expectsReply === false) {
        this.db.setThreadWaitingSince(threadId, null)
      }
    }

    const boostedUrgency: 0 | 1 | 2 | 3 =
      isLearnedVip && decision.needsReply && decision.urgency < 2 ? 2 : decision.urgency

    const meta: ThreadAIMeta = {
      threadId,
      classifiedMsgAt: latestMsgAt,
      bundle: decision.bundle,
      urgency: boostedUrgency,
      needsReply: decision.needsReply,
      replyConfidence: decision.replyConfidence,
      autoDraftWorthy: decision.autoDraftWorthy,
      aiReason: decision.aiReason,
      hasImplicitEvent: decision.hasImplicitEvent,
      implicitEvent: null,
      phishingRisk: decision.phishingRisk,
      expectsReply: decision.expectsReply,
      matchedRuleIds: decision.matchedRuleIds,
      modelLabel: decision.modelLabel,
      updatedAt: Date.now()
    }
    this.db.upsertThreadAiMeta(meta)

    // Persist per-rule verdicts (both matched and unmatched) into autopilot_rule_answers
    // so Autopilot reuses them directly without needing a matchedRuleIds fallback.
    if (aiRules.length > 0) {
      const matchedRuleSet = new Set(decision.matchedRuleIds)
      for (const rule of aiRules) {
        this.db.saveRuleAiAnswer(rule.id, threadId, rule.prompt, latestMsgAt, matchedRuleSet.has(rule.id))
      }
    }

    // Tier 1B: Conditional implicit calendar event extraction
    if (decision.hasImplicitEvent && !latestMsg.calendarInvite) {
      try {
        const extracted = await extractImplicitCalendarEvent(
          {
            subject: latestMsg.subject || detail.subject,
            fromName: latestMsg.from?.name,
            fromEmail: latestMsg.from?.email,
            dateMs: latestMsg.date,
            bodySnippet: latestMsg.bodyText || latestMsg.snippet || detail.snippet,
            priority: opts.priority
          },
          settings.ai,
          this.secrets
        )
        if (extracted) {
          meta.implicitEvent = extracted
          meta.updatedAt = Date.now()
          this.db.upsertThreadAiMeta(meta)
        }
      } catch (err) {
        console.warn('[EveryBox TriageWorker] implicit event extraction failed:', err)
      }
    }

    return meta
  }
}
