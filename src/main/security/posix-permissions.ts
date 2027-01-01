import { chmodSync } from 'fs'

/**
 * Best-effort POSIX permission tightening (`0o700` for user-data directories, `0o600` for
 * database and secret files). No-op on Windows. Silently ignores `ENOENT` (such as absent
 * SQLite `-wal`/`-shm` sidecars) and logs any other non-fatal error without throwing.
 */
export function tightenPosixPathMode(targetPath: string, mode: number, logPrefix: string): void {
  if (process.platform === 'win32') return
  try {
    chmodSync(targetPath, mode)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    console.warn('[%s] Could not tighten POSIX permissions on %s:', logPrefix, targetPath, err)
  }
}
