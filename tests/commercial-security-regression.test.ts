// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import * as osActual from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AppSettings, Attachment, Message } from '../src/shared/types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const isolatedOsTmp = vi.hoisted(() => {
  const fsSync = require('fs') as typeof import('fs')
  const osSync = require('os') as typeof import('os')
  const pathSync = require('path') as typeof import('path')
  return {
    dir: fsSync.mkdtempSync(pathSync.join(osSync.tmpdir(), 'everybox-sec-suite-tmp-'))
  }
})

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return {
    ...actual,
    tmpdir: () => isolatedOsTmp.dir
  }
})

const tmpdir = () => isolatedOsTmp.dir

afterAll(() => {
  try {
    rmSync(isolatedOsTmp.dir, { recursive: true, force: true })
  } catch {
    // ignore cleanup race on Windows
  }
  void osActual
})

const electronState = vi.hoisted(() => ({
  userDataDir: '',
  dialogResponse: 0,
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown>(),
  appListeners: new Map<string, Array<(...args: unknown[]) => void>>(),
  readyPromise: Promise.resolve(),
  showMessageBoxMock: vi.fn(),
  getFileIconMock: vi.fn()
}))

vi.mock('electron', () => {
  const fakeWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    setIcon: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    once: vi.fn(),
    on: vi.fn(),
    loadFile: vi.fn(),
    loadURL: vi.fn(),
    flashFrame: vi.fn(),
    webContents: {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => false
    }
  }
  class BrowserWindowMock {
    constructor() {
      return fakeWindow as unknown as BrowserWindowMock
    }
    static fromWebContents = vi.fn(() => fakeWindow)
    static getFocusedWindow = vi.fn(() => fakeWindow)
    static getAllWindows = vi.fn(() => [fakeWindow])
  }
  class NotificationMock {
    show = vi.fn()
    static isSupported = () => false
  }
  return {
    app: {
      isPackaged: true,
      getAppPath: () => process.cwd(),
      getVersion: () => '0.2.1',
      getSystemLocale: () => 'en-US',
      getPath: () => electronState.userDataDir,
      commandLine: { appendSwitch: vi.fn() },
      setAppUserModelId: vi.fn(),
      requestSingleInstanceLock: () => true,
      releaseSingleInstanceLock: vi.fn(),
      relaunch: vi.fn(),
      exit: vi.fn(),
      quit: vi.fn(),
      getFileIcon: (...args: unknown[]) => electronState.getFileIconMock(...args),
      on: (evt: string, cb: (...args: unknown[]) => void) => {
        const list = electronState.appListeners.get(evt) || []
        list.push(cb)
        electronState.appListeners.set(evt, list)
      },
      whenReady: () => electronState.readyPromise
    },
    BrowserWindow: BrowserWindowMock,
    clipboard: { writeText: vi.fn() },
    dialog: {
      showMessageBox: (...args: unknown[]) => electronState.showMessageBoxMock(...args),
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn()
    },
    ipcMain: {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
        electronState.ipcHandlers.set(channel, listener)
      }
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true })
    },
    Notification: NotificationMock,
    powerMonitor: { on: vi.fn() },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, '')
    },
    session: {
      defaultSession: {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        webRequest: {
          onHeadersReceived: vi.fn(),
          onBeforeRequest: vi.fn()
        }
      }
    },
    shell: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      showItemInFolder: vi.fn()
    }
  }
})

import { GlassmailDB } from '../src/main/db/database'
import { seedDemoDataIfEmpty } from '../src/main/db/seed'
import { handleToolCall, matchesHiddenSenderPattern } from '../src/main/mcp/tools'
import {
  FileIconLruCache,
  MAX_FILE_ICON_CACHE_ENTRIES,
  SAFE_FILE_ICON_EXTENSIONS
} from '../src/main/security/ipc-input'
import {
  AttachmentBar,
  clearAttachmentOsIconCache
} from '../src/renderer/src/components/AttachmentBar'
import { AutopilotView } from '../src/renderer/src/components/AutopilotView'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { PrivacySettingsSection } from '../src/renderer/src/components/settings/PrivacySettings'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { LocalAIStatus } from '../src/shared/types'

const realStoreSaveSettings = useAppStore.getState().saveSettings
import {
  formatLinkPreviewTitle,
  hasUrlUserInfo,
  linkifyElement,
  normalizeAnchorHttpHref,
  normalizeLinkHref
} from '../src/renderer/src/utils/linkify'

describe('1. MCP read_thread, listings & filtered counts — hiddenSenders across from/to/cc/bcc + subdomains', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-sec-mcp-'))
    db = new GlassmailDB(dir)
    seedDemoDataIfEmpty(db)
  })

  afterEach(() => {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const configureMcp = (mcp: Partial<AppSettings['mcp']>): void => {
    const current = db.getSettings()
    db.saveSettings({
      ...current,
      mcp: {
        ...current.mcp,
        enabled: true,
        hiddenFolders: [],
        hiddenAccountIds: [],
        hiddenSenders: [],
        ...mcp
      }
    })
  }

  const upsertThreadMessage = (
    threadKey: string,
    overrides: Partial<Message> & { id: string }
  ): string => {
    const account = db.listAccounts()[0]
    const fullThreadId = `${account.id}|${threadKey}`
    db.upsertMessageAndThread(
      {
        accountId: account.id,
        threadId: fullThreadId,
        remoteId: overrides.id,
        from: { name: 'Partner', email: 'partner@ally.example' },
        to: [{ name: 'Owner', email: account.email }],
        cc: [],
        bcc: [],
        subject: 'Quarterly review',
        snippet: 'Visible baseline text',
        bodyText: 'Visible baseline text',
        bodyHtml: '<p>Visible baseline text</p>',
        date: Date.now() - 60_000,
        isRead: false,
        isStarred: false,
        isDraft: false,
        isSent: false,
        folderRole: 'inbox',
        folderName: 'Inbox',
        labels: [],
        category: 'people',
        hasAttachments: false,
        attachments: [],
        trackersBlocked: 0,
        ...overrides
      },
      threadKey
    )
    return fullThreadId
  }

  it('matches angle-bracket addresses, bare domains, @domains, and nested subdomains without matching display-name spoofs', () => {
    expect(matchesHiddenSenderPattern('Payroll <alerts@sub.billing.corp.example>', '@corp.example')).toBe(true)
    expect(matchesHiddenSenderPattern('Payroll <alerts@sub.billing.corp.example>', 'corp.example')).toBe(true)
    expect(matchesHiddenSenderPattern('EXEC@CORP.EXAMPLE', '@corp.example')).toBe(true)
    expect(matchesHiddenSenderPattern('corp.example <partner@ally.example>', 'corp.example')).toBe(false)
    expect(matchesHiddenSenderPattern('corp.example <partner@ally.example>', '@corp.example')).toBe(false)
    expect(matchesHiddenSenderPattern('alerts@sub.corp.example', 'alerts@corp.example')).toBe(false)
    expect(matchesHiddenSenderPattern('alerts@notcorp.example', '@corp.example')).toBe(false)
    expect(matchesHiddenSenderPattern('alerts@corp.example.evil.test', 'corp.example')).toBe(false)
    expect(matchesHiddenSenderPattern('alerts@corp.example', '@')).toBe(false)
    expect(matchesHiddenSenderPattern('', '@corp.example')).toBe(false)
  })

  it('blocks read_thread, search_mail, overview, and list_waiting when a hidden subdomain participant appears in from, to, cc, or bcc of any message in a multi-message thread', () => {
    const account = db.listAccounts()[0]

    const fromThread = upsertThreadMessage('multi-from', {
      id: 'mf-1',
      subject: 'Alpha acquisition',
      bodyText: 'uniquekeywordfrom1',
      date: Date.now() - 180_000
    })
    upsertThreadMessage('multi-from', {
      id: 'mf-2',
      subject: 'Re: Alpha acquisition',
      from: { name: 'Legal Alerts', email: 'notice@alerts.counsel.example' },
      bodyText: 'Confidential note',
      date: Date.now() - 120_000
    })
    upsertThreadMessage('multi-from', {
      id: 'mf-3',
      subject: 'Re: Alpha acquisition',
      bodyText: 'Follow-up from visible partner',
      date: Date.now() - 60_000
    })

    const toThread = upsertThreadMessage('waiting-to', {
      id: 'wt-1',
      subject: 'Beta term sheet',
      from: { name: account.name, email: account.email },
      to: [{ name: 'Subdomain Counsel', email: 'review@deals.counsel.example' }],
      bodyText: 'uniquekeywordto1',
      isSent: true,
      isRead: true,
      folderRole: 'sent',
      folderName: 'Sent'
    })

    const ccThread = upsertThreadMessage('multi-cc', {
      id: 'mc-1',
      subject: 'Gamma audit',
      bodyText: 'uniquekeywordcc1',
      date: Date.now() - 120_000
    })
    upsertThreadMessage('multi-cc', {
      id: 'mc-2',
      subject: 'Re: Gamma audit',
      cc: [{ name: 'Tax Subdomain', email: 'audit@tax.counsel.example' }],
      bodyText: 'Copied tax advisor',
      date: Date.now() - 60_000
    })

    const bccThread = upsertThreadMessage('multi-bcc', {
      id: 'mb-1',
      subject: 'Delta settlement',
      bcc: [{ name: 'Litigation Subdomain', email: 'desk@litigation.counsel.example' }],
      bodyText: 'uniquekeywordbcc1'
    })

    const spoofedDisplayThread = upsertThreadMessage('spoofed-display-only', {
      id: 'sd-1',
      subject: 'Safe partner note',
      from: { name: 'counsel.example', email: 'partner@ally.example' },
      bodyText: 'uniquekeywordsafe1'
    })

    for (const pattern of ['@counsel.example', 'COUNSEL.EXAMPLE']) {
      configureMcp({ hiddenSenders: [pattern] })

      for (const hiddenTid of [fromThread, toThread, ccThread, bccThread]) {
        expect(handleToolCall(db, 'read_thread', { thread_id: hiddenTid })).toEqual({
          error: 'Thread not found or hidden.'
        })
      }

      for (const kw of ['uniquekeywordfrom1', 'uniquekeywordto1', 'uniquekeywordcc1', 'uniquekeywordbcc1', '']) {
        const searchRes = handleToolCall(db, 'search_mail', { query: kw }) as {
          threads: { thread_id: string }[]
        }
        const ids = searchRes.threads.map((t) => t.thread_id)
        for (const hiddenTid of [fromThread, toThread, ccThread, bccThread]) {
          expect(ids).not.toContain(hiddenTid)
        }
      }

      const waitingRes = handleToolCall(db, 'list_waiting', {}) as {
        waiting: { thread_id: string }[]
      }
      expect(waitingRes.waiting.map((w) => w.thread_id)).not.toContain(toThread)

      const overviewJson = JSON.stringify(handleToolCall(db, 'overview', { days: 30 }))
      for (const hiddenTid of [fromThread, toThread, ccThread, bccThread]) {
        expect(overviewJson).not.toContain(hiddenTid)
      }

      // Display-name-only mention of counsel.example is NOT hidden
      const safeRead = handleToolCall(db, 'read_thread', { thread_id: spoofedDisplayThread }) as {
        thread_id?: string
        error?: string
      }
      expect(safeRead.error).toBeUndefined()
      expect(safeRead.thread_id).toBe(spoofedDisplayThread)
    }
  })

  it('excludes hidden senders (across from/to/cc/bcc + subdomains + scheduled cc/bcc) and hidden folders from get_context and overview counts', () => {
    const account = db.listAccounts()[0]
    configureMcp({ hiddenFolders: [], hiddenSenders: [] })
    const baseline = handleToolCall(db, 'get_context', {}) as {
      accounts: { id: string; unread: number }[]
      counts: Record<string, number>
    }

    // Add hidden-sender threads across updates, archive, snoozed, waiting, and scheduled cc/bcc
    upsertThreadMessage('cnt-updates-cc', {
      id: 'cu-1',
      cc: [{ name: 'Billing', email: 'digest@invoices.hidden-vendor.example' }],
      category: 'updates',
      isRead: false,
      isStarred: true,
      folderRole: 'inbox',
      folderName: 'Inbox'
    })

    upsertThreadMessage('cnt-archive-bcc', {
      id: 'ca-1',
      bcc: [{ name: 'Vault', email: 'records@archive.hidden-vendor.example' }],
      isRead: false,
      folderRole: 'archive',
      folderName: 'Archive'
    })

    const snoozedTid = upsertThreadMessage('cnt-snoozed-to', {
      id: 'cs-1',
      to: [{ name: 'Support', email: 'help@desk.hidden-vendor.example' }],
      isRead: false,
      folderRole: 'inbox',
      folderName: 'Inbox'
    })
    db.snoozeThreads([snoozedTid], Date.now() + 86_400_000)

    upsertThreadMessage('cnt-waiting-to', {
      id: 'cw-1',
      from: { name: account.name, email: account.email },
      to: [{ name: 'Vendor', email: 'rep@sales.hidden-vendor.example' }],
      isSent: true,
      isRead: true,
      folderRole: 'sent',
      folderName: 'Sent'
    })

    db.insertScheduledEmail({
      id: 'sched-hidden-cc',
      accountId: account.id,
      to: ['colleague@ally.example'],
      cc: ['billing@sub.hidden-vendor.example'],
      bcc: [],
      subject: 'Scheduled CC',
      bodyHtml: '<p>Hi</p>',
      bodyText: 'Hi',
      sendAt: Date.now() + 3600_000,
      status: 'pending'
    })

    db.insertScheduledEmail({
      id: 'sched-hidden-bcc',
      accountId: account.id,
      to: ['colleague@ally.example'],
      cc: [],
      bcc: ['audit@sub.hidden-vendor.example'],
      subject: 'Scheduled BCC',
      bodyHtml: '<p>Hi</p>',
      bodyText: 'Hi',
      sendAt: Date.now() + 3600_000,
      status: 'pending'
    })

    configureMcp({ hiddenSenders: ['@hidden-vendor.example'] })

    const afterContext = handleToolCall(db, 'get_context', {}) as {
      accounts: { id: string; unread: number }[]
      counts: Record<string, number>
    }
    const afterOverview = handleToolCall(db, 'overview', { days: 14 }) as {
      counts: Record<string, number>
    }

    expect(afterContext.counts).toEqual(baseline.counts)
    expect(afterOverview.counts).toEqual(baseline.counts)
    expect(afterContext.accounts.map((a) => a.unread)).toEqual(baseline.accounts.map((a) => a.unread))
  })
})

describe('2. util:file-icon allowlist, 64-entry LRU cache cap & AttachmentBar deduplication', () => {
  it('enforces MAX_FILE_ICON_CACHE_ENTRIES (64) with genuine LRU eviction', () => {
    expect(MAX_FILE_ICON_CACHE_ENTRIES).toBe(64)
    expect(SAFE_FILE_ICON_EXTENSIONS.size).toBeLessThanOrEqual(MAX_FILE_ICON_CACHE_ENTRIES)

    const cache = new FileIconLruCache()
    for (let i = 0; i < MAX_FILE_ICON_CACHE_ENTRIES; i++) {
      cache.set(`.ext${i}`, `data:icon-${i}`)
    }
    expect(cache.size).toBe(64)

    // Touch .ext0 and .ext1 so .ext2 becomes the oldest entry
    expect(cache.get('.ext0')).toBe('data:icon-0')
    expect(cache.get('.ext1')).toBe('data:icon-1')

    cache.set('.ext64', 'data:icon-64')
    expect(cache.size).toBe(64)
    expect(cache.get('.ext2')).toBeUndefined()
    expect(cache.get('.ext0')).toBe('data:icon-0')
    expect(cache.get('.ext1')).toBe('data:icon-1')
    expect(cache.get('.ext64')).toBe('data:icon-64')
  })

  it('deduplicates concurrent in-flight AttachmentBar icon lookups and skips unsafe resource/macro/script types', async () => {
    clearAttachmentOsIconCache()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const getFileIcon = vi.fn(
      (ext: string) =>
        new Promise<string | null>((resolve) => {
          setTimeout(() => resolve(`data:image/png;base64,icon-${ext.slice(1)}`), 5)
        })
    )
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      getFileIcon,
      openAttachment: vi.fn(),
      downloadAttachment: vi.fn(),
      saveAttachmentAs: vi.fn(),
      saveAllAttachments: vi.fn(),
      copyText: vi.fn()
    }

    const attachments: Attachment[] = [
      { id: '1', messageId: 'm1', filename: 'one.pdf', mimeType: 'application/pdf', size: 100, isInline: false },
      { id: '2', messageId: 'm1', filename: 'two.PDF', mimeType: 'application/pdf', size: 200, isInline: false },
      { id: '3', messageId: 'm1', filename: 'three.pdf', mimeType: 'application/pdf', size: 300, isInline: false },
      { id: '4', messageId: 'm1', filename: 'macro.docm', mimeType: 'application/octet-stream', size: 400, isInline: false },
      { id: '5', messageId: 'm1', filename: 'vector.svg', mimeType: 'image/svg+xml', size: 500, isInline: false },
      { id: '6', messageId: 'm1', filename: 'cursor.ani', mimeType: 'application/octet-stream', size: 600, isInline: false },
      { id: '7', messageId: 'm1', filename: 'icon.ico', mimeType: 'image/x-icon', size: 700, isInline: false },
      { id: '8', messageId: 'm1', filename: 'page.html', mimeType: 'text/html', size: 800, isInline: false },
      { id: '9', messageId: 'm1', filename: 'shortcut.url', mimeType: 'text/plain', size: 900, isInline: false }
    ]

    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(AttachmentBar, { attachments, accountId: 'acc-1' }))
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })

      expect(getFileIcon).toHaveBeenCalledTimes(1)
      expect(getFileIcon).toHaveBeenCalledWith('.pdf')
    } finally {
      await act(async () => root.unmount())
      container.remove()
      clearAttachmentOsIconCache()
    }
  })
})

describe('3. linkifyElement Opens <host> tooltips, IDN punycode exposure & userinfo@host rejection', () => {
  it('exposes punycode hostnames on internationalized links, preserves balanced parens, and skips existing anchors/code tags', () => {
    const root = document.createElement('div')
    root.innerHTML = [
      '<p>Read (https://docs.vendor.example/api_(v2)) and homograph https://\u0430pple.example/signin.</p>',
      '<p><a id="existing" href="https://existing.vendor.example">Existing</a></p>',
      '<style>.x { background: url(https://style.vendor.example/bg.png); }</style>',
      '<textarea>https://textarea.vendor.example/skip</textarea>'
    ].join('')

    linkifyElement(root)

    const anchors = Array.from(root.querySelectorAll('a'))
    expect(anchors).toHaveLength(3)

    const docsAnchor = anchors.find((a) => a.textContent?.includes('api_(v2)'))!
    expect(docsAnchor.getAttribute('href')).toBe('https://docs.vendor.example/api_(v2)')
    expect(docsAnchor.getAttribute('title')).toBe('Opens docs.vendor.example')

    const idnAnchor = anchors.find((a) => a.textContent?.includes('\u0430pple.example'))!
    expect(idnAnchor.getAttribute('title')).toBe('Opens xn--pple-43d.example')

    const existing = root.querySelector('#existing')!
    expect(existing.querySelectorAll('a')).toHaveLength(0)
  })

  it('rejects all userinfo@host and backslash authority forms in normalizeLinkHref and blocks middle-click in EmailHtmlBody', async () => {
    for (const deceptive of [
      'https://login.vendor.example@evil.example/auth',
      'https://login.vendor.example%2Foauth@evil.example/auth',
      'http://user:secret@evil.example/',
      'https://:token@evil.example/',
      'https://@evil.example/',
      'www.vendor.example@evil.example/reset',
      'https://vendor.example\\@evil.example/'
    ]) {
      expect(normalizeLinkHref(deceptive), deceptive).toBeNull()
      expect(hasUrlUserInfo(deceptive) || deceptive.includes('\\'), deceptive).toBe(true)
    }

    expect(formatLinkPreviewTitle('https://login.vendor.example%2Foauth@evil.example/auth')).toBe(
      'Deceptive link (userinfo@host) — Opens evil.example'
    )

    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = { openExternal }
    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] }
      } as unknown as AppSettings,
      accounts: [{ id: 'acc-1', provider: 'imap' } as Account]
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(EmailHtmlBody, {
            html: '<p><a id="phish-mid" href="https://vendor.example@evil.example/pay">Pay invoice</a></p>',
            message: {
              accountId: 'acc-1',
              from: { name: 'Billing', email: 'billing@vendor.example' },
              folderRole: 'inbox',
              senderVerified: true
            }
          })
        )
      })
      const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)!
      const phish = host.shadowRoot!.querySelector('#phish-mid') as HTMLAnchorElement
      expect(phish.getAttribute('data-deceptive-userinfo')).toBe('true')
      expect(phish.getAttribute('title')).toBe('Deceptive link (userinfo@host) — Opens evil.example')

      // Both left click and middle click (auxclick button=1) must refuse to open userinfo@host
      await act(async () => {
        phish.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
        phish.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
      })
      expect(openExternal).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

describe('4. Main-process settings:save cloud-AI, Decision-AI, MCP widening & util:file-icon regression gates', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore Windows temp lock race
      }
    }
  })

  it('gates backgroundProvider, cloud decision providers, and individual MCP unhide actions while allowing privacy tightening without prompts, and caps icon probes cleanly', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'everybox-sec-main-'))
    tempDirs.push(userDataDir)
    const iconProbeDir = join(tmpdir(), 'everybox-icon-probe')

    let readyResolve!: () => void
    electronState.userDataDir = userDataDir
    electronState.dialogResponse = 0
    electronState.ipcHandlers.clear()
    electronState.appListeners.clear()
    electronState.readyPromise = new Promise<void>((res) => {
      readyResolve = res
    })
    electronState.showMessageBoxMock = vi.fn(async () => ({ response: electronState.dialogResponse }))
    electronState.getFileIconMock = vi.fn(async (probePath: string) => ({
      isEmpty: () => false,
      toDataURL: () => `data:image/png;base64,${probePath.split('.').pop()}`
    }))

    vi.useFakeTimers()
    try {
      const trustedRendererUrl = pathToFileURL(join(process.cwd(), 'src/renderer/index.html')).toString()
      await import('../src/main/index')
      readyResolve()
      for (let i = 0; i < 20; i++) {
        await Promise.resolve()
      }

      const trustedEvent = {
        senderFrame: { url: trustedRendererUrl },
        sender: { isDestroyed: () => false, send: vi.fn() }
      }

      const getSettings = electronState.ipcHandlers.get('settings:get')!
      const saveSettings = electronState.ipcHandlers.get('settings:save')!
      await electronState.ipcHandlers.get('accounts:restore-demo')!(trustedEvent)
      const accounts = (await electronState.ipcHandlers.get('accounts:list')!(trustedEvent)) as Account[]
      const fileIconHandler = electronState.ipcHandlers.get('util:file-icon')!

      // A. util:file-icon rejects traversal/UNC/NUL/unsafe extensions and caches failure + all safe extensions cleanly
      for (const bad of ['..\\pdf', '\\\\server\\share\\a.pdf', '.pdf\0.exe', '.docm', '.svg', '.ico', '.hta', '.url']) {
        expect(await fileIconHandler(trustedEvent, bad)).toBeNull()
      }
      expect(electronState.getFileIconMock).not.toHaveBeenCalled()

      for (const ext of SAFE_FILE_ICON_EXTENSIONS) {
        const res = await fileIconHandler(trustedEvent, ` ${ext.toUpperCase()} `)
        expect(res).toContain('data:image/png;base64,')
      }
      const callsAfterFirstPass = electronState.getFileIconMock.mock.calls.length
      expect(callsAfterFirstPass).toBe(SAFE_FILE_ICON_EXTENSIONS.size)
      expect(readdirSync(iconProbeDir).length).toBeLessThanOrEqual(MAX_FILE_ICON_CACHE_ENTRIES)

      // Second pass across all safe extensions hits in-memory LRU cache with zero OS shell calls
      for (const ext of SAFE_FILE_ICON_EXTENSIONS) {
        await fileIconHandler(trustedEvent, ext)
      }
      expect(electronState.getFileIconMock).toHaveBeenCalledTimes(callsAfterFirstPass)

      // B. Cloud backgroundProvider requires native confirmation; agent CLI backgroundProvider is stripped
      const s0 = (await getSettings(trustedEvent)) as AppSettings
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const bgDenied = (await saveSettings(trustedEvent, {
        ...s0,
        ai: { ...s0.ai, provider: 'ollama', backgroundProvider: 'gemini' }
      })) as { ok: boolean }
      expect(bgDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)

      // Passing disallowed agent CLI as backgroundProvider saves without cloud prompt and strips backgroundProvider
      electronState.showMessageBoxMock.mockClear()
      const cliBgStripped = (await saveSettings(trustedEvent, {
        ...s0,
        ai: {
          ...s0.ai,
          provider: 'ollama',
          backgroundProvider: 'codex-cli' as unknown as AppSettings['ai']['backgroundProvider']
        }
      })) as { ok: boolean }
      expect(cliBgStripped.ok).toBe(true)
      expect(electronState.showMessageBoxMock).not.toHaveBeenCalled()
      expect(((await getSettings(trustedEvent)) as AppSettings).ai.backgroundProvider).toBeUndefined()

      // C. Cloud Decision AI provider switch requires native confirmation, while 'auto' on local provider does not
      const s1 = (await getSettings(trustedEvent)) as AppSettings
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const decDenied = (await saveSettings(trustedEvent, {
        ...s1,
        ai: { ...s1.ai, decision: { ...s1.ai.decision, enabled: true, provider: 'jev' } }
      })) as { ok: boolean }
      expect(decDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(((await getSettings(trustedEvent)) as AppSettings).ai.decision.provider).toBe('auto')

      // D. MCP visibility tightening saves without prompting; unhiding account, folder, or sender each prompts
      const s2 = (await getSettings(trustedEvent)) as AppSettings
      electronState.dialogResponse = 1
      await saveSettings(trustedEvent, {
        ...s2,
        mcp: {
          enabled: true,
          allowMutations: false,
          hiddenAccountIds: [accounts[0].id],
          hiddenFolders: ['trash', 'drafts'],
          hiddenSenders: ['@confidential.example']
        }
      })

      // Tightening (adding another hidden sender + hidden folder) requires zero confirmation dialogs
      const s3 = (await getSettings(trustedEvent)) as AppSettings
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const tightenOk = (await saveSettings(trustedEvent, {
        ...s3,
        mcp: {
          ...s3.mcp,
          hiddenFolders: ['trash', 'drafts', 'junk'],
          hiddenSenders: ['@confidential.example', 'legal@counsel.example']
        }
      })) as { ok: boolean }
      expect(tightenOk.ok).toBe(true)
      expect(electronState.showMessageBoxMock).not.toHaveBeenCalled()

      // Unhiding an account when declined is blocked and names the account email in the native dialog
      const s4 = (await getSettings(trustedEvent)) as AppSettings
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const unhideAccDenied = (await saveSettings(trustedEvent, {
        ...s4,
        mcp: { ...s4.mcp, hiddenAccountIds: [] }
      })) as { ok: boolean }
      expect(unhideAccDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(electronState.showMessageBoxMock.mock.calls[0])).toContain(accounts[0].email)

      // Unhiding a sender when declined is blocked
      electronState.showMessageBoxMock.mockClear()
      const unhideSenderDenied = (await saveSettings(trustedEvent, {
        ...s4,
        mcp: { ...s4.mcp, hiddenSenders: ['@confidential.example'] }
      })) as { ok: boolean }
      expect(unhideSenderDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(electronState.showMessageBoxMock.mock.calls[0])).toContain('legal@counsel.example')

      // Disabling MCP completely saves immediately with zero prompts
      electronState.showMessageBoxMock.mockClear()
      const disableMcpOk = (await saveSettings(trustedEvent, {
        ...s4,
        mcp: { ...s4.mcp, enabled: false }
      })) as { ok: boolean }
      expect(disableMcpOk.ok).toBe(true)
      expect(electronState.showMessageBoxMock).not.toHaveBeenCalled()
    } finally {
      for (const listener of electronState.appListeners.get('will-quit') || []) {
        listener()
      }
      expect(existsSync(iconProbeDir)).toBe(false)
      for (const listener of electronState.appListeners.get('window-all-closed') || []) {
        listener()
      }
      vi.useRealTimers()
    }
  })
})

describe('5. Trusted Image Senders end-to-end trust, spoof/folder guardrails & revocation', () => {
  let readerRoot: Root | null = null
  let settingsRoot: Root | null = null
  let readerContainer: HTMLDivElement
  let settingsContainer: HTMLDivElement

  afterEach(async () => {
    if (readerRoot) await act(async () => readerRoot!.unmount())
    if (settingsRoot) await act(async () => settingsRoot!.unmount())
    readerRoot = null
    settingsRoot = null
    readerContainer?.remove()
    settingsContainer?.remove()
  })

  it('blocks remote images by default, trusts verified sender, blocks unverified/Junk/Trash even when trusted, and re-blocks immediately upon revocation', async () => {
    let persistedSettings = {
      theme: 'dark',
      uiTheme: 'everybox',
      privacy: {
        blockRemoteImages: true,
        stripTrackingPixels: true,
        trustedImageSenders: [] as string[]
      }
    } as unknown as AppSettings

    const saveSettingsMock = vi.fn(async (next: AppSettings) => {
      persistedSettings = next
      useAppStore.setState({ settings: next })
    })

    const accounts: Account[] = [
      {
        id: 'acc-1',
        provider: 'imap',
        name: 'Work',
        email: 'member@team.example',
        color: '#3B82F6',
        signatureHtml: '',
        isEnabled: true,
        isDemo: false
      }
    ]

    useAppStore.setState({
      settings: persistedSettings,
      accounts,
      saveSettings: saveSettingsMock
    })

    const htmlA = '<p>Issue 1</p><img id="hero" src="https://cdn.media.example/issue1.png">'
    const htmlB = '<p>Issue 2</p><img id="hero" src="https://cdn.media.example/issue2.png">'

    readerContainer = document.createElement('div')
    settingsContainer = document.createElement('div')
    document.body.appendChild(readerContainer)
    document.body.appendChild(settingsContainer)
    readerRoot = createRoot(readerContainer)
    settingsRoot = createRoot(settingsContainer)

    const renderReader = async (
      html: string,
      overrides: Partial<Pick<Message, 'folderRole' | 'senderVerified'>> = {}
    ) => {
      await act(async () => {
        readerRoot!.render(
          React.createElement(EmailHtmlBody, {
            html,
            message: {
              accountId: 'acc-1',
              from: { name: 'Digest', email: 'digest@media.example' },
              folderRole: 'inbox',
              senderVerified: true,
              ...overrides
            }
          })
        )
      })
      const host = Array.from(readerContainer.querySelectorAll('div')).find((el) => el.shadowRoot)!
      return host.shadowRoot!.querySelector('#hero') as HTMLImageElement | null
    }

    // 1. Default blockRemoteImages=true strips remote img src and shows "Always load from digest@media.example"
    const img1 = await renderReader(htmlA)
    expect(img1?.getAttribute('src') ?? null).toBeNull()
    expect(readerContainer.textContent).toContain('Images hidden')

    const alwaysBtn = Array.from(readerContainer.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Always load from digest@media.example')
    )!
    expect(alwaysBtn).toBeDefined()
    await act(async () => {
      alwaysBtn.click()
    })
    expect(persistedSettings.privacy.trustedImageSenders).toEqual(['digest@media.example'])

    // 2. Subsequent verified inbox message from digest@media.example auto-loads remote images
    const img2 = await renderReader(htmlB, { senderVerified: true, folderRole: 'inbox' })
    expect(img2?.getAttribute('src')).toBe('https://cdn.media.example/issue2.png')
    expect(readerContainer.textContent).not.toContain('Images hidden')

    // 3. Unverified sender (spoofed From) or Junk/Trash message from the trusted address STILL blocks remote images
    const imgUnverified = await renderReader(htmlB, { senderVerified: false, folderRole: 'inbox' })
    expect(imgUnverified?.getAttribute('src') ?? null).toBeNull()
    expect(readerContainer.textContent).toContain('Images hidden: sender not verified')

    const imgJunk = await renderReader(htmlB, { senderVerified: true, folderRole: 'junk' })
    expect(imgJunk?.getAttribute('src') ?? null).toBeNull()
    expect(readerContainer.textContent).toContain('Images hidden in Junk')

    // 4. Add a second sender containing BiDi override characters and render PrivacySettingsSection
    await act(async () => {
      await saveSettingsMock({
        ...persistedSettings,
        privacy: {
          ...persistedSettings.privacy,
          trustedImageSenders: ['digest@media.example', '\u202ealerts@billing.example\u202c']
        }
      })
    })

    await act(async () => {
      settingsRoot!.render(
        React.createElement(PrivacySettingsSection, {
          privacy: persistedSettings.privacy,
          accounts,
          onChange: (nextPrivacy) => {
            void saveSettingsMock({ ...persistedSettings, privacy: nextPrivacy })
          }
        })
      )
    })

    // BiDi override characters are stripped from the visible list item and wrapped in <bdi>
    const listText = settingsContainer.querySelector('[data-testid="trusted-senders-list"]')!.textContent || ''
    expect(listText).not.toContain('\u202e')
    expect(listText).toContain('alerts@billing.example')

    // Remove digest@media.example individually -> verified inbox message immediately blocks remote images again
    const removeDigestBtn = settingsContainer.querySelector(
      'button[aria-label="Remove digest@media.example from trusted image senders"]'
    ) as HTMLButtonElement
    expect(removeDigestBtn).not.toBeNull()
    await act(async () => {
      removeDigestBtn.click()
    })
    expect(persistedSettings.privacy.trustedImageSenders).toEqual(['\u202ealerts@billing.example\u202c'])

    const imgAfterRevoke = await renderReader(htmlB, { senderVerified: true, folderRole: 'inbox' })
    expect(imgAfterRevoke?.getAttribute('src') ?? null).toBeNull()
    expect(readerContainer.textContent).toContain('Images hidden')
  })
})

describe('6. PR Review Regression Fixes: Autopilot delete toasts, intranet/IPv6 HTML links & MCP count fast-path', () => {
  it('suppresses Autopilot rule and Voice profile delete toasts when native confirmation is declined and shows them when confirmed', async () => {
    const deleteAutopilotRule = vi.fn()
    const deleteVoiceProfile = vi.fn()
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    const showToast = vi.fn()

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      deleteAutopilotRule,
      deleteVoiceProfile,
      toggleAutopilotRule: vi.fn().mockResolvedValue({ ok: true })
    }

    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        ai: { provider: 'ollama', decision: { enabled: true, provider: 'auto' } },
        privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] },
        mcp: { enabled: false, allowMutations: false, hiddenAccountIds: [], hiddenFolders: [], hiddenSenders: [] }
      } as unknown as AppSettings,
      accounts: [
        {
          id: 'acc-1',
          provider: 'imap',
          name: 'Work',
          email: 'member@team.example',
          color: '#3B82F6',
          signatureHtml: '',
          isEnabled: true,
          isDemo: false
        }
      ],
      threads: [],
      folders: [],
      preDrafts: [],
      autopilotRules: [
        {
          id: 'rule-1',
          name: 'Archive Alerts',
          prompt: 'archive alerts',
          enabled: true,
          conditions: { fromContains: '@alerts.example' },
          actions: [{ type: 'archive' }],
          runCount: 0,
          createdAt: Date.now()
        }
      ],
      autopilotLogs: [],
      autopilotDraftPrompt: null,
      habitSuggestions: [],
      senderProfiles: [],
      voiceProfiles: [
        {
          id: 'voice-1',
          kind: 'business',
          name: 'Business (General)',
          description: 'Clear, polished default voice for everyday work',
          accountIds: [],
          styleSummary: 'Concise paragraphs.',
          sampleCount: 8,
          updatedAt: Date.now()
        }
      ],
      refreshAll,
      showToast
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(AutopilotView))
      })

      const deleteRuleBtn = container.querySelector('button[title="Delete rule"]') as HTMLButtonElement
      const deleteVoiceBtn = container.querySelector('button[title="Delete voice profile"]') as HTMLButtonElement
      expect(deleteRuleBtn).not.toBeNull()
      expect(deleteVoiceBtn).not.toBeNull()

      // 1. Declining rule deletion neither refreshes nor displays 'Deleted rule'
      deleteAutopilotRule.mockResolvedValueOnce({
        ok: false,
        error: 'Deleting the Autopilot rule was not confirmed.'
      })
      await act(async () => {
        deleteRuleBtn.click()
      })
      expect(deleteAutopilotRule).toHaveBeenCalledWith('rule-1')
      expect(refreshAll).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()

      // 2. Confirming rule deletion refreshes and shows 'Deleted rule'
      deleteAutopilotRule.mockResolvedValueOnce({ ok: true })
      await act(async () => {
        deleteRuleBtn.click()
      })
      expect(refreshAll).toHaveBeenCalledTimes(1)
      expect(showToast).toHaveBeenCalledWith('Deleted rule')

      refreshAll.mockClear()
      showToast.mockClear()

      // 3. Declining voice profile deletion neither refreshes nor displays 'Removed ... voice'
      deleteVoiceProfile.mockResolvedValueOnce({
        ok: false,
        error: 'Deleting the voice profile was not confirmed.'
      })
      await act(async () => {
        deleteVoiceBtn.click()
      })
      expect(deleteVoiceProfile).toHaveBeenCalledWith('voice-1')
      expect(refreshAll).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()

      // 4. Confirming voice profile deletion refreshes and shows 'Removed Business (General) voice'
      deleteVoiceProfile.mockResolvedValueOnce({ ok: true })
      await act(async () => {
        deleteVoiceBtn.click()
      })
      expect(refreshAll).toHaveBeenCalledTimes(1)
      expect(showToast).toHaveBeenCalledWith('Removed Business (General) voice')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('opens single-label intranet and IPv6 <a href> links in EmailHtmlBody while keeping plain-text dotted-host auto-linking and blocking userinfo@host', async () => {
    expect(normalizeAnchorHttpHref('http://intranet/wiki')).toBe('http://intranet/wiki')
    expect(normalizeAnchorHttpHref('http://intranet:8080/wiki')).toBe('http://intranet:8080/wiki')
    expect(normalizeAnchorHttpHref('http://[::1]:8080/health')).toBe('http://[::1]:8080/health')
    expect(normalizeAnchorHttpHref('https://[2001:db8::1]/status')).toBe('https://[2001:db8::1]/status')
    expect(normalizeAnchorHttpHref('http://admin@intranet/wiki')).toBeNull()
    expect(normalizeAnchorHttpHref('http://admin@[::1]:8080/health')).toBeNull()
    expect(normalizeAnchorHttpHref('https://vendor.example\\@intranet/wiki')).toBeNull()
    expect(normalizeAnchorHttpHref('javascript:alert(1)')).toBeNull()

    // Plain-text auto-linking keeps the dotted-host heuristic
    expect(normalizeLinkHref('http://intranet/wiki')).toBeNull()

    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = { openExternal }
    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] }
      } as unknown as AppSettings,
      accounts: [{ id: 'acc-1', provider: 'imap' } as Account]
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(EmailHtmlBody, {
            html: [
              '<p>Plain intranet http://intranet/unlinked stays unlinked.</p>',
              '<p><a id="intranet-a" href="http://intranet/wiki">Internal Wiki</a></p>',
              '<p><a id="ipv6-a" href="http://[::1]:8080/health">Local IPv6</a></p>',
              '<p><a id="intranet-phish" href="http://trusted.example@intranet/wiki">Spoof</a></p>'
            ].join(''),
            message: {
              accountId: 'acc-1',
              from: { name: 'IT', email: 'it@team.example' },
              folderRole: 'inbox',
              senderVerified: true
            }
          })
        )
      })

      const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)!
      const shadow = host.shadowRoot!
      const allAnchors = Array.from(shadow.querySelectorAll('a'))
      expect(allAnchors.map((a) => a.id)).toEqual(['intranet-a', 'ipv6-a', 'intranet-phish'])

      const intranetAnchor = shadow.querySelector('#intranet-a') as HTMLAnchorElement
      expect(intranetAnchor.getAttribute('title')).toBe('Opens intranet')
      await act(async () => {
        intranetAnchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).toHaveBeenCalledWith('http://intranet/wiki')

      openExternal.mockClear()
      const ipv6Anchor = shadow.querySelector('#ipv6-a') as HTMLAnchorElement
      expect(ipv6Anchor.getAttribute('title')).toBe('Opens [::1]:8080')
      await act(async () => {
        ipv6Anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).toHaveBeenCalledWith('http://[::1]:8080/health')

      openExternal.mockClear()
      const phishAnchor = shadow.querySelector('#intranet-phish') as HTMLAnchorElement
      expect(phishAnchor.getAttribute('data-deceptive-userinfo')).toBe('true')
      await act(async () => {
        phishAnchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('fast-paths MCP get_context and overview counts via getMailboxCounts when unfiltered and scopes participant JSON queries with LIKE when filtered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-sec-mcp-fast-'))
    const db = new GlassmailDB(dir)
    try {
      seedDemoDataIfEmpty(db)
      const s = db.getSettings()
      db.saveSettings({
        ...s,
        mcp: { ...s.mcp, enabled: true, hiddenAccountIds: [], hiddenFolders: [], hiddenSenders: [] }
      })

      const getMailboxCountsSpy = vi.spyOn(db, 'getMailboxCounts')
      const prepareSpy = vi.spyOn(db.db, 'prepare')

      // 1. Unfiltered fast path: uses db.getMailboxCounts and never scans messages participant JSON
      const ctxRes = handleToolCall(db, 'get_context', {}) as {
        accounts: { id: string; unread: number }[]
        counts: Record<string, number>
      }
      expect(getMailboxCountsSpy).toHaveBeenCalledTimes(1)
      const unfilteredSql = prepareSpy.mock.calls.map((c) => String(c[0]))
      expect(unfilteredSql.some((sql) => /from_json.*FROM\s+messages/is.test(sql))).toBe(false)
      expect(ctxRes.counts).toEqual(
        db.getMailboxCounts(
          db
            .listAccounts()
            .filter((a) => a.isEnabled)
            .map((a) => a.id)
        )
      )

      // 2. Hidden folders only (default MCP config): computeVisibleCounts queries zero participant JSON columns
      prepareSpy.mockClear()
      db.saveSettings({
        ...db.getSettings(),
        mcp: {
          ...db.getSettings().mcp,
          enabled: true,
          hiddenFolders: ['junk', 'trash', 'drafts'],
          hiddenSenders: []
        }
      })
      handleToolCall(db, 'get_context', {})
      const folderOnlyContextSql = prepareSpy.mock.calls.map((c) => String(c[0]))
      expect(folderOnlyContextSql.some((sql) => /from_json[\s\S]*FROM\s+messages/i.test(sql))).toBe(false)

      prepareSpy.mockClear()
      handleToolCall(db, 'overview', { days: 7 })
      const folderOnlyOverviewSql = prepareSpy.mock.calls.map((c) => String(c[0]))
      expect(folderOnlyOverviewSql.some((sql) => /SELECT\s+thread_id,\s*from_json/i.test(sql))).toBe(false)

      // 3. Hidden sender with underscore in subdomain: pre-filters via messages_fts + non-empty BCC index and excludes match
      const account = db.listAccounts()[0]
      const baseWithHiddenFolders = (
        handleToolCall(db, 'get_context', {}) as { counts: Record<string, number> }
      ).counts
      db.upsertMessageAndThread(
        {
          id: 'uh-msg-1',
          accountId: account.id,
          threadId: `${account.id}|underscore-hidden`,
          remoteId: 'uh-1',
          from: { name: 'Ops', email: 'ops_team@sub_dept.hidden_org.example' },
          to: [{ name: account.name, email: account.email }],
          cc: [],
          bcc: [],
          subject: 'Internal ops',
          snippet: 'Ops update',
          bodyText: 'Ops update',
          bodyHtml: '',
          date: Date.now(),
          isRead: false,
          isStarred: false,
          isDraft: false,
          isSent: false,
          folderRole: 'inbox',
          folderName: 'Inbox',
          labels: [],
          category: 'people',
          hasAttachments: false,
          attachments: [],
          trackersBlocked: 0
        },
        'underscore-hidden'
      )

      prepareSpy.mockClear()
      db.saveSettings({
        ...db.getSettings(),
        mcp: {
          ...db.getSettings().mcp,
          enabled: true,
          hiddenFolders: ['junk', 'trash', 'drafts'],
          hiddenSenders: ['@hidden_org.example']
        }
      })
      const filteredCtx = handleToolCall(db, 'get_context', {}) as { counts: Record<string, number> }
      const senderScopedSql = prepareSpy.mock.calls.map((c) => String(c[0]))
      expect(senderScopedSql.some((sql) => /FROM\s+messages_fts[\s\S]*MATCH\s+\?/i.test(sql))).toBe(true)
      expect(filteredCtx.counts.inbox).toBe(baseWithHiddenFolders.inbox)
    } finally {
      vi.restoreAllMocks()
      db.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rolls SettingsModal draft back when MCP, cloud-AI, or remote local-AI confirmation is declined so subsequent edits do not resend cancelled changes', async () => {
    const initialSettings: AppSettings = {
      theme: 'dark',
      uiTheme: 'everybox',
      matchSystemTheme: false,
      lightTheme: 'light',
      darkTheme: 'dark',
      defaultReplyAll: false,
      undoSendSeconds: 5,
      gmailCheckSeconds: 15,
      updateChannel: 'stable',
      showDateGroups: true,
      smartIntentBar: true,
      ai: {
        provider: 'ollama',
        localOpenAiUrl: '',
        localOpenAiModel: '',
        ollamaUrl: 'http://localhost:11434',
        ollamaModel: 'llama3.2:latest',
        lmStudioUrl: 'http://localhost:1234',
        lmStudioModel: '',
        claudeCliModel: 'sonnet',
        codexCliModel: 'default',
        antigravityCliModel: 'default',
        anthropicModel: 'claude-sonnet-5-6',
        geminiModel: 'gemini-2.5-flash',
        openaiModel: 'gpt-4.1-mini',
        grokModel: 'grok-3-mini',
        responseLanguage: 'auto',
        decision: {
          enabled: true,
          provider: 'auto',
          autoDraftMinConfidence: 0.8
        }
      },
      privacy: {
        blockRemoteImages: true,
        stripTrackingPixels: true,
        trustedImageSenders: []
      },
      mcp: {
        enabled: false,
        allowMutations: false,
        hiddenAccountIds: [],
        hiddenFolders: ['junk', 'trash', 'drafts'],
        hiddenSenders: []
      },
      autopilot: {
        autoPreDraftPeople: true,
        autoClean2FAHours: 24
      }
    }

    const localAIStatus: LocalAIStatus = {
      gpuName: null,
      localServerRunning: false,
      localServerName: null,
      localServerUrlUsed: '',
      localServerModels: [],
      ollamaInstalled: true,
      ollamaRunning: true,
      ollamaUrlUsed: 'http://localhost:11434',
      ollamaModels: [{ id: 'llama3.2:latest' }],
      lmStudioInstalled: false,
      lmStudioRunning: false,
      lmStudioUrlUsed: 'http://localhost:1234',
      lmStudioModels: [],
      claudeCliAvailable: false,
      claudeCliTierVersions: { sonnet: null, haiku: null, opus: null },
      codexCliAvailable: false,
      codexCliModels: [],
      antigravityCliAvailable: false,
      antigravityCliModels: [],
      apiKeysConfigured: { anthropic: true, gemini: false, openai: false, grok: false },
      cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] }
    }

    const ipcSaveSettings = vi.fn()
    const detectLocalAI = vi.fn().mockResolvedValue(localAIStatus)

    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      saveSettings: ipcSaveSettings,
      detectLocalAI,
      getMcpConfig: vi.fn().mockResolvedValue('{"mcpServers":{}}'),
      getCompanionStatus: vi.fn().mockResolvedValue({
        enabled: false,
        running: false,
        port: 47832,
        hostName: 'workstation',
        urls: [],
        addresses: [],
        hasPairedToken: false,
        pairingLink: null,
        pairingExpiresAt: null
      }),
      getContactCount: vi.fn().mockResolvedValue(0),
      listSenderRules: vi.fn().mockResolvedValue([]),
      copyMcpConfig: vi.fn().mockResolvedValue(undefined)
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        useAppStore.setState({
          settingsOpen: true,
          settingsInitialTab: 'mcp',
          settings: JSON.parse(JSON.stringify(initialSettings)) as AppSettings,
          accounts: [],
          snippets: [],
          saveSettings: realStoreSaveSettings
        })
        root.render(React.createElement(SettingsModal))
      })

      // 1. User toggles MCP on, then declines the native confirmation dialog ({ ok: false })
      const mcpToggle = container.querySelector('[data-testid="mcp-enabled-toggle"]') as HTMLButtonElement
      expect(mcpToggle.getAttribute('aria-checked')).toBe('false')

      ipcSaveSettings.mockResolvedValueOnce({ ok: false })
      await act(async () => {
        mcpToggle.click()
      })
      expect(ipcSaveSettings).toHaveBeenCalledTimes(1)
      expect(ipcSaveSettings.mock.calls[0][0].mcp.enabled).toBe(true)
      // Draft rolls back immediately so the switch reflects the stored off state
      expect(mcpToggle.getAttribute('aria-checked')).toBe('false')
      expect(useAppStore.getState().settings?.mcp.enabled).toBe(false)

      // 2. User switches to Privacy tab and flips Block remote images ({ ok: true })
      //    The payload must NOT carry over the previously cancelled mcp.enabled = true
      ipcSaveSettings.mockClear()
      const privacyNavBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Privacy'
      )!
      await act(async () => {
        privacyNavBtn.click()
      })
      const blockImagesToggle = container.querySelector(
        '[data-testid="privacy-block-remote-images-toggle"]'
      ) as HTMLButtonElement
      expect(blockImagesToggle.getAttribute('aria-checked')).toBe('true')

      ipcSaveSettings.mockResolvedValueOnce({ ok: true })
      await act(async () => {
        blockImagesToggle.click()
      })
      expect(ipcSaveSettings).toHaveBeenCalledTimes(1)
      expect(ipcSaveSettings.mock.calls[0][0].mcp.enabled).toBe(false)
      expect(ipcSaveSettings.mock.calls[0][0].privacy.blockRemoteImages).toBe(false)
      expect(blockImagesToggle.getAttribute('aria-checked')).toBe('false')

      // 3. User switches to AI Providers tab, clicks Anthropic API, and declines cloud confirmation
      ipcSaveSettings.mockClear()
      const aiNavBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'AI Providers'
      )!
      await act(async () => {
        aiNavBtn.click()
      })

      const anthropicBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Anthropic API')
      )!
      ipcSaveSettings.mockResolvedValueOnce({ ok: false })
      await act(async () => {
        anthropicBtn.click()
      })
      expect(ipcSaveSettings).toHaveBeenCalledTimes(1)
      expect(ipcSaveSettings.mock.calls[0][0].ai.provider).toBe('anthropic')
      // Cloud API key input only renders when draft.ai.provider === 'anthropic'; rollback keeps 'ollama'
      expect(container.querySelector('input[placeholder*="Anthropic"]')).toBeNull()
      expect(useAppStore.getState().settings?.ai.provider).toBe('ollama')

      // 4. Declining a remote Ollama URL on blur rolls the input back to localhost and skips probing the remote host
      ipcSaveSettings.mockClear()
      detectLocalAI.mockClear()
      const customUrlsToggle = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Using a custom port or remote Ollama')
      )!
      await act(async () => {
        customUrlsToggle.click()
      })
      const urlInputs = Array.from(container.querySelectorAll('input'))
      const ollamaUrlInput = urlInputs.find((inp) => inp.value === 'http://localhost:11434') as HTMLInputElement
      expect(ollamaUrlInput).toBeDefined()

      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        nativeInputValueSetter.call(ollamaUrlInput, 'http://198.51.100.25:11434')
        ollamaUrlInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(ollamaUrlInput.value).toBe('http://198.51.100.25:11434')

      ipcSaveSettings.mockResolvedValueOnce({ ok: false })
      await act(async () => {
        ollamaUrlInput.focus()
        ollamaUrlInput.blur()
      })
      expect(ipcSaveSettings).toHaveBeenCalledTimes(1)
      expect(ollamaUrlInput.value).toBe('http://localhost:11434')
      expect(detectLocalAI).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        useAppStore.setState({ settingsOpen: false })
        root.unmount()
      })
      container.remove()
    }
  })

  it('opens mailer-folded <a href> links containing tabs or line breaks while still blocking non-whitespace control chars and folded userinfo@host', async () => {
    expect(normalizeAnchorHttpHref('https://portal.vendor.example/path?\n\tid=42&\r\nview=full')).toBe(
      'https://portal.vendor.example/path?id=42&view=full'
    )
    expect(normalizeAnchorHttpHref('https:\r\n//portal.vendor.example/welcome')).toBe(
      'https://portal.vendor.example/welcome'
    )
    expect(normalizeAnchorHttpHref('www.vendor.example/\n\tdocs')).toBe('https://www.vendor.example/docs')
    expect(normalizeAnchorHttpHref('https://trusted.example\n@evil.example/login')).toBeNull()
    expect(normalizeAnchorHttpHref('https:\n//trusted.example\r\n@evil.example/login')).toBeNull()
    expect(normalizeAnchorHttpHref('https://portal.vendor.example/\u0000bad')).toBeNull()
    expect(normalizeAnchorHttpHref('https://portal.vendor.example/\u001bbad')).toBeNull()

    expect(formatLinkPreviewTitle('https://portal.vendor.example/path?\n\tid=42')).toBe(
      'Opens portal.vendor.example'
    )
    expect(formatLinkPreviewTitle('https://trusted.example\n@evil.example/login')).toBe(
      'Deceptive link (userinfo@host) — Opens evil.example'
    )

    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    ;(window as unknown as { glassmail: unknown }).glassmail = { openExternal }
    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] }
      } as unknown as AppSettings,
      accounts: [{ id: 'acc-1', provider: 'imap' } as Account]
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          React.createElement(EmailHtmlBody, {
            html: [
              '<p><a id="folded-good" href="https://portal.vendor.example/path?\n\tid=42&amp;\r\nview=full">Open Wrapped Link</a></p>',
              '<p><a id="folded-scheme" href="https:\r\n//portal.vendor.example/\r\n\treport">Open Wrapped Scheme</a></p>',
              '<p><a id="folded-phish" href="https://trusted.example\n@evil.example/login">Folded Spoof</a></p>',
              '<p><a id="esc-bad" href="https://portal.vendor.example/&#27;bad">Control Char</a></p>'
            ].join(''),
            message: {
              accountId: 'acc-1',
              from: { name: 'Updates', email: 'updates@vendor.example' },
              folderRole: 'inbox',
              senderVerified: true
            }
          })
        )
      })

      const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)!
      const shadow = host.shadowRoot!

      const foldedGood = shadow.querySelector('#folded-good') as HTMLAnchorElement
      expect(foldedGood.getAttribute('title')).toBe('Opens portal.vendor.example')
      await act(async () => {
        foldedGood.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).toHaveBeenCalledWith('https://portal.vendor.example/path?id=42&view=full')

      openExternal.mockClear()
      const foldedScheme = shadow.querySelector('#folded-scheme') as HTMLAnchorElement
      expect(foldedScheme.getAttribute('title')).toBe('Opens portal.vendor.example')
      await act(async () => {
        foldedScheme.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
      })
      expect(openExternal).toHaveBeenCalledWith('https://portal.vendor.example/report')

      openExternal.mockClear()
      const foldedPhish = shadow.querySelector('#folded-phish') as HTMLAnchorElement
      expect(foldedPhish.getAttribute('data-deceptive-userinfo')).toBe('true')
      await act(async () => {
        foldedPhish.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).not.toHaveBeenCalled()

      openExternal.mockClear()
      const escBad = shadow.querySelector('#esc-bad') as HTMLAnchorElement
      await act(async () => {
        escBad.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      expect(openExternal).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
