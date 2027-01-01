import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const REAL_PLATFORM = process.platform

const fsState = vi.hoisted(() => ({
  actualChmodSync: null as null | ((path: string, mode: number) => void),
  mkdirSync: vi.fn(),
  chmodSync: vi.fn(),
  writeFileSync: vi.fn()
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  fsState.actualChmodSync = (p, m) => actual.chmodSync(p, m)
  return {
    ...actual,
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      fsState.mkdirSync(...args)
      return actual.mkdirSync(...args)
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      return fsState.chmodSync(...args)
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      fsState.writeFileSync(...args)
      return actual.writeFileSync(...args)
    }
  }
})

vi.mock('electron', () => ({
  app: { isPackaged: true },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`sealed:${s}`, 'utf8'),
    decryptString: (b: Buffer) => {
      const s = b.toString('utf8')
      if (!s.startsWith('sealed:')) throw new Error('cannot decrypt')
      return s.slice(7)
    }
  }
}))

import { GlassmailDB } from '../src/main/db/database'
import { SecretStore } from '../src/main/security/secrets'

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

describe('POSIX filesystem permission tightening', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'everybox-posix-perms-'))
    fsState.mkdirSync.mockReset()
    fsState.writeFileSync.mockReset()
    fsState.chmodSync.mockReset()
    fsState.chmodSync.mockImplementation((targetPath: string, mode: number) => {
      if (REAL_PLATFORM !== 'win32' && fsState.actualChmodSync) {
        fsState.actualChmodSync(targetPath, mode)
      }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  describe('GlassmailDB', () => {
    it('creates the user-data dir with 0o700 and tightens dir + sqlite + wal + shm on POSIX', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
      const userDataDir = join(tempRoot, 'profile')
      const dbPath = join(userDataDir, 'glassmail.sqlite')

      const db = new GlassmailDB(userDataDir)
      try {
        expect(fsState.mkdirSync).toHaveBeenCalledWith(userDataDir, { recursive: true, mode: 0o700 })
        expect(fsState.chmodSync.mock.calls).toEqual([
          [userDataDir, 0o700],
          [dbPath, 0o600],
          [`${dbPath}-wal`, 0o600],
          [`${dbPath}-shm`, 0o600]
        ])
      } finally {
        db.close()
      }
    })

    it('silently ignores ENOENT for absent SQLite sidecars on POSIX', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const userDataDir = join(tempRoot, 'enoent-sidecars')

      fsState.chmodSync.mockImplementation((targetPath: string) => {
        if (targetPath.endsWith('-wal') || targetPath.endsWith('-shm')) {
          throw errnoError('ENOENT', `ENOENT: no such file or directory, chmod '${targetPath}'`)
        }
      })

      const db = new GlassmailDB(userDataDir)
      try {
        expect(warnSpy).not.toHaveBeenCalled()
        expect(db.getSettings().updateChannel).toBe('stable')
      } finally {
        db.close()
      }
    })

    it('logs and ignores non-fatal chmod errors without failing database startup', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const userDataDir = join(tempRoot, 'eperm-dir')

      fsState.chmodSync.mockImplementation((targetPath: string) => {
        throw errnoError('EPERM', `EPERM: operation not permitted, chmod '${targetPath}'`)
      })

      const db = new GlassmailDB(userDataDir)
      try {
        expect(warnSpy).toHaveBeenCalled()
        expect(db.getSettings().updateChannel).toBe('stable')
      } finally {
        db.close()
      }
    })

    it('skips chmodSync on Windows while still passing mode 0o700 to mkdirSync', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const userDataDir = join(tempRoot, 'win-profile')

      const db = new GlassmailDB(userDataDir)
      try {
        expect(fsState.mkdirSync).toHaveBeenCalledWith(userDataDir, { recursive: true, mode: 0o700 })
        expect(fsState.chmodSync).not.toHaveBeenCalled()
      } finally {
        db.close()
      }
    })

    it('does not call mkdirSync or chmodSync in readOnly mode', () => {
      const userDataDir = join(tempRoot, 'ro-profile')
      const rw = new GlassmailDB(userDataDir)
      rw.close()

      fsState.mkdirSync.mockClear()
      fsState.chmodSync.mockClear()
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')

      const ro = new GlassmailDB(userDataDir, { readOnly: true })
      try {
        expect(fsState.mkdirSync).not.toHaveBeenCalled()
        expect(fsState.chmodSync).not.toHaveBeenCalled()
      } finally {
        ro.close()
      }
    })
  })

  describe('SecretStore', () => {
    it('creates the user-data dir with 0o700 and tightens permissions on POSIX', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
      const userDataDir = join(tempRoot, 'secrets-profile')
      const tmpPath = join(userDataDir, 'secrets.dpapi.json.tmp')

      const store = new SecretStore(userDataDir)
      store.set('token', 'super-secret')

      expect(fsState.mkdirSync).toHaveBeenCalledWith(userDataDir, { recursive: true, mode: 0o700 })
      expect(fsState.writeFileSync).toHaveBeenCalledWith(tmpPath, expect.any(String), {
        encoding: 'utf8',
        mode: 0o600
      })
      expect(fsState.chmodSync.mock.calls).toEqual([
        [userDataDir, 0o700],
        [tmpPath, 0o600]
      ])
      expect(store.get('token')).toBe('super-secret')
    })

    it('logs and ignores non-fatal chmod errors in SecretStore.persist', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const userDataDir = join(tempRoot, 'secrets-eperm')

      fsState.chmodSync.mockImplementation((targetPath: string) => {
        throw errnoError('EPERM', `EPERM: operation not permitted, chmod '${targetPath}'`)
      })

      const store = new SecretStore(userDataDir)
      store.set('token', 'value-1')
      expect(warnSpy).toHaveBeenCalled()
      expect(store.get('token')).toBe('value-1')
    })

    it('skips chmodSync on Windows while still passing mode 0o700 to mkdirSync', () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const userDataDir = join(tempRoot, 'secrets-win')

      const store = new SecretStore(userDataDir)
      store.set('token', 'value-2')

      expect(fsState.mkdirSync).toHaveBeenCalledWith(userDataDir, { recursive: true, mode: 0o700 })
      expect(fsState.chmodSync).not.toHaveBeenCalled()
      expect(store.get('token')).toBe('value-2')
    })
  })

  it.skipIf(REAL_PLATFORM === 'win32')('enforces real 0o700/0o600 filesystem modes on POSIX hosts', () => {
    const userDataDir = join(tempRoot, 'real-posix')
    // Start with a looser pre-existing directory to verify chmodSync actually tightens it
    mkdirSync(userDataDir, { mode: 0o755 })
    fsState.actualChmodSync?.(userDataDir, 0o755)
    expect(statSync(userDataDir).mode & 0o777).toBe(0o755)

    const db = new GlassmailDB(userDataDir)
    const store = new SecretStore(userDataDir)
    try {
      store.set('api_key', 'secret-value')
      // Trigger a write so WAL/SHM sidecars are active
      db.setRawKv('posix_perm_check', '1')

      expect(statSync(userDataDir).mode & 0o777).toBe(0o700)
      expect(statSync(db.dbPath).mode & 0o777).toBe(0o600)
      for (const sidecar of [`${db.dbPath}-wal`, `${db.dbPath}-shm`]) {
        if (existsSync(sidecar)) {
          expect(statSync(sidecar).mode & 0o777).toBe(0o600)
        }
      }
      expect(statSync(join(userDataDir, 'secrets.dpapi.json')).mode & 0o777).toBe(0o600)
    } finally {
      db.close()
    }
  })
})
