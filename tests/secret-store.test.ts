import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ packaged: true, keyring: true }))
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electron.packaged
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => electron.keyring,
    encryptString: (s: string) => Buffer.from(`sealed:${s}`, 'utf8'),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8')
      if (!s.startsWith('sealed:')) throw new Error('cannot decrypt')
      return s.slice(7)
    }
  }
}))

import { SecretStore } from '../src/main/security/secrets'

let dir: string
const vaultPath = (): string => join(dir, 'secrets.dpapi.json')
const writeVault = (v: Record<string, string>): void => writeFileSync(vaultPath(), JSON.stringify(v))
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'everybox-secrets-'))
  electron.packaged = true
  electron.keyring = true
})
afterEach(() => vi.unstubAllEnvs())
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('secret store', () => {
  it('moves a vault that cannot be read aside instead of overwriting it', () => {
    writeFileSync(vaultPath(), '{"imap_pass:a": "trunc')
    const store = new SecretStore(dir)
    store.set('ai_key:openai', 'value-1')
    const aside = readdirSync(dir).filter((f) => f.startsWith('secrets.dpapi.json.unreadable-'))
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(dir, aside[0]), 'utf8')).toBe('{"imap_pass:a": "trunc')
    expect(existsSync(vaultPath())).toBe(true)
  })

  it('saves nothing and says so when the system cannot encrypt', () => {
    vi.stubEnv('NODE_ENV', 'production')
    electron.keyring = false
    const store = new SecretStore(dir)
    expect(store.trySet('ai_key:openai', 'value-1')).toEqual({ ok: false, error: expect.stringMatching(/nothing was saved/) })
    expect(existsSync(vaultPath())).toBe(false)
    electron.keyring = true
    expect(store.trySet('ai_key:openai', 'value-1')).toEqual({ ok: true })
    expect(store.get('ai_key:openai')).toBe('value-1')
  })

  it('refuses unencrypted legacy entries in the installed app', () => {
    writeVault({ 'ai_key:openai': b64('plain:planted') })
    expect(new SecretStore(dir).get('ai_key:openai')).toBeNull()
    electron.packaged = false
    expect(new SecretStore(dir).get('ai_key:openai')).toBe('planted')
  })

  it('reports a secret as present only when it can be decrypted', () => {
    writeVault({ good: b64('sealed:x'), broken: b64('garbage') })
    const store = new SecretStore(dir)
    expect(store.has('good')).toBe(true)
    expect(store.has('broken')).toBe(false)
    expect(store.has('missing')).toBe(false)
  })
})
