import { describe, expect, it } from 'vitest'
import type { Account, AISettings, MCPSettings } from '../src/shared/types'
import {
  FileIconLruCache,
  SAFE_FILE_ICON_EXTENSIONS,
  buildAutopilotRuleDeletePrompt,
  buildCrossAccountMovePrompt,
  buildVoiceProfileDeletePrompt,
  newCloudAiProviders,
  newCredentialDestinations,
  newRemoteAiHosts,
  normalizeSafeFileIconExtension,
  parseSendEmailPayload,
  widenedMcpVisibility
} from '../src/main/security/ipc-input'

const message = {
  accountId: 'acc-1',
  to: ['a@example.com'],
  subject: 'Hello',
  bodyHtml: '<p>Hi</p>',
  bodyText: 'Hi'
}

describe('parseSendEmailPayload', () => {
  it('accepts an ordinary message and keeps only known fields', () => {
    const parsed = parseSendEmailPayload({ ...message, cc: ['b@example.com'], extra: 'ignored' })
    expect(parsed).toMatchObject({ ...message, cc: ['b@example.com'] })
    expect('extra' in parsed).toBe(false)
  })

  // The mail library reads a file when a body is an object like { path: '...' }
  it.each([
    ['bodyText', { path: 'C:/secret.txt' }],
    ['bodyHtml', { path: 'C:/secret.txt' }],
    ['bodyHtml', { href: 'https://example.com' }],
    ['subject', { toString: 'x' }],
    ['to', 'a@example.com'],
    ['to', [{ address: 'a@example.com' }]],
    ['cc', [42]],
    ['accountId', 7],
    ['scheduleAt', '2030-01-01'],
    ['attachments', [{ id: 'a', filename: 'a.txt', mimeType: 'text/plain', size: 1, localPath: { path: 'x' } }]]
  ])('rejects a non-text %s', (field, value) => {
    expect(() => parseSendEmailPayload({ ...message, [field]: value })).toThrow(TypeError)
  })

  it('rejects something that is not a message at all', () => {
    expect(() => parseSendEmailPayload(null)).toThrow(TypeError)
    expect(() => parseSendEmailPayload('send')).toThrow(TypeError)
  })
})

const account = {
  id: 'acc-1',
  provider: 'imap',
  email: 'me@example.com',
  name: 'Me',
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapSecure: true,
  smtpHost: 'smtp.example.com',
  caldavUrl: 'https://dav.example.com/cal/'
} as Account

describe('newCredentialDestinations', () => {
  it('is empty when only cosmetic fields change', () => {
    expect(newCredentialDestinations(account, { ...account, name: 'Work', imapHost: 'IMAP.example.com' })).toEqual([])
  })

  it('names a new incoming, outgoing or calendar server', () => {
    expect(newCredentialDestinations(account, { ...account, imapHost: 'imap.other.test' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, smtpHost: 'smtp.other.test' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, caldavUrl: 'https://dav.other.test/cal/' })).toHaveLength(1)
    expect(newCredentialDestinations(account, { ...account, caldavUrl: 'https://dav.example.com/other/' })).toEqual([])
  })

  it('flags encryption being switched off together with a port change', () => {
    expect(newCredentialDestinations(account, { ...account, imapSecure: false, imapPort: 143 })).toHaveLength(1)
  })
})

const ai = { provider: 'ollama', ollamaUrl: 'http://localhost:11434', lmStudioUrl: 'http://localhost:1234' } as AISettings

describe('newRemoteAiHosts', () => {
  it('is empty for unchanged or local addresses', () => {
    expect(newRemoteAiHosts(ai, ai)).toEqual([])
    expect(newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'http://127.0.0.1:9999', localOpenAiUrl: 'http://[::1]:8080/v1' })).toEqual([])
  })

  it('names an address that is not on this computer', () => {
    expect(newRemoteAiHosts(ai, { ...ai, localOpenAiUrl: 'https://ai.other.test/v1' })).toEqual(['ai.other.test'])
    expect(newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'http://192.168.1.20:11434' })).toEqual(['192.168.1.20:11434'])
  })

  it('does not ask again for a remote address already in use', () => {
    const remote = { ...ai, localOpenAiUrl: 'https://ai.other.test/v1' }
    expect(newRemoteAiHosts(remote, { ...remote, ollamaModel: 'x' })).toEqual([])
  })

  it('rejects an address that is not http or https', () => {
    expect(() => newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'file:///C:/x' })).toThrow(TypeError)
    expect(() => newRemoteAiHosts(ai, { ...ai, ollamaUrl: 'not a url' })).toThrow(TypeError)
  })
})

describe('newCloudAiProviders', () => {
  it('flags switching ai.provider to any cloud or CLI subscription endpoint', () => {
    for (const provider of [
      'anthropic',
      'gemini',
      'openai',
      'grok',
      'claude-cli',
      'codex-cli',
      'antigravity-cli'
    ] as const) {
      expect(newCloudAiProviders(ai, { ...ai, provider }).length, provider).toBe(1)
    }
    // Switching between local providers or leaving a cloud provider unchanged requires no prompt
    expect(newCloudAiProviders(ai, { ...ai, provider: 'lmstudio' })).toEqual([])
    expect(newCloudAiProviders(ai, { ...ai, provider: 'local-openai' })).toEqual([])
    expect(newCloudAiProviders({ ...ai, provider: 'openai' }, { ...ai, provider: 'openai', openaiModel: 'gpt-4.1' })).toEqual([])
    expect(newCloudAiProviders({ ...ai, provider: 'openai' }, { ...ai, provider: 'ollama' })).toEqual([])
  })

  it('flags switching ai.backgroundProvider to a cloud endpoint and ignores disallowed agent CLIs', () => {
    expect(newCloudAiProviders(ai, { ...ai, backgroundProvider: 'gemini' })).toEqual([
      'Google Gemini (generativelanguage.googleapis.com) (background AI)'
    ])
    expect(newCloudAiProviders(ai, { ...ai, backgroundProvider: 'claude-cli' })).toEqual([
      'Claude CLI (Anthropic) (background AI)'
    ])
    expect(newCloudAiProviders(ai, { ...ai, backgroundProvider: 'ollama' })).toEqual([])
    expect(
      newCloudAiProviders(
        { ...ai, backgroundProvider: 'gemini' },
        { ...ai, backgroundProvider: 'gemini' }
      )
    ).toEqual([])
  })

  it('flags switching ai.decision.provider to a cloud endpoint or re-enabling a disabled cloud decision provider', () => {
    for (const provider of ['jev', 'openrouter-jev', 'gemini-decisions', 'openai-decisions'] as const) {
      expect(
        newCloudAiProviders(ai, { ...ai, decision: { enabled: true, provider } }).length,
        provider
      ).toBe(1)
    }
    expect(newCloudAiProviders(ai, { ...ai, decision: { enabled: true, provider: 'auto' } })).toEqual([])
    expect(newCloudAiProviders(ai, { ...ai, decision: { enabled: true, provider: 'local-fast' } })).toEqual([])
    expect(newCloudAiProviders(ai, { ...ai, decision: { enabled: true, provider: 'off' } })).toEqual([])

    const disabledCloud: AISettings = { ...ai, decision: { enabled: false, provider: 'jev' } }
    expect(newCloudAiProviders(disabledCloud, { ...ai, decision: { enabled: true, provider: 'jev' } })).toEqual([
      'Jev Decision AI (api.typesafe.ai)'
    ])
  })
})

describe('widenedMcpVisibility', () => {
  const baseMcp: MCPSettings = {
    enabled: false,
    allowMutations: false,
    hiddenAccountIds: ['acc-1', 'acc-2'],
    hiddenFolders: ['trash', 'drafts'],
    hiddenSenders: ['@company.com', 'counsel@legal.example']
  }

  it('is empty when visibility stays the same or becomes stricter', () => {
    expect(widenedMcpVisibility(baseMcp, baseMcp)).toEqual([])
    expect(
      widenedMcpVisibility(baseMcp, {
        ...baseMcp,
        hiddenAccountIds: ['acc-1', 'acc-2', 'acc-3'],
        hiddenFolders: ['TRASH', 'Drafts', 'junk'],
        hiddenSenders: ['@COMPANY.COM', 'counsel@legal.example', '@secret.org']
      })
    ).toEqual([])
    expect(widenedMcpVisibility({ ...baseMcp, enabled: true }, { ...baseMcp, enabled: false })).toEqual([])
  })

  it('flags enabling MCP or removing entries from hiddenAccountIds, hiddenFolders, or hiddenSenders', () => {
    expect(widenedMcpVisibility(baseMcp, { ...baseMcp, enabled: true })).toEqual([
      'enabling local AI agent (MCP) access'
    ])
    expect(
      widenedMcpVisibility(
        baseMcp,
        { ...baseMcp, hiddenAccountIds: ['acc-1'] },
        new Map([['acc-2', 'private@example.com']])
      )
    ).toEqual(['sharing account private@example.com'])
    expect(widenedMcpVisibility(baseMcp, { ...baseMcp, hiddenFolders: ['trash'] })).toEqual([
      'unhiding folder drafts'
    ])
    expect(widenedMcpVisibility(baseMcp, { ...baseMcp, hiddenSenders: ['@company.com'] })).toEqual([
      'unhiding sender counsel@legal.example'
    ])
  })

  it('rejects malformed MCP list payloads', () => {
    expect(() => widenedMcpVisibility(baseMcp, null as unknown as MCPSettings)).toThrow(TypeError)
    expect(() =>
      widenedMcpVisibility(baseMcp, { ...baseMcp, hiddenSenders: 'none' as unknown as string[] })
    ).toThrow(TypeError)
  })
})

describe('destructive & cross-account confirmation prompts', () => {
  it('builds cross-account move, Autopilot rule delete, and Voice profile delete prompts', () => {
    expect(
      buildCrossAccountMovePrompt({
        sourceEmails: [],
        targetAccount: { email: 'dest@example.com', name: 'Dest' },
        targetFolderRole: 'inbox',
        threadCount: 0
      })
    ).toBeNull()

    const movePrompt = buildCrossAccountMovePrompt({
      sourceEmails: ['work@example.com'],
      targetAccount: { email: 'archive@example.org', name: 'Archive' },
      targetFolderRole: 'custom',
      targetFolderName: 'Legal',
      threadCount: 2,
      firstSubject: 'Q4 Contract'
    })
    expect(movePrompt).not.toBeNull()
    expect(movePrompt?.message).toContain('2 conversations')
    expect(movePrompt?.message).toContain('archive@example.org')
    expect(movePrompt?.detail).toContain('work@example.com')
    expect(movePrompt?.detail).toContain('Legal')

    const rulePrompt = buildAutopilotRuleDeletePrompt({ name: 'Clean 2FA' })
    expect(rulePrompt.message).toContain('Clean 2FA')
    expect(rulePrompt.confirmLabel).toBe('Delete rule')

    const voicePrompt = buildVoiceProfileDeletePrompt({ name: 'Direct Executive' })
    expect(voicePrompt.message).toContain('Direct Executive')
    expect(voicePrompt.confirmLabel).toBe('Delete voice profile')
  })
})

describe('SAFE_FILE_ICON_EXTENSIONS & FileIconLruCache', () => {
  it('allows safe document, media, and archive extensions and rejects executables, shortcuts, installers, and scripts', () => {
    for (const safe of ['.pdf', '.PDF', ' .docx ', '.xlsx', '.pptx', '.png', '.mp3', '.mp4', '.zip', '.7z']) {
      expect(normalizeSafeFileIconExtension(safe), safe).toBe(safe.trim().toLowerCase())
    }
    for (const unsafe of [
      '.exe',
      '.lnk',
      '.msi',
      '.scr',
      '.bat',
      '.cmd',
      '.ps1',
      '.vbs',
      '.js',
      '.hta',
      '.dll',
      '.cpl',
      '.reg',
      '.url',
      '.scf',
      '.library-ms',
      '.ico',
      '.cur',
      '.ani',
      '.svg',
      '.html',
      '.htm',
      '.docm',
      '.xlsm',
      '.pptm',
      '.iso',
      '.vhd',
      '..\\pdf',
      '',
      null,
      42
    ]) {
      expect(normalizeSafeFileIconExtension(unsafe), String(unsafe)).toBeNull()
      if (typeof unsafe === 'string') {
        expect(SAFE_FILE_ICON_EXTENSIONS.has(unsafe.toLowerCase())).toBe(false)
      }
    }
  })

  it('caps cached icons with genuine LRU eviction', () => {
    const cache = new FileIconLruCache(3)
    cache.set('.pdf', 'data:pdf')
    cache.set('.docx', 'data:docx')
    cache.set('.xlsx', null)
    expect(cache.size).toBe(3)

    // Touch .pdf so .docx becomes least-recently-used
    expect(cache.get('.pdf')).toBe('data:pdf')
    cache.set('.png', 'data:png')

    expect(cache.size).toBe(3)
    expect(cache.get('.docx')).toBeUndefined()
    expect(cache.get('.pdf')).toBe('data:pdf')
    expect(cache.get('.xlsx')).toBeNull()
    expect(cache.get('.png')).toBe('data:png')
  })
})
