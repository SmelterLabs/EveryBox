import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { WalCheckpointResult } from './wal-checkpoint-worker'

/** Default WAL size threshold (4 MB) that triggers an off-main-thread PASSIVE checkpoint. */
export const DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024

// Used only in non-bundled dev/test environments (e.g. Vitest running TypeScript directly) where
// the compiled `wal-checkpoint-worker.js` does not sit next to `__dirname`.
const INLINE_WAL_CHECKPOINT_WORKER_JS = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const initialPath = workerData && workerData.dbPath;
let sharedDb = null;
let sharedPath = '';
function openFor(dbPath) {
  if (sharedDb && sharedPath === dbPath) return sharedDb;
  if (sharedDb) { try { sharedDb.close(); } catch {} sharedDb = null; }
  const next = new DatabaseSync(dbPath);
  next.exec('PRAGMA busy_timeout = 5000;');
  next.exec('PRAGMA synchronous = NORMAL;');
  next.exec('PRAGMA secure_delete = ON;');
  sharedDb = next;
  sharedPath = dbPath;
  return next;
}
parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'close') {
    if (sharedDb) { try { sharedDb.close(); } catch {} sharedDb = null; }
    parentPort.postMessage({ id: msg.id, ok: true, closed: true });
    process.exit(0);
  }
  const targetPath = msg.dbPath || initialPath;
  if (!targetPath) {
    parentPort.postMessage({ id: msg.id, ok: false, busy: 0, log: 0, checkpointed: 0, error: 'Missing dbPath' });
    return;
  }
  try {
    const db = openFor(targetPath);
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    parentPort.postMessage({
      id: msg.id,
      ok: true,
      busy: Number((row && row.busy) || 0),
      log: Number((row && row.log) || 0),
      checkpointed: Number((row && row.checkpointed) || 0)
    });
  } catch (err) {
    if (sharedDb) { try { sharedDb.close(); } catch {} sharedDb = null; }
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      busy: 0,
      log: 0,
      checkpointed: 0,
      error: err instanceof Error ? err.message : String(err)
    });
  }
});
`

/** Returns the current size in bytes of `<dbPath>-wal`, or 0 if it does not exist. */
export function getWalFileSizeBytes(dbPath: string): number {
  if (!dbPath || dbPath === ':memory:') return 0
  try {
    return statSync(`${dbPath}-wal`).size
  } catch {
    return 0
  }
}

function resolveCompiledWorkerPath(): string | null {
  const candidates = [
    join(__dirname, 'wal-checkpoint-worker.js'),
    join(__dirname, '..', 'wal-checkpoint-worker.js')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Reusable off-main-thread WAL `PASSIVE` checkpoint worker session.
 * Lazily spawns a single `worker_threads.Worker` the first time WAL size crosses `thresholdBytes`
 * (default 4 MB), pauses asynchronously until each checkpoint finishes so the main thread never
 * stalls on a synchronous `fsync`, and disposes cleanly when the bulk operation finishes.
 */
export class WalCheckpointSession {
  private worker: Worker | null = null
  private nextId = 1
  private pending = new Map<number, (res: WalCheckpointResult) => void>()
  private disposed = false
  public checkpointCount = 0

  constructor(
    private readonly dbPath: string,
    private readonly thresholdBytes: number = DEFAULT_WAL_CHECKPOINT_THRESHOLD_BYTES
  ) {}

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const compiledPath = resolveCompiledWorkerPath()
    const worker = compiledPath
      ? new Worker(compiledPath, { workerData: { dbPath: this.dbPath } })
      : new Worker(INLINE_WAL_CHECKPOINT_WORKER_JS, { eval: true, workerData: { dbPath: this.dbPath } })

    worker.on('message', (msg: WalCheckpointResult & { id?: number }) => {
      if (typeof msg?.id === 'number') {
        const resolve = this.pending.get(msg.id)
        if (resolve) {
          this.pending.delete(msg.id)
          resolve({
            ok: Boolean(msg.ok),
            busy: Number(msg.busy ?? 0),
            log: Number(msg.log ?? 0),
            checkpointed: Number(msg.checkpointed ?? 0),
            error: msg.error
          })
        }
      }
    })

    const failPending = (reason: string): void => {
      if (this.worker === worker) this.worker = null
      for (const [, resolve] of this.pending) {
        resolve({ ok: false, busy: 0, log: 0, checkpointed: 0, error: reason })
      }
      this.pending.clear()
    }

    worker.on('error', (err) => failPending(err.message))
    worker.on('exit', (code) => failPending(code === 0 ? 'worker exited' : `worker exited with code ${code}`))

    this.worker = worker
    return worker
  }

  /** Runs an off-main-thread `PRAGMA wal_checkpoint(PASSIVE)` unconditionally. */
  async checkpointNow(): Promise<WalCheckpointResult> {
    if (this.disposed || !this.dbPath || this.dbPath === ':memory:') {
      return { ok: false, busy: 0, log: 0, checkpointed: 0, error: 'unavailable' }
    }
    const id = this.nextId++
    return new Promise<WalCheckpointResult>((resolve) => {
      try {
        const worker = this.ensureWorker()
        this.pending.set(id, (res) => {
          if (res.ok) this.checkpointCount += 1
          resolve(res)
        })
        worker.postMessage({ id, type: 'checkpoint', dbPath: this.dbPath })
      } catch (err) {
        this.pending.delete(id)
        resolve({
          ok: false,
          busy: 0,
          log: 0,
          checkpointed: 0,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    })
  }

  /** Runs a worker-thread PASSIVE checkpoint only when `<dbPath>-wal` >= `thresholdBytes`. */
  async maybeCheckpoint(): Promise<WalCheckpointResult | null> {
    if (this.disposed || !this.dbPath || this.dbPath === ':memory:') return null
    if (getWalFileSizeBytes(this.dbPath) < this.thresholdBytes) return null
    return this.checkpointNow()
  }

  /** Closes the worker's SQLite connection and terminates the worker thread cleanly. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const worker = this.worker
    this.worker = null
    if (!worker) return
    const id = this.nextId++
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void worker.terminate().finally(resolve)
      }, 2_000)
      timer.unref?.()
      this.pending.set(id, () => {
        clearTimeout(timer)
        void worker.terminate().finally(resolve)
      })
      try {
        worker.postMessage({ id, type: 'close' })
      } catch {
        clearTimeout(timer)
        void worker.terminate().finally(resolve)
      }
    })
  }
}

/** One-shot convenience wrapper for running a single off-main-thread WAL PASSIVE checkpoint. */
export async function runWalCheckpointInWorker(dbPath: string): Promise<WalCheckpointResult> {
  const session = new WalCheckpointSession(dbPath, 0)
  try {
    return await session.checkpointNow()
  } finally {
    await session.dispose()
  }
}
