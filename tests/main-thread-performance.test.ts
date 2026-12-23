import { pairAsPhone } from './pairing-helper'
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { ingestIcsText } from '../src/main/calendar/caldav-sync'
import { recordHabitForThreadMetadata } from '../src/main/ai/habits'
import { CompanionBridge } from '../src/main/companion/bridge'
import { StallDiagnosticsLogger, type UnresponsiveWindowTarget } from '../src/main/diagnostics/stall-logger'
import {
  hashCompanionMessageId,
  openCompanionReply,
  sealCompanionRequest
} from '../packages/shared/src/companion'
import type { Account, CalendarEvent } from '../src/shared/types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeAccount(id = 'acc-1'): Account {
  return {
    id,
    provider: 'gmail',
    name: 'Work',
    email: 'user@example.com',
    color: '#3b82f6',
    signatureHtml: '',
    isEnabled: true,
    calendarEnabled: true,
    syncStatus: 'idle',
    isDemo: false
  }
}

function makeCalEvent(
  accountId: string,
  calendarId: string,
  idx: number,
  source: CalendarEvent['source'] = 'google'
): Omit<CalendarEvent, 'accountColor' | 'accountEmail'> {
  const startAt = Date.UTC(2026, 6, 1, 9, 0, 0) + idx * 3600_000
  return {
    id: `${accountId}|${source}|${calendarId}|ev-${idx}`,
    accountId,
    calendarId,
    calendarName: 'Primary',
    remoteId: `ev-${idx}`,
    title: `Event ${idx}`,
    description: `Description ${idx}`,
    location: 'Room A',
    startAt,
    endAt: startAt + 1800_000,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source,
    readOnly: false
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup errors on Windows
    }
  }
})

describe('Transactional calendar sync batching', () => {
  it('replaces calendar events by source in a single SQLite transaction', () => {
    const dir = makeTempDir('everybox-cal-tx-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-gcal')
      db.upsertAccount(account)
      db.upsertCalendarEvent(makeCalEvent(account.id, 'primary', 999, 'google'))
      db.upsertCalendarEvent(makeCalEvent(account.id, 'local-cal', 1, 'local'))

      const execSpy = vi.spyOn(db.db, 'exec')
      const batch = Array.from({ length: 40 }, (_, i) => makeCalEvent(account.id, 'primary', i, 'google'))
      db.replaceCalendarEventsBySource(account.id, 'google', batch)

      const begins = execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')
      const commits = execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')
      expect(begins).toHaveLength(1)
      expect(commits).toHaveLength(1)

      const stored = db.listCalendarEvents(0, Number.MAX_SAFE_INTEGER, [account.id])
      expect(stored.filter((e) => e.source === 'google')).toHaveLength(40)
      expect(stored.find((e) => e.remoteId === 'ev-999')).toBeUndefined()
      expect(stored.filter((e) => e.source === 'local')).toHaveLength(1)
    } finally {
      db.db.close()
    }
  })

  it('replaces calendar events by calendarId in a single SQLite transaction', () => {
    const dir = makeTempDir('everybox-cal-id-tx-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-outlook')
      db.upsertAccount(account)
      db.upsertCalendarEvent(makeCalEvent(account.id, 'outlook:Calendar', 999, 'local'))
      db.upsertCalendarEvent(makeCalEvent(account.id, 'other-cal', 1, 'local'))

      const execSpy = vi.spyOn(db.db, 'exec')
      const batch = Array.from({ length: 25 }, (_, i) => makeCalEvent(account.id, 'outlook:Calendar', i, 'local'))
      db.replaceCalendarEventsByCalendarId(account.id, 'outlook:Calendar', batch)

      expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
      expect(execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)

      const stored = db.listCalendarEvents(0, Number.MAX_SAFE_INTEGER, [account.id])
      expect(stored.filter((e) => e.calendarId === 'outlook:Calendar')).toHaveLength(25)
      expect(stored.filter((e) => e.calendarId === 'other-cal')).toHaveLength(1)
    } finally {
      db.db.close()
    }
  })

  it('batches ICS ingest writes into a single SQLite transaction', () => {
    const dir = makeTempDir('everybox-ics-tx-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-ics')
      db.upsertAccount(account)

      const vevents = Array.from({ length: 15 }, (_, i) => [
        'BEGIN:VEVENT',
        `UID:ics-uid-${i}@example.com`,
        `DTSTART:20260701T${String(8 + (i % 10)).padStart(2, '0')}0000Z`,
        `DTEND:20260701T${String(9 + (i % 10)).padStart(2, '0')}0000Z`,
        `SUMMARY:ICS Event ${i}`,
        'END:VEVENT'
      ].join('\r\n'))
      const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...vevents, 'END:VCALENDAR'].join('\r\n')

      const execSpy = vi.spyOn(db.db, 'exec')
      const count = ingestIcsText(ics, account, 'ics-import:test', 'Imported', 'local', false, db)
      expect(count).toBe(15)
      expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
      expect(execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)
    } finally {
      db.db.close()
    }
  })

  it('rolls back replaceCalendarEvents cleanly when the writer throws', () => {
    const dir = makeTempDir('everybox-cal-rollback-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-rb')
      db.upsertAccount(account)
      db.upsertCalendarEvent(makeCalEvent(account.id, 'cal-1', 1, 'caldav'))

      expect(() =>
        db.replaceCalendarEvents(account.id, 'cal-1', 0, () => {
          throw new Error('simulated write error')
        })
      ).toThrow('simulated write error')

      const stored = db.listCalendarEvents(0, Number.MAX_SAFE_INTEGER, [account.id])
      expect(stored).toHaveLength(1)
      expect(stored[0].remoteId).toBe('ev-1')
    } finally {
      db.db.close()
    }
  })
})

describe('Metadata-only thread lookups and batched move/habit writes', () => {
  it('omits body_text and body_html in getThreadMetadata and fetches them selectively in getMessageBodies', () => {
    const dir = makeTempDir('everybox-meta-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-meta')
      db.upsertAccount(account)
      db.upsertMessageAndThread(
        {
          id: 'm-large-1',
          accountId: account.id,
          threadId: 't-large',
          remoteId: 'r-large-1',
          messageIdHeader: '<m-large-1@example.com>',
          from: { name: 'Sender', email: 'sender@example.com' },
          to: [{ name: 'User', email: 'user@example.com' }],
          cc: [],
          bcc: [],
          subject: 'Big message',
          snippet: 'Hello world',
          bodyText: 'A'.repeat(20_000),
          bodyHtml: `<p>${'B'.repeat(20_000)}</p>`,
          date: 1_700_000_000_000,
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
        'rt-large'
      )

      const meta = db.getThreadMetadata('t-large')
      expect(meta).not.toBeNull()
      expect(meta!.subject).toBe('Big message')
      expect(meta!.messages).toHaveLength(1)
      expect(meta!.messages[0].from.email).toBe('sender@example.com')
      expect(meta!.messages[0].bodyText).toBe('')
      expect(meta!.messages[0].bodyHtml).toBe('')

      const bodies = db.getMessageBodies(['m-large-1'])
      expect(bodies.get('m-large-1')?.bodyText).toHaveLength(20_000)
      expect(bodies.get('m-large-1')?.bodyHtml).toContain('BBBB')
    } finally {
      db.db.close()
    }
  })

  it('records habits and moves threads in one transaction without calling getThreadDetail', () => {
    const dir = makeTempDir('everybox-move-habit-')
    const db = new GlassmailDB(dir)
    try {
      const account = makeAccount('acc-habit')
      db.upsertAccount(account)
      db.upsertMessageAndThread(
        {
          id: 'm-h1',
          accountId: account.id,
          threadId: 't-h1',
          remoteId: 'r-h1',
          messageIdHeader: '<m-h1@example.com>',
          from: { name: 'Newsletter', email: 'news@example.com' },
          to: [{ name: 'User', email: 'user@example.com' }],
          cc: [],
          bcc: [],
          subject: 'Weekly Digest',
          snippet: 'Top stories',
          bodyText: 'Large newsletter text',
          bodyHtml: '<p>Large newsletter html</p>',
          date: 1_700_000_000_000,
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
          trackersBlocked: 0
        },
        'rt-h1'
      )

      const detailSpy = vi.spyOn(db, 'getThreadDetail')
      const metaSpy = vi.spyOn(db, 'getThreadMetadata')
      const execSpy = vi.spyOn(db.db, 'exec')

      const prefetched = db.getThreadMetadata('t-h1', { includeDuplicates: true })
      expect(metaSpy).toHaveBeenCalledTimes(1)

      db.runTransaction(() => {
        db.moveThreads(['t-h1'], 'archive')
        recordHabitForThreadMetadata(db, 't-h1', 'archive', { threadMetadata: prefetched })
      })

      expect(detailSpy).not.toHaveBeenCalled()
      // Prefetched metadata was reused — no second lookup
      expect(metaSpy).toHaveBeenCalledTimes(1)
      // moveThreads + habit writes committed in a single outer transaction
      expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN')).toHaveLength(1)
      expect(execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(1)

      const profile = db.getSenderProfile('news@example.com')
      expect(profile).not.toBeNull()
      expect(profile!.archivedUnreadCount).toBe(1)
    } finally {
      db.db.close()
    }
  })
})

describe('Companion Bridge /sync body omission & non-blocking lastSeenAt', () => {
  type Handler = { handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> }

  let server: Server | null = null

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = null
    }
  })

  async function postCompanion(port: number, payload: unknown): Promise<{ status: number; body: string }> {
    const data = JSON.stringify(payload)
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/companion',
          method: 'POST',
          headers: {
            Host: `127.0.0.1:${port}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data)
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }))
        }
      )
      req.on('error', reject)
      req.end(data)
    })
  }

  it('skips getMessageBodies for knownMessageHashes and never rewrites secrets on touchDeviceLastSeen', async () => {
    const kvStore = new Map<string, string>([['companion_bridge_enabled', '1']])
    const secretValues = new Map<string, string>()
    const secretsSetSpy = vi.fn((k: string, v: string) => {
      secretValues.set(k, v)
    })

    const account = makeAccount('acc-1')
    const baseThread = {
      id: 't-1',
      accountId: 'acc-1',
      subject: 'Sync test',
      snippet: 'Preview',
      folderRole: 'inbox',
      isRead: false,
      isStarred: false,
      messageCount: 1,
      lastMessageAt: 1000,
      hasAttachments: false,
      category: 'people',
      latestFrom: { name: 'Alex', email: 'alex@example.com' },
      messages: [
        {
          id: 'm-1',
          remoteId: 'r-1',
          messageIdHeader: '<m-1@example.com>',
          from: { name: 'Alex', email: 'alex@example.com' },
          to: [],
          subject: 'Sync test',
          snippet: 'Preview',
          bodyText: '',
          bodyHtml: '',
          date: 1000,
          isRead: false,
          isStarred: false,
          isSent: false,
          attachments: []
        }
      ]
    }

    const getThreadDetailSpy = vi.fn(() => {
      throw new Error('getThreadDetail should not be called when getThreadMetadata is available')
    })
    const getThreadMetadataSpy = vi.fn((id: string) => (id === 't-1' ? baseThread : null))
    const getMessageBodiesSpy = vi.fn((ids: string[]) => {
      const map = new Map<string, { bodyText: string; bodyHtml: string }>()
      for (const id of ids) {
        if (id === 'm-1') {
          map.set('m-1', { bodyText: 'Full plain body', bodyHtml: '<p>Full HTML body</p>' })
        }
      }
      return map
    })

    const db = {
      getRawKv: (k: string) => kvStore.get(k) ?? null,
      setRawKv: (k: string, v: string) => void kvStore.set(k, v),
      listAccounts: () => [account],
      getAccount: (id: string) => (id === 'acc-1' ? account : undefined),
      listThreads: ({ mailbox }: { mailbox?: string }) => (mailbox === 'inbox' ? [baseThread] : []),
      getThreadDetail: getThreadDetailSpy,
      getThreadMetadata: getThreadMetadataSpy,
      getMessageBodies: getMessageBodiesSpy,
      listCalendarEvents: () => []
    }
    const secrets = {
      get: (k: string) => secretValues.get(k) ?? null,
      set: secretsSetSpy,
      delete: (k: string) => void secretValues.delete(k)
    }
    const syncManager = {
      syncThreadMutationToRemote: async () => undefined
    }

    const bridge = new CompanionBridge(db as never, secrets as never, syncManager as never, () => undefined)
    ;(bridge as unknown as { start(): void }).start = () => undefined
    server = createServer((req, res) => void (bridge as unknown as Handler).handleRequest(req, res))
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port

    const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))
    const callBridge = async (
      secretKey: string,
      deviceId: string | undefined,
      path: string,
      body: Record<string, unknown> = {}
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const envelope = sealCompanionRequest(secretKey, deviceId, path, body, Date.now(), random)
      const res = await postCompanion(port, envelope)
      const reply = openCompanionReply(secretKey, envelope.n, JSON.parse(res.body))
      return reply ? { status: reply.status, body: reply.body } : { status: res.status, body: JSON.parse(res.body) }
    }

    // Pair device
    const pairing = bridge.generatePairingCode()
    const secret = new URL(pairing.link).searchParams.get('s') ?? ''
    const pairRes = await pairAsPhone(
      bridge,
      async (device, path, body) => {
        const reply = await callBridge(device.secret, undefined, path, body)
        return { status: reply.status, json: reply.body }
      },
      secret,
      { deviceName: 'Test Phone', phoneId: 'phone-1' }
    )
    expect(pairRes.status).toBe(200)
    const deviceId = String(pairRes.json.deviceId)
    const deviceKey = String(pairRes.json.deviceKey)

    // Clear spy calls after pairing
    secretsSetSpy.mockClear()

    // 1. /sync with knownMessageHashes matching m-1 -> zero body reads!
    const syncRes1 = await callBridge(deviceKey, deviceId, '/sync', {
      accountId: 'acc-1',
      knownMessageHashes: [hashCompanionMessageId('m-1')]
    })
    expect(syncRes1.status).toBe(200)
    const syncThreads1 = syncRes1.body.threads as Array<{
      messages: Array<{ bodyOmitted: boolean; bodyText: string; bodyHtml: string }>
    }>
    expect(syncThreads1[0].messages[0].bodyOmitted).toBe(true)
    expect(syncThreads1[0].messages[0].bodyText).toBe('')
    expect(syncThreads1[0].messages[0].bodyHtml).toBe('')
    expect(getThreadDetailSpy).not.toHaveBeenCalled()
    expect(getThreadMetadataSpy).toHaveBeenCalledTimes(1)
    expect(getMessageBodiesSpy).not.toHaveBeenCalled()

    // 2. /sync without knownMessageHashes -> fetches body via getMessageBodies only
    const syncRes2 = await callBridge(deviceKey, deviceId, '/sync', { accountId: 'acc-1' })
    expect(syncRes2.status).toBe(200)
    const syncThreads2 = syncRes2.body.threads as Array<{
      messages: Array<{ bodyOmitted: boolean; bodyText: string; bodyHtml: string }>
    }>
    expect(syncThreads2[0].messages[0].bodyOmitted).toBe(false)
    expect(syncThreads2[0].messages[0].bodyText).toBe('Full plain body')
    expect(syncThreads2[0].messages[0].bodyHtml).toBe('<p>Full HTML body</p>')
    expect(getThreadDetailSpy).not.toHaveBeenCalled()
    expect(getMessageBodiesSpy).toHaveBeenCalledWith(['m-1'], expect.any(Number))

    // 3. touchDeviceLastSeen never calls secrets.set; persists via kv_settings after deferred tick
    expect(secretsSetSpy).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(secretsSetSpy).not.toHaveBeenCalled()
    const storedLastSeen = kvStore.get('companion_device_last_seen')
    expect(storedLastSeen).toBeDefined()
    const parsedLastSeen = JSON.parse(storedLastSeen!) as Record<string, number>
    expect(parsedLastSeen[deviceId]).toBeGreaterThan(0)

    bridge.stop()
  })
})

describe('StallDiagnosticsLogger', () => {
  it('logs stalls only at or above threshold, includes operation tags, and handles pause/resume', () => {
    const dir = makeTempDir('everybox-stall-')
    let monoNow = 10_000
    const wallNow = Date.UTC(2026, 6, 1, 12, 0, 0)

    const logger = new StallDiagnosticsLogger({
      logDir: dir,
      thresholdMs: 2_000,
      checkIntervalMs: 500,
      now: () => monoNow,
      wallNow: () => wallNow,
      memoryUsage: () => ({ rss: 256 * 1024 * 1024, heapUsed: 80 * 1024 * 1024 })
    })

    logger.start()

    // Below threshold: 500ms interval + 1999ms drift = 2499ms elapsed -> should not log
    monoNow += 2_499
    expect(logger.checkTick()).toBe(1_999)
    expect(existsSync(logger.getLogPath())).toBe(false)

    // At/above threshold with an active operation tag
    const endOp = logger.beginOperation('calendar:sync-periodic')
    monoNow += 2_950 // 500ms interval + 2450ms drift
    expect(logger.checkTick()).toBe(2_450)
    endOp()

    const contents = readFileSync(logger.getLogPath(), 'utf8')
    expect(contents).toContain('[main-stall]')
    expect(contents).toContain('driftMs=2450')
    expect(contents).toContain('activeOp=calendar:sync-periodic')
    expect(contents).toContain('rssMB=256')
    expect(contents).toContain('heapUsedMB=80')

    // Pause across simulated system sleep should not log a stall
    logger.pause()
    monoNow += 3_600_000
    expect(logger.checkTick()).toBe(0)
    logger.resume()
    monoNow += 500
    expect(logger.checkTick()).toBe(0)

    const lines = readFileSync(logger.getLogPath(), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    logger.stop()
  })

  it('logs BrowserWindow unresponsive and responsive events with duration', () => {
    const dir = makeTempDir('everybox-stall-win-')
    let monoNow = 1_000
    const listeners = new Map<string, () => void>()
    const fakeWin: UnresponsiveWindowTarget = {
      on(event, listener) {
        listeners.set(event, listener)
      }
    }

    const logger = new StallDiagnosticsLogger({
      logDir: dir,
      now: () => monoNow,
      wallNow: () => Date.UTC(2026, 6, 1, 12, 0, 0)
    })
    logger.attachWindow(fakeWin, 'main')

    listeners.get('unresponsive')?.()
    monoNow += 4_200
    listeners.get('responsive')?.()

    const lines = readFileSync(logger.getLogPath(), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('[window-unresponsive] window=main')
    expect(lines[1]).toContain('[window-responsive] window=main durationMs=4200')
  })

  it('rotates and caps log file size under maxFileBytes', () => {
    const dir = makeTempDir('everybox-stall-cap-')
    const maxFileBytes = 1024
    const logger = new StallDiagnosticsLogger({
      logDir: dir,
      maxFileBytes,
      wallNow: () => Date.UTC(2026, 6, 1, 12, 0, 0)
    })

    for (let i = 0; i < 40; i++) {
      logger.recordEvent('main-stall', { driftMs: 2500 + i })
    }

    expect(existsSync(logger.getLogPath())).toBe(true)
    expect(existsSync(logger.getBackupPath())).toBe(true)
    expect(statSync(logger.getLogPath()).size).toBeLessThanOrEqual(maxFileBytes)
    expect(statSync(logger.getBackupPath()).size).toBeLessThanOrEqual(maxFileBytes)
  })
})
