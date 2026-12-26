import { appendFileSync, copyFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { performance } from 'perf_hooks'

export const STALL_LOG_FILENAME = 'diagnostics-stalls.log'
export const DEFAULT_STALL_THRESHOLD_MS = 2_000
export const DEFAULT_CHECK_INTERVAL_MS = 500
export const DEFAULT_MAX_LOG_BYTES = 512 * 1024

export interface StallLoggerOptions {
  logDir: string
  fileName?: string
  thresholdMs?: number
  checkIntervalMs?: number
  maxFileBytes?: number
  now?: () => number
  wallNow?: () => number
  memoryUsage?: () => { rss: number; heapUsed: number }
}

export interface UnresponsiveWindowTarget {
  on(event: 'unresponsive', listener: () => void): unknown
  on(event: 'responsive', listener: () => void): unknown
}

function sanitizeField(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim()
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

let running: StallDiagnosticsLogger | null = null

/** Names work for the running stall logger, if there is one. Of an async `fn` only the part before its first wait. */
export function trackOperation<T>(tag: string, fn: () => T): T {
  return running ? running.trackOperation(tag, fn) : fn()
}

/**
 * Lightweight main-thread event-loop stall detector and BrowserWindow unresponsive/responsive
 * logger. Writes compact timestamped lines to a size-capped, single-backup rotated log file under
 * Electron's `userData` directory so brief hangs that recover before a Windows hang dump leave an
 * actionable diagnostic trail without bloating disk.
 */
export class StallDiagnosticsLogger {
  private readonly logPath: string
  private readonly backupPath: string
  private readonly thresholdMs: number
  private readonly checkIntervalMs: number
  private readonly maxFileBytes: number
  private readonly now: () => number
  private readonly wallNow: () => number
  private readonly memoryUsage: () => { rss: number; heapUsed: number }

  private timer: ReturnType<typeof setInterval> | null = null
  private lastTickMs = 0
  private paused = false
  private activeOps: string[] = []
  private lastOp: { tag: string; atMs: number } | null = null

  constructor(options: StallLoggerOptions) {
    const fileName = options.fileName || STALL_LOG_FILENAME
    this.logPath = join(options.logDir, fileName) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own data folder plus a fixed file name
    this.backupPath = `${this.logPath}.1`
    this.thresholdMs = Math.max(100, options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS)
    this.checkIntervalMs = Math.max(50, options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS)
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_LOG_BYTES)
    this.now = options.now ?? (() => performance.now())
    this.wallNow = options.wallNow ?? (() => Date.now())
    this.memoryUsage = options.memoryUsage ?? (() => process.memoryUsage())
  }

  getLogPath(): string {
    return this.logPath
  }

  getBackupPath(): string {
    return this.backupPath
  }

  beginOperation(tag: string): () => void {
    const cleanTag = sanitizeField(tag) || 'unknown'
    this.activeOps.push(cleanTag)
    this.lastOp = { tag: cleanTag, atMs: this.now() }
    let ended = false
    return () => {
      if (ended) return
      ended = true
      const idx = this.activeOps.lastIndexOf(cleanTag)
      if (idx >= 0) {
        this.activeOps.splice(idx, 1)
      }
      this.lastOp = { tag: cleanTag, atMs: this.now() }
    }
  }

  trackOperation<T>(tag: string, fn: () => T): T {
    const end = this.beginOperation(tag)
    try {
      return fn()
    } finally {
      end()
    }
  }

  start(): void {
    if (this.timer) return
    running = this
    this.paused = false
    this.lastTickMs = this.now()
    this.timer = setInterval(() => {
      this.checkTick()
    }, this.checkIntervalMs)
    this.timer.unref?.()
  }

  pause(): void {
    this.paused = true
  }

  resume(): void {
    this.paused = false
    this.lastTickMs = this.now()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (running === this) running = null
    this.paused = false
  }

  /**
   * Checks event-loop drift since the last tick and logs a `main-stall` entry when drift exceeds
   * `thresholdMs`. Returns the measured drift in milliseconds.
   */
  checkTick(): number {
    const current = this.now()
    const elapsed = current - this.lastTickMs
    this.lastTickMs = current
    if (this.paused) return 0
    const driftMs = Math.max(0, Math.round(elapsed - this.checkIntervalMs))
    if (driftMs >= this.thresholdMs) {
      this.recordEvent('main-stall', { driftMs })
    }
    return driftMs
  }

  attachWindow(win: UnresponsiveWindowTarget, label = 'main'): void {
    const cleanLabel = sanitizeField(label) || 'window'
    let unresponsiveAtMs: number | null = null

    win.on('unresponsive', () => {
      unresponsiveAtMs = this.now()
      this.recordEvent('window-unresponsive', { window: cleanLabel })
    })

    win.on('responsive', () => {
      const durationMs =
        unresponsiveAtMs !== null ? Math.max(0, Math.round(this.now() - unresponsiveAtMs)) : undefined
      unresponsiveAtMs = null
      this.recordEvent('window-responsive', { window: cleanLabel, durationMs })
    })
  }

  recordEvent(
    kind: 'main-stall' | 'window-unresponsive' | 'window-responsive',
    fields: Record<string, string | number | undefined> = {}
  ): void {
    try {
      const ts = new Date(this.wallNow()).toISOString()
      const mem = this.memoryUsage()
      const activeOp = this.activeOps.length > 0 ? this.activeOps[this.activeOps.length - 1] : 'none'
      const lastOpTag = this.lastOp ? this.lastOp.tag : 'none'
      const lastOpAgeMs = this.lastOp ? Math.max(0, Math.round(this.now() - this.lastOp.atMs)) : undefined

      const parts: string[] = [`${ts} [${kind}]`]
      for (const [key, val] of Object.entries(fields)) {
        if (val === undefined) continue
        parts.push(`${key}=${typeof val === 'string' ? sanitizeField(val) : val}`)
      }
      parts.push(`activeOp=${activeOp}`)
      parts.push(`lastOp=${lastOpTag}`)
      if (lastOpAgeMs !== undefined) parts.push(`lastOpAgeMs=${lastOpAgeMs}`)
      parts.push(`rssMB=${bytesToMb(mem.rss)}`)
      parts.push(`heapUsedMB=${bytesToMb(mem.heapUsed)}`)

      this.appendCapped(parts.join(' '))
    } catch {
      // Diagnostic logging must never throw into app code
    }
  }

  private appendCapped(line: string): void {
    const payload = `${line}\n`
    const payloadBytes = Buffer.byteLength(payload, 'utf8')
    mkdirSync(dirname(this.logPath), { recursive: true })

    let currentBytes = 0
    try {
      currentBytes = statSync(this.logPath).size
    } catch {
      currentBytes = 0
    }

    if (currentBytes > 0 && currentBytes + payloadBytes > this.maxFileBytes) {
      this.rotateLog()
    }

    appendFileSync(this.logPath, payload, 'utf8')
  }

  private rotateLog(): void {
    try {
      try {
        unlinkSync(this.backupPath)
      } catch {
        // Backup file may not exist yet
      }
      try {
        renameSync(this.logPath, this.backupPath)
      } catch {
        // Fallback if rename is momentarily blocked on Windows
        copyFileSync(this.logPath, this.backupPath)
        unlinkSync(this.logPath)
      }
    } catch {
      // Ignore rotation error; append will still proceed
    }
  }
}
