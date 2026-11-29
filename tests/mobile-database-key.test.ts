import { describe, expect, it } from 'vitest'
import { DB_KEY_SECRET, openEncryptedDatabase } from '../apps/mobile/src/db/encryptedOpen'

const KEY_A = 'a'.repeat(64)
const KEY_B = Array.from({ length: 64 }, (_, i) => (i % 16).toString(16)).join('')

function fakeDb(counts: { main: number; legacy: number; legacyVersion?: number }) {
  const statements: string[] = []
  return {
    statements,
    execSync(source: string) {
      statements.push(source)
    },
    getFirstSync<T>(source: string): T | null {
      statements.push(source)
      if (source.includes('legacy.sqlite_master')) return { n: counts.legacy } as T
      if (source.includes('sqlite_master')) return { n: counts.main } as T
      if (source.includes('legacy.user_version')) return { user_version: counts.legacyVersion ?? 0 } as T
      return null
    }
  }
}

function memoryVault(initial: Record<string, string> = {}, saves = true) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    async getSecret(key: string) {
      return store.get(key) ?? null
    },
    async setSecret(key: string, value: string) {
      if (saves) store.set(key, value)
      return saves
    }
  }
}

function io(vault: ReturnType<typeof memoryVault>, db: ReturnType<typeof fakeDb>, removed: string[] = []) {
  return {
    vault,
    randomHex: () => KEY_B,
    open: () => db,
    legacyPath: '/data/app/files/SQLite/everybox.sqlite',
    removeLegacy: () => removed.push('legacy')
  }
}

describe('mobile database encryption', () => {
  it('applies the stored raw key as the very first statement', async () => {
    const db = fakeDb({ main: 5, legacy: 0 })
    await openEncryptedDatabase(io(memoryVault({ [DB_KEY_SECRET]: KEY_A }), db))
    expect(db.statements[0]).toBe(`PRAGMA key = "x'${KEY_A}'";`)
  })

  it('creates a random key in the vault on first open and uses what the vault returns', async () => {
    const vault = memoryVault()
    const db = fakeDb({ main: 0, legacy: 0 })
    await openEncryptedDatabase(io(vault, db))
    expect(vault.store.get(DB_KEY_SECRET)).toBe(KEY_B)
    expect(db.statements[0]).toBe(`PRAGMA key = "x'${KEY_B}'";`)
  })

  it('stays closed when the vault cannot be read', async () => {
    let opened = false
    const vault = {
      getSecret: async () => {
        throw new Error('Keystore unavailable')
      },
      setSecret: async () => true
    }
    await expect(
      openEncryptedDatabase({ ...io(memoryVault(), fakeDb({ main: 0, legacy: 0 })), vault, open: () => {
        opened = true
        return fakeDb({ main: 0, legacy: 0 })
      } })
    ).rejects.toThrow()
    expect(opened).toBe(false)
  })

  it('stays closed when a new key cannot be saved or the stored key is malformed', async () => {
    const db = fakeDb({ main: 0, legacy: 0 })
    await expect(openEncryptedDatabase(io(memoryVault({}, false), db))).rejects.toThrow(/stays closed/)
    await expect(
      openEncryptedDatabase(io(memoryVault({ [DB_KEY_SECRET]: `${KEY_A}'; ATTACH` }), db))
    ).rejects.toThrow(/stays closed/)
    expect(db.statements).toEqual([])
  })

  it('copies an old unencrypted database into the encrypted file once, keeping its schema version, then deletes it', async () => {
    const removed: string[] = []
    const db = fakeDb({ main: 0, legacy: 12, legacyVersion: 3 })
    await openEncryptedDatabase(io(memoryVault({ [DB_KEY_SECRET]: KEY_A }), db, removed))
    const all = db.statements.join('\n')
    expect(all).toContain("ATTACH DATABASE '/data/app/files/SQLite/everybox.sqlite' AS legacy KEY '';")
    expect(all).toContain("BEGIN; SELECT sqlcipher_export('main', 'legacy'); PRAGMA main.user_version = 3; COMMIT;")
    expect(all.indexOf('DETACH')).toBeGreaterThan(all.indexOf('sqlcipher_export'))
    expect(removed).toEqual(['legacy'])
  })

  it('does not export again into an encrypted file that already has data, but still removes the old copy', async () => {
    const removed: string[] = []
    const db = fakeDb({ main: 9, legacy: 12 })
    await openEncryptedDatabase(io(memoryVault({ [DB_KEY_SECRET]: KEY_A }), db, removed))
    expect(db.statements.join('\n')).not.toContain('sqlcipher_export')
    expect(removed).toEqual(['legacy'])
  })

  it('leaves nothing to delete when there was no old database', async () => {
    const removed: string[] = []
    const db = fakeDb({ main: 0, legacy: 0 })
    await openEncryptedDatabase(io(memoryVault({ [DB_KEY_SECRET]: KEY_A }), db, removed))
    expect(db.statements.join('\n')).not.toContain('sqlcipher_export')
    expect(removed).toEqual([])
  })
})
