import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const phoneSecrets = vi.hoisted(() => new Map<string, string>())
vi.mock('expo-crypto', async () => {
  const { randomBytes: rb } = await import('crypto')
  return { getRandomBytes: (n: number) => new Uint8Array(rb(n)) }
})
vi.mock('../apps/mobile/modules/everybox-mail-native/src', async () => {
  const { nodePostJson } = await import('./support/nativePost')
  return {
    getSecret: async (k: string) => phoneSecrets.get(k) ?? null,
    setSecret: async (k: string, v: string) => void phoneSecrets.set(k, v),
    cancelPost: () => undefined,
    postJson: (url: string, json: string, connectMs: number, totalMs: number) =>
      nodePostJson(url, json, connectMs, totalMs)
  }
})
vi.mock('@everybox/shared', () => import('../packages/shared/src/index'))
vi.mock('@everybox/shared/companion', () => import('../packages/shared/src/companion'))

import { GlassmailDB } from '../src/main/db/database'
import {
  COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX,
  COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS,
  CompanionBridge,
  companionUploadStorageName
} from '../src/main/companion/bridge'
import { actOnCompanionSubscription, companionSecretKey, listCompanionSubscriptions } from '../apps/mobile/src/sync/companionClient'
import { httpsUrlOnly } from '../apps/mobile/src/data/workflowLogic'
import { sealCompanionReply, openCompanionRequest } from '../packages/shared/src/companion'
import type { Account, AutopilotRule, SendEmailPayload } from '../src/shared/types'

type RouteCaller = {
  route(
    path: string,
    body: Record<string, unknown>,
    phone?: { deviceId?: string; onAnswered?: (then: () => void) => void }
  ): Promise<{ status: number; body: Record<string, unknown> }>
}

const DAY = 86_400_000

function makeAccount(overrides: Partial<Account> = {}): Account {
  return {
    id: 'acc-work',
    provider: 'imap',
    name: 'Alex Morgan',
    email: 'alex@studio.example',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    ...overrides
  } as Account
}

describe('Companion Bridge hardening: uploads, HTTPS unsubscribe, and destructive rate limits', () => {
  let tempDir: string
  let uploadDir: string
  let db: GlassmailDB
  let bridge: CompanionBridge
  let router: RouteCaller
  let sentPayloads: SendEmailPayload[]
  let sendResult: { ok: boolean; scheduledId?: string; error?: string }
  let sendingScheduledIds: Set<string>

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'everybox-bridge-harden-'))
    uploadDir = join(tempDir, 'uploads')
    db = new GlassmailDB(tempDir)
    db.upsertAccount(makeAccount())
    sentPayloads = []
    sendResult = { ok: true }
    sendingScheduledIds = new Set()

    const secretMap = new Map<string, string>()
    const secrets = {
      get: (k: string) => secretMap.get(k) ?? null,
      set: (k: string, v: string) => void secretMap.set(k, v),
      delete: (k: string) => void secretMap.delete(k)
    }
    const syncManager = {
      sendEmail: async (payload: SendEmailPayload) => {
        sentPayloads.push(payload)
        return sendResult
      },
      isSendingScheduled: (id: string) => sendingScheduledIds.has(id),
      syncThreadMutationToRemote: async () => undefined
    }
    bridge = new CompanionBridge(db, secrets as never, syncManager as never, () => undefined)
    bridge.setFileAccess({ uploadDir, resolveAttachment: async () => ({ ok: false, error: 'none' }) })
    router = bridge as unknown as RouteCaller
  })

  afterEach(() => {
    vi.useRealTimers()
    bridge.stop()
    db.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const upload = (deviceId: string, uploadId: string, content: string, offset = 0) =>
    router.route(
      '/attachment/upload',
      { uploadId, offset, data: Buffer.from(content, 'utf8').toString('base64') },
      { deviceId, onAnswered: () => undefined }
    )

  describe('per-device upload isolation & scheduled-attachment protection', () => {
    it('isolates uploads by deviceId so devices cannot read, overwrite, or discard each other', async () => {
      const sharedId = 'upload-shared-001'
      expect((await upload('dev-alpha', sharedId, 'alpha-bytes')).status).toBe(200)
      expect((await upload('dev-beta', sharedId, 'beta-different')).status).toBe(200)

      const alphaFile = join(uploadDir, companionUploadStorageName('dev-alpha', sharedId))
      const betaFile = join(uploadDir, companionUploadStorageName('dev-beta', sharedId))
      expect(alphaFile).not.toBe(betaFile)
      expect(readFileSync(alphaFile, 'utf8')).toBe('alpha-bytes')
      expect(readFileSync(betaFile, 'utf8')).toBe('beta-different')

      // Device alpha uploads a private file; device beta cannot attach or discard it
      expect((await upload('dev-alpha', 'upload-only-a001', 'secret-doc')).status).toBe(200)
      const stealSend = await router.route(
        '/send',
        {
          accountId: 'acc-work',
          to: ['peer@studio.example'],
          subject: 'Steal',
          bodyText: 'Attempt',
          attachments: [{ uploadId: 'upload-only-a001', filename: 'secret.txt' }]
        },
        { deviceId: 'dev-beta', onAnswered: () => undefined }
      )
      expect(stealSend.status).toBe(400)
      expect(sentPayloads).toHaveLength(0)

      // Discarding from dev-beta does not delete dev-alpha's file
      const betaDiscard = await router.route(
        '/attachment/upload',
        { uploadId: 'upload-only-a001', discard: true },
        { deviceId: 'dev-beta', onAnswered: () => undefined }
      )
      expect(betaDiscard.status).toBe(200)
      const alphaOnlyFile = join(uploadDir, companionUploadStorageName('dev-alpha', 'upload-only-a001'))
      expect(existsSync(alphaOnlyFile)).toBe(true)

      // dev-alpha can still send its own attachment cleanly
      const alphaSend = await router.route(
        '/send',
        {
          accountId: 'acc-work',
          to: ['peer@studio.example'],
          subject: 'Legit',
          bodyText: 'Attached',
          attachments: [{ uploadId: 'upload-only-a001', filename: 'secret.txt', mimeType: 'text/plain' }]
        },
        { deviceId: 'dev-alpha', onAnswered: () => undefined }
      )
      expect(alphaSend.status).toBe(200)
      expect(sentPayloads).toHaveLength(1)
      expect(sentPayloads[0].attachments?.[0]?.localPath).toBe(alphaOnlyFile)
      expect(existsSync(alphaOnlyFile)).toBe(false)
    })

    it('rejects discard and offset-0 overwrite with HTTP 409 when referenced by a pending or sending scheduled email', async () => {
      const uploadId = 'upload-sched-001'
      expect((await upload('dev-alpha', uploadId, 'original-contract')).status).toBe(200)
      const filePath = join(uploadDir, companionUploadStorageName('dev-alpha', uploadId))

      db.insertScheduledEmail({
        id: 'sched-pending-1',
        accountId: 'acc-work',
        to: ['client@studio.example'],
        cc: [],
        bcc: [],
        subject: 'Scheduled',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        attachments: [
          {
            id: `upload-${uploadId}`,
            filename: 'contract.pdf',
            mimeType: 'application/pdf',
            size: 17,
            localPath: filePath
          }
        ],
        sendAt: Date.now() + DAY,
        status: 'pending',
        attempts: 0
      })

      // Attempting to discard returns 409 and preserves the file
      const discardRes = await router.route(
        '/attachment/upload',
        { uploadId, discard: true },
        { deviceId: 'dev-alpha', onAnswered: () => undefined }
      )
      expect(discardRes.status).toBe(409)
      expect(existsSync(filePath)).toBe(true)

      // Attempting to overwrite at offset 0 returns 409 and preserves original bytes
      const overwriteRes = await upload('dev-alpha', uploadId, 'tampered-bytes', 0)
      expect(overwriteRes.status).toBe(409)
      expect(readFileSync(filePath, 'utf8')).toBe('original-contract')

      // Even if status transitions to failed while actively sending, isSendingScheduled protects it
      db.updateScheduledStatus('sched-pending-1', 'failed')
      sendingScheduledIds.add('sched-pending-1')
      expect((await upload('dev-alpha', uploadId, 'tampered-2', 0)).status).toBe(409)
      expect(
        (
          await router.route(
            '/attachment/upload',
            { uploadId, discard: true },
            { deviceId: 'dev-alpha', onAnswered: () => undefined }
          )
        ).status
      ).toBe(409)
      sendingScheduledIds.delete('sched-pending-1')

      // Cancelling the scheduled email removes the device-scoped upload file cleanly
      const cancelRes = await router.route(
        '/scheduled/cancel',
        { id: 'sched-pending-1' },
        { deviceId: 'dev-alpha', onAnswered: () => undefined }
      )
      expect(cancelRes.status).toBe(200)
      expect(existsSync(filePath)).toBe(false)
    })

    it('sweeps stale device-scoped and legacy un-scoped uploads while preserving scheduled ones', async () => {
      mkdirSync(uploadDir, { recursive: true })
      const old = new Date(Date.now() - 5 * DAY)
      const staleScoped = companionUploadStorageName('dev-old', 'upload-stale-001')
      const keptScoped = companionUploadStorageName('dev-old', 'upload-kept-0001')
      const staleLegacy = 'upload-legacy-old'
      const keptLegacy = 'upload-legacy-kept'

      for (const name of [staleScoped, keptScoped, staleLegacy, keptLegacy]) {
        const p = join(uploadDir, name)
        writeFileSync(p, 'data')
        utimesSync(p, old, old)
      }

      db.insertScheduledEmail({
        id: 'sched-keep-both',
        accountId: 'acc-work',
        to: ['sam@studio.example'],
        cc: [],
        bcc: [],
        subject: 'Later',
        bodyHtml: '<p>Later</p>',
        bodyText: 'Later',
        attachments: [
          { id: 'upload-1', filename: 'a.txt', mimeType: 'text/plain', size: 4, localPath: join(uploadDir, keptScoped) },
          { id: 'upload-2', filename: 'b.txt', mimeType: 'text/plain', size: 4, localPath: join(uploadDir, keptLegacy) }
        ],
        sendAt: Date.now() + DAY,
        status: 'pending',
        attempts: 0
      })

      const freshId = 'upload-fresh-001'
      expect((await upload('dev-new', freshId, 'fresh')).status).toBe(200)
      const freshScoped = companionUploadStorageName('dev-new', freshId)
      expect(readdirSync(uploadDir).sort()).toEqual([freshScoped, keptLegacy, keptScoped].sort())
    })
  })

  describe('HTTPS-only unsubscribe URLs (desktop bridge + mobile)', () => {
    function storeSub(id: string, email: string, unsubscribeUrl?: string, unsubscribeMailto?: string): void {
      db.upsertMessageAndThread(
        {
          id,
          accountId: 'acc-work',
          threadId: `acc-work|t-${id}`,
          remoteId: id,
          messageIdHeader: `<${id}@lists.example>`,
          from: { name: 'Sender', email },
          to: [{ name: 'Alex', email: 'alex@studio.example' }],
          cc: [],
          bcc: [],
          subject: `Newsletter ${id}`,
          snippet: 'Hello',
          bodyText: 'Hello',
          bodyHtml: '<p>Hello</p>',
          date: Date.now(),
          isRead: false,
          isStarred: false,
          isDraft: false,
          isSent: false,
          folderRole: 'inbox',
          folderName: 'Inbox',
          labels: ['INBOX'],
          category: 'updates',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0,
          unsubscribeUrl,
          unsubscribeMailto
        },
        `t-${id}`
      )
    }

    it('drops plain http:// unsubscribe URLs on /subscriptions/list and /subscriptions/unsubscribe', async () => {
      storeSub('m-https', 'https@lists.example', 'https://lists.example/unsub')
      storeSub('m-http', 'http@lists.example', 'http://lists.example/unsub')
      storeSub('m-http-mailto', 'both@lists.example', 'http://lists.example/unsub', 'leave@lists.example')

      const listRes = await router.route('/subscriptions/list', {}, { deviceId: 'dev-a', onAnswered: () => undefined })
      expect(listRes.status).toBe(200)
      const subs = listRes.body.subscriptions as Array<{ senderEmail: string; unsubscribeUrl?: string; unsubscribeMailto?: string }>
      const byEmail = new Map(subs.map((s) => [s.senderEmail, s]))

      expect(byEmail.get('https@lists.example')?.unsubscribeUrl).toBe('https://lists.example/unsub')
      expect(byEmail.get('http@lists.example')?.unsubscribeUrl).toBeUndefined()
      expect(byEmail.get('both@lists.example')?.unsubscribeUrl).toBeUndefined()
      expect(byEmail.get('both@lists.example')?.unsubscribeMailto).toBe('leave@lists.example')

      // /subscriptions/unsubscribe allows https, rejects http-only with 400, and strips http when mailto exists
      const okHttps = await router.route(
        '/subscriptions/unsubscribe',
        { accountId: 'acc-work', senderEmail: 'https@lists.example' },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(okHttps.status).toBe(200)
      expect(okHttps.body.unsubscribeUrl).toBe('https://lists.example/unsub')

      const blockedHttp = await router.route(
        '/subscriptions/unsubscribe',
        { accountId: 'acc-work', senderEmail: 'http@lists.example' },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(blockedHttp.status).toBe(400)

      const mailtoFallback = await router.route(
        '/subscriptions/unsubscribe',
        { accountId: 'acc-work', senderEmail: 'both@lists.example' },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(mailtoFallback.status).toBe(200)
      expect(mailtoFallback.body.unsubscribeUrl).toBeUndefined()
      expect(mailtoFallback.body.unsubscribeMailto).toBe('leave@lists.example')
    })

    it('enforces httpsUrlOnly in mobile companionClient and subscriptions screen', async () => {
      const key = randomBytes(32).toString('base64url')
      const deviceId = 'phone-https-check'
      phoneSecrets.clear()

      let responseBody: Record<string, unknown> = {}
      const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
        let raw = ''
        req.on('data', (c) => (raw += c))
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          const opened = openCompanionRequest(parsed, (id) => (id === deviceId ? key : null), Date.now())!
          const sealed = sealCompanionReply(key, opened.nonce, { status: 200, body: responseBody }, (n) => new Uint8Array(randomBytes(n)))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(sealed))
        })
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as AddressInfo).port
      phoneSecrets.set(
        companionSecretKey('acc-phone'),
        JSON.stringify({ deviceId, key, desktopId: 'desk-1' })
      )
      const mobileAcc = {
        id: 'acc-phone',
        provider: 'companion',
        email: 'alex@studio.example',
        name: 'Work',
        color: '#3b82f6',
        icon: 'mail',
        imapHost: `http://127.0.0.1:${port}`,
        imapPort: port,
        username: 'acc-work',
        smtpHost: '',
        smtpPort: 0,
        calendarEnabled: true,
        isEnabled: true
      } as never

      try {
        responseBody = { ok: true, archived: 2, unsubscribeUrl: 'http://insecure.example/unsub', unsubscribeMailto: 'leave@insecure.example' }
        const stripped = await actOnCompanionSubscription(mobileAcc, {
          kind: 'unsubscribe',
          desktopAccountId: 'acc-work',
          senderEmail: 'news@insecure.example'
        })
        expect(stripped.unsubscribeUrl).toBeUndefined()
        expect(stripped.unsubscribeMailto).toBe('leave@insecure.example')

        responseBody = { ok: true, archived: 1, unsubscribeUrl: 'https://secure.example/unsub' }
        const allowed = await actOnCompanionSubscription(mobileAcc, {
          kind: 'unsubscribe',
          desktopAccountId: 'acc-work',
          senderEmail: 'news@secure.example'
        })
        expect(allowed.unsubscribeUrl).toBe('https://secure.example/unsub')

        responseBody = {
          ok: true,
          subscriptions: [
            { accountId: 'acc-work', senderEmail: 'a@x', senderName: 'A', count: 1, latestAt: 1, unsubscribeUrl: 'http://bad.example/u', threadIds: [] },
            { accountId: 'acc-work', senderEmail: 'b@x', senderName: 'B', count: 1, latestAt: 1, unsubscribeUrl: 'https://good.example/u', threadIds: [] }
          ]
        }
        const listed = await listCompanionSubscriptions(mobileAcc)
        expect(listed.map((s) => s.unsubscribeUrl)).toEqual([undefined, 'https://good.example/u'])
      } finally {
        server.close()
      }

      // Verify subscriptions.tsx openUnsubscribe guards Linking.openURL with httpsUrlOnly
      expect(httpsUrlOnly('http://example.com/unsub')).toBeUndefined()
      expect(httpsUrlOnly('javascript:alert(1)')).toBeUndefined()
      expect(httpsUrlOnly('https://example.com/unsub')).toBe('https://example.com/unsub')
      const screenSrc = readFileSync('apps/mobile/app/subscriptions.tsx', 'utf8')
      const openFnIdx = screenSrc.indexOf('const openUnsubscribe =')
      const linkingIdx = screenSrc.indexOf('Linking.openURL(', openFnIdx)
      const guardIdx = screenSrc.indexOf('httpsUrlOnly(g.unsubscribeUrl)', openFnIdx)
      expect(openFnIdx).toBeGreaterThan(0)
      expect(guardIdx).toBeGreaterThan(openFnIdx)
      expect(linkingIdx).toBeGreaterThan(guardIdx)
      expect(screenSrc).not.toContain('Linking.openURL(g.unsubscribeUrl)')
    })
  })

  describe('destructive bridge route per-device rate limiting', () => {
    it('rate-limits /calendar/delete, /autopilot/delete, and /mutate delete per device with HTTP 429', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const start = 1_800_000_000_000
      vi.setSystemTime(start)

      // Seed calendar events, autopilot rules, and trash threads for deletion
      for (let i = 0; i < COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX + 5; i++) {
        db.upsertCalendarEvent({
          id: `ev-${i}`,
          accountId: 'acc-work',
          calendarId: 'cal-1',
          calendarName: 'Work',
          remoteId: `rev-${i}`,
          title: `Meeting ${i}`,
          description: '',
          location: '',
          startAt: start + i * 1000,
          endAt: start + i * 1000 + 3600_000,
          allDay: false,
          attendees: [],
          status: 'confirmed',
          source: 'local',
          readOnly: false
        } as never)
        db.upsertAutopilotRule({
          id: `rule-${i}`,
          name: `Rule ${i}`,
          prompt: `Prompt ${i}`,
          enabled: true,
          conditions: { senderContains: '@studio.example' },
          actions: [{ type: 'archive' }],
          createdAt: start,
          runCount: 0,
          lastRunAt: null,
          source: 'manual'
        } as unknown as AutopilotRule)
        db.upsertMessageAndThread(
          {
            id: `trash-m-${i}`,
            accountId: 'acc-work',
            threadId: `acc-work|trash-t-${i}`,
            remoteId: `r-trash-${i}`,
            messageIdHeader: `<trash-${i}@studio.example>`,
            from: { name: 'Pat', email: 'pat@studio.example' },
            to: [{ name: 'Alex', email: 'alex@studio.example' }],
            cc: [],
            bcc: [],
            subject: `Trash ${i}`,
            snippet: 'old',
            bodyText: 'old',
            bodyHtml: '<p>old</p>',
            date: start + i,
            isRead: true,
            isStarred: false,
            isDraft: false,
            isSent: false,
            folderRole: 'trash',
            folderName: 'Trash',
            labels: [],
            category: 'people',
            hasAttachments: false,
            attachments: [],
            trackersBlocked: 0
          },
          `trash-t-${i}`
        )
      }

      // Also create an inbox thread to verify non-destructive /mutate actions are unaffected
      db.upsertMessageAndThread(
        {
          id: 'inbox-m-1',
          accountId: 'acc-work',
          threadId: 'acc-work|inbox-t-1',
          remoteId: 'r-inbox-1',
          messageIdHeader: '<inbox-1@studio.example>',
          from: { name: 'Pat', email: 'pat@studio.example' },
          to: [{ name: 'Alex', email: 'alex@studio.example' }],
          cc: [],
          bcc: [],
          subject: 'Keep',
          snippet: 'keep',
          bodyText: 'keep',
          bodyHtml: '<p>keep</p>',
          date: start,
          isRead: false,
          isStarred: false,
          isDraft: false,
          isSent: false,
          folderRole: 'inbox',
          folderName: 'Inbox',
          labels: ['INBOX'],
          category: 'people',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0
        },
        'inbox-t-1'
      )

      // Exercise all 3 destructive routes from dev-a up to the limit
      for (let i = 0; i < COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX; i++) {
        const mod = i % 3
        const res =
          mod === 0
            ? await router.route('/calendar/delete', { eventId: `ev-${i}` }, { deviceId: 'dev-a', onAnswered: () => undefined })
            : mod === 1
              ? await router.route('/autopilot/delete', { id: `rule-${i}` }, { deviceId: 'dev-a', onAnswered: () => undefined })
              : await router.route(
                  '/mutate',
                  { threadId: `acc-work|trash-t-${i}`, action: 'delete' },
                  { deviceId: 'dev-a', onAnswered: () => undefined }
                )
        expect(res.status).toBe(200)
      }

      // All 3 destructive routes now return HTTP 429 for dev-a
      const idx = COMPANION_DESTRUCTIVE_RATE_LIMIT_MAX
      const calBlocked = await router.route('/calendar/delete', { eventId: `ev-${idx}` }, { deviceId: 'dev-a', onAnswered: () => undefined })
      expect(calBlocked.status).toBe(429)
      expect(calBlocked.body.retryable).toBe(true)
      expect(typeof calBlocked.body.retryAfterMs).toBe('number')
      expect(Number(calBlocked.body.retryAfterMs)).toBeGreaterThanOrEqual(1_000)
      expect(Number(calBlocked.body.retryAfterMs)).toBeLessThanOrEqual(COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS)
      expect(String(calBlocked.body.error)).toMatch(/too many delete requests/i)

      const ruleBlocked = await router.route('/autopilot/delete', { id: `rule-${idx}` }, { deviceId: 'dev-a', onAnswered: () => undefined })
      expect(ruleBlocked.status).toBe(429)

      const mailBlocked = await router.route(
        '/mutate',
        { threadId: `acc-work|trash-t-${idx}`, action: 'delete' },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(mailBlocked.status).toBe(429)

      // Non-destructive actions from dev-a still succeed
      const nonDestructive = await router.route(
        '/mutate',
        { threadId: 'acc-work|inbox-t-1', action: 'read' },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(nonDestructive.status).toBe(200)
      const toggleRule = await router.route(
        '/autopilot/toggle',
        { id: `rule-${idx}`, enabled: false },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(toggleRule.status).toBe(200)

      // Another paired device (dev-b) has its own independent limit and succeeds
      const otherDev = await router.route(
        '/calendar/delete',
        { eventId: `ev-${idx}` },
        { deviceId: 'dev-b', onAnswered: () => undefined }
      )
      expect(otherDev.status).toBe(200)

      // After the sliding window expires, dev-a can delete again
      vi.setSystemTime(start + COMPANION_DESTRUCTIVE_RATE_LIMIT_WINDOW_MS + 1)
      const recovered = await router.route(
        '/autopilot/delete',
        { id: `rule-${idx}` },
        { deviceId: 'dev-a', onAnswered: () => undefined }
      )
      expect(recovered.status).toBe(200)
    })
  })
})
