// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '../src/shared/types'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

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
      getVersion: () => '0.1.0',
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

import {
  AttachmentBar,
  SAFE_OS_ICON_EXTENSIONS,
  clearAttachmentOsIconCache
} from '../src/renderer/src/components/AttachmentBar'
import { SAFE_FILE_ICON_EXTENSIONS } from '../src/main/security/ipc-input'
import { GMAIL_AND_CALENDAR_SCOPES } from '../src/main/mail/gmail-oauth'

describe('Google OAuth narrowed calendar scopes', () => {
  it('requests calendar.events and calendar.readonly instead of full calendar scope', () => {
    expect(GMAIL_AND_CALENDAR_SCOPES).toContain('https://www.googleapis.com/auth/calendar.events')
    expect(GMAIL_AND_CALENDAR_SCOPES).toContain('https://www.googleapis.com/auth/calendar.readonly')
    expect(GMAIL_AND_CALENDAR_SCOPES).not.toContain('https://www.googleapis.com/auth/calendar')
    expect(GMAIL_AND_CALENDAR_SCOPES).toEqual([
      'https://www.googleapis.com/auth/gmail.modify',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile'
    ])
  })
})

describe('AttachmentBar safe OS file-icon probing', () => {
  let container: HTMLDivElement

  beforeEach(() => {
    clearAttachmentOsIconCache()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
    clearAttachmentOsIconCache()
  })

  it('keeps renderer and main-process safe file-icon allowlists identical', () => {
    expect(Array.from(SAFE_OS_ICON_EXTENSIONS).sort()).toEqual(
      Array.from(SAFE_FILE_ICON_EXTENSIONS).sort()
    )
  })

  it('only probes OS file icons for allowlisted extensions and renders bundled icons for executables and scripts', async () => {
    const getFileIcon = vi.fn(async (ext: string) => `data:image/png;base64,fake-${ext.slice(1)}`)
    ;(window as unknown as { glassmail: Record<string, unknown> }).glassmail = {
      getFileIcon,
      openAttachment: vi.fn(),
      downloadAttachment: vi.fn(),
      saveAttachmentAs: vi.fn(),
      saveAllAttachments: vi.fn(),
      copyText: vi.fn()
    }

    const attachments: Attachment[] = [
      { id: '1', messageId: 'm1', filename: 'report.pdf', mimeType: 'application/pdf', size: 2048, isInline: false },
      { id: '2', messageId: 'm1', filename: 'setup.exe', mimeType: 'application/octet-stream', size: 4096, isInline: false },
      { id: '3', messageId: 'm1', filename: 'invoice.lnk', mimeType: 'application/octet-stream', size: 1024, isInline: false },
      { id: '4', messageId: 'm1', filename: 'agent.msi', mimeType: 'application/octet-stream', size: 8192, isInline: false },
      { id: '5', messageId: 'm1', filename: 'saver.scr', mimeType: 'application/octet-stream', size: 2048, isInline: false },
      { id: '6', messageId: 'm1', filename: 'deploy.bat', mimeType: 'text/plain', size: 512, isInline: false },
      { id: '7', messageId: 'm1', filename: 'provision.ps1', mimeType: 'text/plain', size: 512, isInline: false },
      { id: '8', messageId: 'm1', filename: 'archive.zip', mimeType: 'application/zip', size: 16384, isInline: false }
    ]

    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(AttachmentBar, { attachments, accountId: 'acc-1' }))
    })
    await act(async () => {
      await Promise.resolve()
    })

    const probedExts = getFileIcon.mock.calls.map((c) => c[0])
    expect(probedExts.sort()).toEqual(['.pdf', '.zip'])
    for (const unsafe of ['.exe', '.lnk', '.msi', '.scr', '.bat', '.ps1']) {
      expect(probedExts).not.toContain(unsafe)
    }

    // Native <img> icons render only for .pdf and .zip; unsafe extensions render bundled SVG icons + badges
    const imgs = Array.from(container.querySelectorAll('img'))
    expect(imgs.map((img) => img.getAttribute('alt')).sort()).toEqual(['.PDF', '.ZIP'])
    expect(container.textContent).toContain('.EXE')
    expect(container.textContent).toContain('.LNK')
    expect(container.textContent).toContain('.MSI')
    expect(container.textContent).toContain('.SCR')
    expect(container.textContent).toContain('.BAT')
    expect(container.textContent).toContain('.PS1')

    await act(async () => {
      root.unmount()
    })
  })
})

describe('Main-process IPC confirmation gates & icon-probe lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup race
      }
    }
  })

  it('enforces confirmInMainProcess on settings:save, mail:move-to-account, autopilot:delete-rule, voices:delete, and wipes everybox-icon-probe on startup and exit', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'everybox-main-ipc-'))
    tempDirs.push(userDataDir)

    const iconProbeDir = join(tmpdir(), 'everybox-icon-probe')
    mkdirSync(iconProbeDir, { recursive: true })
    const staleProbeFile = join(iconProbeDir, 'stale.txt')
    writeFileSync(staleProbeFile, 'stale')
    expect(existsSync(staleProbeFile)).toBe(true)

    let readyResolve!: () => void
    electronState.userDataDir = userDataDir
    electronState.dialogResponse = 0
    electronState.ipcHandlers.clear()
    electronState.appListeners.clear()
    electronState.readyPromise = new Promise<void>((res) => {
      readyResolve = res
    })
    electronState.showMessageBoxMock = vi.fn(async () => ({ response: electronState.dialogResponse }))
    electronState.getFileIconMock = vi.fn(async () => ({
      isEmpty: () => false,
      toDataURL: () => 'data:image/png;base64,pdficon'
    }))

    // Prevent background sync / timers from making real network calls
    vi.useFakeTimers()
    try {
      const { pathToFileURL } = await import('url')
      const trustedRendererUrl = pathToFileURL(join(process.cwd(), 'src/renderer/index.html')).toString()
      await import('../src/main/index')

      // 1. Startup wiped stale %TEMP%\everybox-icon-probe synchronously when lock was acquired
      expect(existsSync(staleProbeFile)).toBe(false)
      expect(existsSync(iconProbeDir)).toBe(false)

      readyResolve()
      for (let i = 0; i < 20; i++) {
        await Promise.resolve()
      }
      expect(electronState.ipcHandlers.has('util:file-icon')).toBe(true)

      const trustedEvent = {
        senderFrame: { url: trustedRendererUrl },
        sender: { isDestroyed: () => false, send: vi.fn() }
      }

      // 2. util:file-icon blocks unsafe extensions without touching disk or app.getFileIcon
      const fileIconHandler = electronState.ipcHandlers.get('util:file-icon')!
      for (const unsafe of ['.exe', '.lnk', '.msi', '.scr', '.bat', '.ps1']) {
        expect(await fileIconHandler(trustedEvent, unsafe)).toBeNull()
      }
      expect(electronState.getFileIconMock).not.toHaveBeenCalled()
      expect(existsSync(iconProbeDir)).toBe(false)

      // Safe extension probes once and hits LRU cache on second call
      expect(await fileIconHandler(trustedEvent, '.pdf')).toBe('data:image/png;base64,pdficon')
      expect(await fileIconHandler(trustedEvent, '.PDF')).toBe('data:image/png;base64,pdficon')
      expect(electronState.getFileIconMock).toHaveBeenCalledTimes(1)
      expect(existsSync(join(iconProbeDir, 'probe.pdf'))).toBe(true)

      // 3. settings:save gates cloud AI provider switches and MCP visibility widening
      const getSettings = electronState.ipcHandlers.get('settings:get')!
      const saveSettings = electronState.ipcHandlers.get('settings:save')!
      const baseSettings = (await getSettings(trustedEvent)) as Record<string, any>

      // Declined cloud AI switch
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const cloudDenied = (await saveSettings(trustedEvent, {
        ...baseSettings,
        ai: { ...baseSettings.ai, provider: 'openai' }
      })) as { ok: boolean }
      expect(cloudDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(((await getSettings(trustedEvent)) as Record<string, any>).ai.provider).toBe(baseSettings.ai.provider)

      // Confirmed cloud AI switch
      electronState.dialogResponse = 1
      const cloudAllowed = (await saveSettings(trustedEvent, {
        ...baseSettings,
        ai: { ...baseSettings.ai, provider: 'openai' }
      })) as { ok: boolean }
      expect(cloudAllowed.ok).toBe(true)
      expect(((await getSettings(trustedEvent)) as Record<string, any>).ai.provider).toBe('openai')

      // Declined MCP widening (enabling MCP)
      const afterCloud = (await getSettings(trustedEvent)) as Record<string, any>
      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const mcpDenied = (await saveSettings(trustedEvent, {
        ...afterCloud,
        mcp: { ...afterCloud.mcp, enabled: true }
      })) as { ok: boolean }
      expect(mcpDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(((await getSettings(trustedEvent)) as Record<string, any>).mcp.enabled).toBe(false)

      // 4. autopilot:delete-rule requires confirmation
      const saveRule = electronState.ipcHandlers.get('autopilot:save-rule')!
      const listRules = electronState.ipcHandlers.get('autopilot:list-rules')!
      const deleteRule = electronState.ipcHandlers.get('autopilot:delete-rule')!
      const createdRule = (await saveRule(trustedEvent, {
        name: 'Archive Alerts',
        prompt: 'archive alerts',
        enabled: true,
        conditions: { fromContains: '@alerts.example.com' },
        actions: [{ type: 'archive' }],
        runCount: 0
      })) as { id: string }

      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const delRuleDenied = (await deleteRule(trustedEvent, createdRule.id)) as { ok: boolean }
      expect(delRuleDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(((await listRules(trustedEvent)) as Array<{ id: string }>).some((r) => r.id === createdRule.id)).toBe(true)

      electronState.dialogResponse = 1
      const delRuleOk = (await deleteRule(trustedEvent, createdRule.id)) as { ok: boolean }
      expect(delRuleOk.ok).toBe(true)
      expect(((await listRules(trustedEvent)) as Array<{ id: string }>).some((r) => r.id === createdRule.id)).toBe(false)

      // 5. voices:delete requires confirmation
      const saveVoice = electronState.ipcHandlers.get('voices:save')!
      const listVoices = electronState.ipcHandlers.get('voices:list')!
      const deleteVoice = electronState.ipcHandlers.get('voices:delete')!
      await saveVoice(trustedEvent, {
        id: 'voice-test-1',
        kind: 'business',
        name: 'Executive Brief',
        description: 'Direct and concise',
        accountIds: [],
        styleSummary: 'Short paragraphs.',
        sampleCount: 5,
        updatedAt: Date.now()
      })

      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const delVoiceDenied = (await deleteVoice(trustedEvent, 'voice-test-1')) as { ok: boolean }
      expect(delVoiceDenied.ok).toBe(false)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)
      expect(((await listVoices(trustedEvent)) as Array<{ id: string }>).some((v) => v.id === 'voice-test-1')).toBe(true)

      electronState.dialogResponse = 1
      const delVoiceOk = (await deleteVoice(trustedEvent, 'voice-test-1')) as { ok: boolean }
      expect(delVoiceOk.ok).toBe(true)
      expect(((await listVoices(trustedEvent)) as Array<{ id: string }>).some((v) => v.id === 'voice-test-1')).toBe(false)

      // 6. mail:move-to-account requires confirmation for cross-account move
      await electronState.ipcHandlers.get('accounts:restore-demo')!(trustedEvent)
      const accounts = (await (electronState.ipcHandlers.get('accounts:list')!(trustedEvent))) as Array<{ id: string }>
      expect(accounts.length).toBeGreaterThanOrEqual(2)
      const srcThreads = (await (electronState.ipcHandlers.get('mail:list-threads')!(trustedEvent, {
        accountIds: [accounts[0].id],
        mailbox: 'inbox'
      }))) as Array<{ id: string }>
      expect(srcThreads.length).toBeGreaterThan(0)

      electronState.dialogResponse = 0
      electronState.showMessageBoxMock.mockClear()
      const moveDenied = (await (electronState.ipcHandlers.get('mail:move-to-account')!(
        trustedEvent,
        [srcThreads[0].id],
        accounts[1].id,
        'inbox'
      ))) as { ok: boolean; movedThreads: number }
      expect(moveDenied.ok).toBe(false)
      expect(moveDenied.movedThreads).toBe(0)
      expect(electronState.showMessageBoxMock).toHaveBeenCalledTimes(1)

      // 7. Exit (will-quit) wipes %TEMP%\everybox-icon-probe
      for (const listener of electronState.appListeners.get('will-quit') || []) {
        listener()
      }
      expect(existsSync(iconProbeDir)).toBe(false)
    } finally {
      for (const listener of electronState.appListeners.get('window-all-closed') || []) {
        listener()
      }
      vi.useRealTimers()
    }
  })
})
