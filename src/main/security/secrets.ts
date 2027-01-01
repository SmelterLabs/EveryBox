import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tightenPosixPathMode } from './posix-permissions'

export const GOOGLE_OAUTH_SECRET_KEY = 'google_oauth_client_secret'

interface SecretVault {
  [key: string]: string // base64 encrypted buffer (DPAPI on Windows, the desktop keyring on Linux)
}

export class SecretStore {
  private filePath: string
  private cache: SecretVault = {}

  constructor(userDataDir: string) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own data folder plus a fixed file name
    this.filePath = join(userDataDir, 'secrets.dpapi.json')
    this.load()
  }

  // A vault that cannot be read is moved aside with a timestamp, never overwritten by the next save
  private load(): void {
    if (!existsSync(this.filePath)) return
    const text = readFileSync(this.filePath, 'utf8')
    try {
      this.cache = JSON.parse(text)
    } catch {
      const aside = `${this.filePath}.unreadable-${Date.now()}`
      renameSync(this.filePath, aside)
      console.error(`[secrets] The saved secrets could not be read and were moved to ${aside}. Sign in again to restore them.`)
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      tightenPosixPathMode(dir, 0o700, 'secrets')
    }
    const tmpPath = `${this.filePath}.tmp`
    writeFileSync(tmpPath, JSON.stringify(this.cache, null, 2), { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      tightenPosixPathMode(tmpPath, 0o600, 'secrets')
    }
    renameSync(tmpPath, this.filePath)
  }

  set(key: string, plaintext: string): void {
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(plaintext)
      this.cache[key] = encrypted.toString('base64')
    } else if (process.env.NODE_ENV === 'test') {
      // Fallback strictly in headless test environment without OS keyring
      this.cache[key] = Buffer.from(`plain:${plaintext}`, 'utf8').toString('base64')
    } else {
      throw new Error(
        process.platform === 'linux'
          ? 'This computer has no unlocked keyring to protect passwords with, so nothing was saved. Install or unlock GNOME Keyring or KWallet, then restart EveryBox.'
          : 'The operating system could not encrypt this password, so nothing was saved. Restart EveryBox and try again.'
      )
    }
    this.persist()
  }

  /** Saves for a screen that has to tell the person when it did not work. */
  trySet(key: string, plaintext: string): { ok: true } | { ok: false; error: string } {
    try {
      this.set(key, plaintext)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  get(key: string): string | null {
    const raw = this.cache[key]
    if (!raw) return null
    try {
      const buf = Buffer.from(raw, 'base64')
      const asUtf8 = buf.toString('utf8')
      if (asUtf8.startsWith('plain:')) {
        // Unencrypted entries are only a development migration path; the installed app refuses them
        if (app.isPackaged) return null
        const plaintext = asUtf8.slice(6)
        if (safeStorage.isEncryptionAvailable()) {
          // Transparently upgrade legacy plaintext entries to OS-encrypted storage
          this.set(key, plaintext)
        }
        return plaintext
      }
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(buf)
      }
      return null
    } catch {
      return null
    }
  }

  delete(key: string): void {
    delete this.cache[key]
    this.persist()
  }

  has(key: string): boolean {
    return this.get(key) !== null
  }
}
