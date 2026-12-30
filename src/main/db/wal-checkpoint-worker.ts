import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

export interface WalCheckpointResult {
  ok: boolean
  busy: number
  log: number
  checkpointed: number
  error?: string
}

/**
 * Runs a single `PRAGMA wal_checkpoint(PASSIVE)` on a dedicated SQLite connection so disk writes
 * and `fsync` happen off the main thread while keeping `PRAGMA synchronous = NORMAL` and
 * `PRAGMA secure_delete = ON` intact.
 */
export function runWalPassiveCheckpoint(dbPath: string): WalCheckpointResult {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA secure_delete = ON;')
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined
    return {
      ok: true,
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0)
    }
  } catch (err) {
    return {
      ok: false,
      busy: 0,
      log: 0,
      checkpointed: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    try {
      db.close()
    } catch {
      // ignore close errors
    }
  }
}

// Persistent worker loop: keeps one connection open per worker lifetime for the target dbPath so
// multi-chunk bulk deletes avoid spawning a new worker thread for every 4 MB WAL checkpoint.
if (parentPort) {
  const initialPath = (workerData as { dbPath?: string } | undefined)?.dbPath
  let sharedDb: DatabaseSync | null = null
  let sharedPath = ''

  const openFor = (dbPath: string): DatabaseSync => {
    if (sharedDb && sharedPath === dbPath) return sharedDb
    if (sharedDb) {
      try {
        sharedDb.close()
      } catch {
        // ignore
      }
      sharedDb = null
    }
    const next = new DatabaseSync(dbPath)
    next.exec('PRAGMA busy_timeout = 5000;')
    next.exec('PRAGMA synchronous = NORMAL;')
    next.exec('PRAGMA secure_delete = ON;')
    sharedDb = next
    sharedPath = dbPath
    return next
  }

  parentPort.on('message', (msg: { id?: number; type?: string; dbPath?: string }) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'close') {
      if (sharedDb) {
        try {
          sharedDb.close()
        } catch {
          // ignore
        }
        sharedDb = null
      }
      parentPort?.postMessage({ id: msg.id, ok: true, closed: true })
      process.exit(0)
    }
    const targetPath = msg.dbPath || initialPath
    if (!targetPath) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        busy: 0,
        log: 0,
        checkpointed: 0,
        error: 'Missing dbPath'
      })
      return
    }
    try {
      const db = openFor(targetPath)
      const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as
        | { busy?: number; log?: number; checkpointed?: number }
        | undefined
      parentPort?.postMessage({
        id: msg.id,
        ok: true,
        busy: Number(row?.busy ?? 0),
        log: Number(row?.log ?? 0),
        checkpointed: Number(row?.checkpointed ?? 0)
      })
    } catch (err) {
      // Drop cached handle on error so the next checkpoint opens cleanly
      if (sharedDb) {
        try {
          sharedDb.close()
        } catch {
          // ignore
        }
        sharedDb = null
      }
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        busy: 0,
        log: 0,
        checkpointed: 0,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })
}
