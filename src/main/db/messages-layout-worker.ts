import { parentPort, workerData } from 'node:worker_threads'
import { updateMessagesFile } from './messages-layout'

// Runs the one-time split/relayout of `messages` -> `message_bodies` and sync index builds
// off the main thread so the startup progress window keeps answering.
try {
  let lastPercent = -1
  updateMessagesFile((workerData as { dbPath: string }).dbPath, (fraction) => {
    const percent = Math.floor(fraction * 100)
    if (percent === lastPercent) return
    lastPercent = percent
    parentPort?.postMessage({ type: 'progress', percent })
  })
  parentPort?.postMessage({ type: 'done' })
} catch (err) {
  parentPort?.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
}
