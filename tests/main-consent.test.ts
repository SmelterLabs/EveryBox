import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { askAboutSavedOllamaCloudModel, confirmLocalAi, shareNewAccountWithAgents } from '../src/main/security/consent'
import { cleanAiSettings, newCloudAiProviders, newRemoteAiHosts } from '../src/main/security/ipc-input'
import { resolveAttachmentExtension } from '../src/shared/attachmentUtils'
import type { Account, AISettings, AppSettings, Message } from '../src/shared/types'

const ai = (over: Record<string, unknown> = {}): AISettings =>
  ({ provider: 'unconfigured', ollamaUrl: '', ollamaModel: '', lmStudioUrl: '', lmStudioModel: '', ...over }) as AISettings

describe('an AI server found on this computer', () => {
  it('is named with its address in the question', async () => {
    const ask = vi.fn(async (_opts: { message: string; detail: string }) => false)
    const picked = { ai: ai({ provider: 'local-openai', localOpenAiUrl: 'http://127.0.0.1:8080' }), providerLabel: 'Local Server (llama)' }
    expect(await confirmLocalAi(picked, ask)).toBe(false)
    const { message, detail } = ask.mock.calls[0][0]
    expect(`${message} ${detail}`).toMatch(/Local Server \(llama\)[\s\S]*127\.0\.0\.1:8080/)
  })

  it('is saved nowhere in the app without that question', () => {
    const index = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    const saves = index.match(/\.\.\.picked\.ai|ai: picked\.ai/g)?.length ?? 0
    expect(saves).toBeGreaterThan(0)
    expect(index.split('await confirmLocalAi(picked').length - 1).toBe(saves)
  })
})

describe('an Ollama cloud model saved by a version that did not ask', () => {
  const store = (over: Record<string, unknown> = {}) => {
    let settings = { ai: ai({ provider: 'ollama', ollamaModel: 'big:cloud', ...over }) } as unknown as AppSettings
    const kv = new Map<string, string>()
    return {
      getSettings: () => settings,
      saveSettings: (s: AppSettings) => void (settings = s),
      getRawKv: (k: string) => kv.get(k) ?? null,
      setRawKv: (k: string, v: string) => void kv.set(k, v)
    }
  }

  it('is asked about once, by name, and used after a yes', async () => {
    const db = store()
    const ask = vi.fn(async (_o: { message: string }) => true)
    // Several mails are refused at once
    expect(await Promise.all([1, 2, 3].map(() => askAboutSavedOllamaCloudModel(db, ask)))).toEqual([true, false, false])
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0].message).toContain('big:cloud')
    expect(db.getSettings().ai.ollamaCloudApproved).toBe('big:cloud')
    expect(await askAboutSavedOllamaCloudModel(db, ask)).toBe(false)
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('gets no mail after a no, and the question does not come back until another one is chosen', async () => {
    const db = store()
    const ask = vi.fn(async () => false)
    await askAboutSavedOllamaCloudModel(db, ask)
    await askAboutSavedOllamaCloudModel(db, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(db.getSettings().ai.ollamaCloudApproved).toBeUndefined()
    db.saveSettings({ ...db.getSettings(), ai: ai({ provider: 'ollama', ollamaModel: 'other:cloud' }) })
    await askAboutSavedOllamaCloudModel(db, ask)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('is not approved when the model was changed while the question was open, nor asked about when local', async () => {
    const db = store()
    await askAboutSavedOllamaCloudModel(db, async () => {
      db.saveSettings({ ...db.getSettings(), ai: ai({ provider: 'ollama', ollamaModel: 'sneaky:cloud' }) })
      return true
    })
    expect(db.getSettings().ai.ollamaCloudApproved).toBeUndefined()
    const ask = vi.fn(async () => true)
    await askAboutSavedOllamaCloudModel(store({ ollamaModel: 'llama3.2' }), ask)
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('an account added while agents may read mail', () => {
  const store = (enabled: boolean, hidden: string[] = []) => {
    let settings = { mcp: { enabled, hiddenAccountIds: hidden } } as unknown as AppSettings
    return {
      getSettings: () => settings,
      saveSettings: (s: AppSettings) => void (settings = s),
      hidden: () => settings.mcp.hiddenAccountIds
    }
  }

  it('is hidden from them until the person says yes', async () => {
    const db = store(true)
    let answer!: (yes: boolean) => void
    const asked = shareNewAccountWithAgents(db, { id: 'new', email: 'me@work.example' }, () => new Promise((r) => (answer = r)))
    expect(db.hidden()).toEqual(['new'])
    answer(true)
    await asked
    expect(db.hidden()).toEqual([])
  })

  it('stays hidden after a no, and nobody is asked when agents are off or it is hidden already', async () => {
    const db = store(true, ['old'])
    await shareNewAccountWithAgents(db, { id: 'new', email: 'x' }, async () => false)
    expect(db.hidden()).toEqual(['old', 'new'])
    const ask = vi.fn(async () => true)
    await shareNewAccountWithAgents(db, { id: 'old', email: 'x' }, ask)
    await shareNewAccountWithAgents(store(false), { id: 'new', email: 'x' }, ask)
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('saving a draft over an earlier one', () => {
  it('never takes received mail for the earlier draft', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-draft-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount({ id: 'a', provider: 'outlook-local', name: 'a', email: 'me@a.example', color: '#000000', isEnabled: true } as Account)
    const add = (id: string, isDraft: boolean): void =>
      db.upsertMessageAndThread(
        {
          id, accountId: 'a', threadId: `t-${id}`, remoteId: id, from: { name: '', email: 'x@y.example' }, to: [], cc: [], bcc: [], subject: 's',
          snippet: '', bodyText: '', bodyHtml: '', date: 1, isRead: true, isStarred: false, isDraft, isSent: false, folderRole: 'drafts',
          folderName: 'Drafts', labels: [], category: 'people', hasAttachments: false, attachments: [], trackersBlocked: 0
        } as Message,
        id
      )
    add('received', false)
    add('draft', true)
    expect([db.hasDraftMessage('a', 'received'), db.hasDraftMessage('a', 'draft')]).toEqual([false, true])
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('removes the earlier draft and nothing else of its conversation, whatever the mail service answers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-draft-'))
    const db = new GlassmailDB(dir)
    db.upsertAccount({ id: 'a', provider: 'gmail', name: 'a', email: 'me@a.example', color: '#000000', isEnabled: true } as Account)
    const add = (id: string, folderRole: string, threadId = 'a|t'): void =>
      db.upsertMessageAndThread(
        {
          id, accountId: 'a', threadId, remoteId: id, from: { name: '', email: 'x@y.example' }, to: [], cc: [], bcc: [], subject: 's',
          snippet: '', bodyText: '', bodyHtml: '', date: 1, isRead: true, isStarred: false, isDraft: folderRole === 'drafts', isSent: false,
          folderRole, folderName: folderRole, labels: [], category: 'people', hasAttachments: false, attachments: [], trackersBlocked: 0
        } as Message,
        threadId
      )
    add('received', 'inbox')
    add('other-draft', 'drafts')
    add('draft', 'drafts')
    add('alone', 'drafts', 'a|alone')
    db.removeLocalMessages([{ id: 'draft', thread_id: 'a|t' }, { id: 'alone', thread_id: 'a|alone' }])
    expect(db.getThreadDetail('a|t')?.messages.map((m) => m.id).sort()).toEqual(['other-draft', 'received'])
    expect(db.getThreadDetail('a|alone')).toBeNull()
    db.db.close()
    rmSync(dir, { recursive: true, force: true })

    const index = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    const save = index.slice(index.indexOf("ipcMain.handle('mail:save-draft'"), index.indexOf("ipcMain.handle('composer:autosave-get'"))
    expect(save).toContain('removeLocalMessages(')
    expect(save).not.toContain('deleteThreadsPermanently')
  })
})

describe('AI settings sent by the page', () => {
  it.each(['x', 'OpenAI', 'openai ', '__proto__', 'constructor'])('refuses the unknown provider "%s"', (provider) => {
    expect(() => cleanAiSettings(ai({ provider }), ai())).toThrow(/provider/)
    expect(() => cleanAiSettings(ai({ backgroundProvider: provider }), ai())).toThrow(/provider/)
    expect(() => cleanAiSettings(ai({ decision: { enabled: true, provider } }), ai())).toThrow(/provider/)
  })

  it('takes every provider the app offers, and keeps one that was saved before', () => {
    for (const provider of ['unconfigured', 'local-openai', 'ollama', 'lmstudio', 'claude-cli', 'codex-cli', 'antigravity-cli', 'anthropic', 'gemini', 'openai', 'grok']) {
      expect(cleanAiSettings(ai({ provider }), ai()).provider).toBe(provider)
    }
    for (const provider of ['auto', 'jev', 'gemini-decisions', 'openai-decisions', 'openrouter-jev', 'local-fast', 'off']) {
      expect(cleanAiSettings(ai({ decision: { enabled: true, provider } }), ai()).decision?.provider).toBe(provider)
    }
    expect(cleanAiSettings(ai({ provider: 'older' }), ai({ provider: 'older' })).provider).toBe('older')
    expect(newCloudAiProviders(ai(), ai({ provider: 'openai' }))).toHaveLength(1)
  })

  it.each(['http:/127.0.0.1:11434', 'http:\\\\127.0.0.1', 'http:127.0.0.1', 'ht\ttp://127.0.0.1', 'https:/localhost'])(
    'refuses the server address %j, which is read in two ways',
    (url) => expect(() => newRemoteAiHosts(ai(), ai({ ollamaUrl: url }))).toThrow(/http/)
  )

  it('takes ordinary addresses, with or without a scheme as saved before', () => {
    expect(newRemoteAiHosts(ai(), ai({ ollamaUrl: 'http://localhost:11434' }))).toEqual([])
    expect(newRemoteAiHosts(ai(), ai({ ollamaUrl: ' HTTPS://gpu.lan:11434/ ' }))).toEqual(['gpu.lan:11434'])
    expect(newRemoteAiHosts(ai({ ollamaUrl: 'odd' }), ai({ ollamaUrl: 'odd' }))).toEqual([])
  })
})

describe('the type shown for an attachment', () => {
  it.each([
    ['Invoice.exe.', '.exe'],
    ['Invoice.exe\u200b', '.exe'],
    ['Invoice.exe \u00a0', '.exe'],
    ['Invoice.\uff45\uff58\uff45', '.exe'],
    ['Invoice\uff0eexe', '.exe'],
    ['Invoice\u2024exe', '.exe'],
    ['Invoice.e\u200bxe', '.exe'],
    ['Invoice.verylongextension', '']
  ])('is that of the file it is saved as: %j', (name, ext) => {
    expect(resolveAttachmentExtension(name, 'application/pdf')).toBe(ext)
  })

  it('comes from the declared type only when the name has none', () => {
    expect(resolveAttachmentExtension('Invoice', 'application/pdf')).toBe('.pdf')
    expect(resolveAttachmentExtension('.gitignore', 'text/plain')).toBe('.txt')
    expect(resolveAttachmentExtension('scan', 'constructor')).toBe('')
  })
})
