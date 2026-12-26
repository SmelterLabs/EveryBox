import { Worker } from 'node:worker_threads'

/**
 * Updates the messages table of the database file and its indexes in a worker thread and resolves when
 * it is over, whatever the outcome: a failure leaves the table as it was, and the app still opens.
 */
export function runMessagesUpdateInWorker(
  workerPath: string,
  dbPath: string,
  onPercent: (percent: number) => void
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (problem?: string): void => {
      if (settled) return
      settled = true
      if (problem) console.warn('[EveryBox db] messages table update failed:', problem)
      resolve()
    }
    try {
      const worker = new Worker(workerPath, { workerData: { dbPath } })
      worker.on('message', (msg: { type: string; percent?: number; message?: string }) => {
        if (msg.type === 'progress' && typeof msg.percent === 'number') onPercent(msg.percent)
        else if (msg.type === 'done') finish()
        else if (msg.type === 'error') finish(msg.message || 'unknown error')
      })
      worker.on('error', (err) => finish(err.message))
      worker.on('exit', (code) => finish(code === 0 ? undefined : `worker exited with code ${code}`))
    } catch (err) {
      finish(err instanceof Error ? err.message : String(err))
    }
  })
}
