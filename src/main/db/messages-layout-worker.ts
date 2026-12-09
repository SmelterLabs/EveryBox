import { parentPort, workerData } from 'node:worker_threads'
import { relayoutMessagesFile } from './messages-layout'

// Runs the one-time rewrite of the messages table off the main thread, so the window that
// reports its progress keeps answering.
try {
  let lastPercent = -1
  relayoutMessagesFile((workerData as { dbPath: string }).dbPath, (fraction) => {
    const percent = Math.floor(fraction * 100)
    if (percent === lastPercent) return
    lastPercent = percent
    parentPort?.postMessage({ type: 'progress', percent })
  })
  parentPort?.postMessage({ type: 'done' })
} catch (err) {
  parentPort?.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
}
