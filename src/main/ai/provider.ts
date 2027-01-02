import { execFile, spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { constants as fsConstants, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { access, readdir, readFile } from 'fs/promises'
import { homedir, tmpdir } from 'os'
import { dirname, isAbsolute, join, win32 } from 'path'
import { promisify } from 'util'
import type { AISettings, DiscoveredModel, LocalAIStatus } from '../../shared/types'
import { isAIUnconfigured } from '../../shared/ai-config'
import {
  ANTHROPIC_DEFAULT_MODEL,
  ANTHROPIC_FAST_MODEL,
  ANTHROPIC_MESSAGES_URL,
  anthropicFailure,
  anthropicText,
  buildAnthropicRequest,
  currentAnthropicModel
} from '../../../packages/shared/src/anthropic'
import type { SecretStore } from '../security/secrets'
import type { AIImageInput } from './images'
import { REG_EXE, TASKKILL_EXE, pickCliCandidate } from '../security/guards'

const execFileAsync = promisify(execFile)
const SAFE_CLI_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,100}$/
// Characters allowed in an argument handed to a .cmd launcher. Every argument is passed
// inside double quotes, where cmd.exe treats everything literally except the quote itself,
// percent signs and (with delayed expansion) exclamation marks, so those are not allowed.
const CMD_SAFE_ARG_RE = /^[\p{L}\p{N} _.,:=@+\\/~()'[\]{}-]*$/u

// One argument, quoted for a cmd.exe command line. Only fixed flags, checked model names
// and the app's own temp paths are ever passed; email text goes over stdin, never here.
export function quoteCmdArg(arg: string): string {
  if (!CMD_SAFE_ARG_RE.test(arg) || arg.endsWith('\\')) {
    throw new Error('Blocked unsafe character in a CLI argument.')
  }
  return `"${arg}"`
}

function validateCliModel(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed || trimmed === 'default') return fallback
  if (trimmed.startsWith('-') || !SAFE_CLI_MODEL_RE.test(trimmed)) {
    throw new Error(`Invalid CLI model identifier: ${trimmed.slice(0, 40)}`)
  }
  return trimmed
}

function createIsolatedCliWorkdir(): { dir: string; emptyMcpConfig: string; cleanup: () => void } {
  const dir = join(tmpdir(), `everybox-ai-cli-${randomUUID().slice(0, 8)}`)
  mkdirSync(dir, { recursive: true })
  const emptyMcpConfig = join(dir, 'empty-mcp.json')
  writeFileSync(emptyMcpConfig, JSON.stringify({ mcpServers: {} }), 'utf8')
  return {
    dir,
    emptyMcpConfig,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

// Reused isolated workdir for Claude CLI so each invocation does not create a new
// ~/.claude/projects/<random-temp-dir> entry that leaks as an empty directory.
export function getSharedClaudeCliWorkdir(): { dir: string; emptyMcpConfig: string } {
  const dir = join(tmpdir(), 'everybox-claude-cli-workdir')
  mkdirSync(dir, { recursive: true })
  const emptyMcpConfig = join(dir, 'empty-mcp.json')
  if (!existsSync(emptyMcpConfig)) {
    writeFileSync(emptyMcpConfig, JSON.stringify({ mcpServers: {} }), 'utf8')
  }
  return { dir, emptyMcpConfig }
}

// Folders a command-line tool is never started from: the working folder (where.exe and a bare
// name both look there first) and the app's own folder.
const untrustedCliDirs = (): string[] => [process.cwd(), dirname(process.execPath)]

const CLI_PATH_SCAN_TTL_MS = 60_000

interface ScannedPathDir {
  dir: string
  files: Map<string, string>
}

interface CliPathScanCacheEntry {
  cacheKey: string
  dirs: ScannedPathDir[]
  expiresAt: number
}

let cliPathScanCache: CliPathScanCacheEntry | null = null
let cliPathScanInFlight: { cacheKey: string; promise: Promise<ScannedPathDir[]> } | null = null

export function resetCliPathScanCache(): void {
  cliPathScanCache = null
  cliPathScanInFlight = null
}

function getEnvPath(): string {
  return process.env.PATH || process.env.Path || ''
}

function getEnvPathext(): string {
  return process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
}

function normalizePathDirKey(dir: string, isWin: boolean): string {
  const cleaned = dir.trim().replace(/^"(.*)"$/, '$1').replace(/[\\/]+$/, '')
  return isWin ? cleaned.replace(/\//g, '\\').toLowerCase() : cleaned
}

function getTrustedPathDirs(envPath: string, untrustedDirs: string[], isWin: boolean): string[] {
  const delimiter = isWin ? ';' : ':'
  const untrustedKeys = new Set<string>()
  for (const rawDir of untrustedDirs) {
    if (!rawDir) continue
    untrustedKeys.add(normalizePathDirKey(rawDir, isWin))
  }

  const seen = new Set<string>()
  const trusted: string[] = []
  for (const rawEntry of envPath.split(delimiter)) {
    const unquoted = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim()
    if (!unquoted) continue
    // Only scan absolute PATH directories; relative entries (such as ".") depend on cwd and are never trusted.
    const isAbs = isWin ? /^[a-zA-Z]:[\\/]|^[\\/]/.test(unquoted) : isAbsolute(unquoted)
    if (!isAbs) continue
    const key = normalizePathDirKey(unquoted, isWin)
    if (!key || untrustedKeys.has(key) || seen.has(key)) continue
    seen.add(key)
    trusted.push(unquoted)
  }
  return trusted
}

async function getScannedPathDirs(
  envPath = getEnvPath(),
  untrustedDirs = untrustedCliDirs(),
  isWin = process.platform === 'win32'
): Promise<ScannedPathDir[]> {
  const trustedDirs = getTrustedPathDirs(envPath, untrustedDirs, isWin)
  const cacheKey = `${isWin ? 'win32' : 'posix'}\0${trustedDirs.join('\0')}`
  const now = Date.now()
  if (cliPathScanCache && cliPathScanCache.cacheKey === cacheKey && now < cliPathScanCache.expiresAt) {
    return cliPathScanCache.dirs
  }
  if (cliPathScanInFlight && cliPathScanInFlight.cacheKey === cacheKey) {
    return cliPathScanInFlight.promise
  }

  const scanPromise = Promise.all(
    trustedDirs.map(async (dir): Promise<ScannedPathDir> => {
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        const files = new Map<string, string>()
        for (const entry of entries) {
          if (entry.isDirectory()) continue
          const name = entry.name
          if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) continue
          const key = isWin ? name.toLowerCase() : name
          if (!files.has(key)) files.set(key, name)
        }
        return { dir, files }
      } catch {
        return { dir, files: new Map<string, string>() }
      }
    })
  ).then((dirs) => {
    cliPathScanCache = {
      cacheKey,
      dirs,
      expiresAt: Date.now() + CLI_PATH_SCAN_TTL_MS
    }
    return dirs
  })

  cliPathScanInFlight = { cacheKey, promise: scanPromise }
  try {
    return await scanPromise
  } finally {
    if (cliPathScanInFlight?.promise === scanPromise) {
      cliPathScanInFlight = null
    }
  }
}

export async function lookupCliOnPath(
  cmd: string,
  opts?: { envPath?: string; envPathext?: string; untrustedDirs?: string[]; platform?: NodeJS.Platform }
): Promise<{ executable: string; isCmdShim: boolean } | undefined> {
  const trimmed = cmd.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/]/.test(trimmed)) return undefined
  const isWin = (opts?.platform ?? process.platform) === 'win32'
  const untrustedDirs = opts?.untrustedDirs ?? untrustedCliDirs()
  const scannedDirs = await getScannedPathDirs(opts?.envPath ?? getEnvPath(), untrustedDirs, isWin)

  if (isWin) {
    const rawExts = (opts?.envPathext ?? getEnvPathext())
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.startsWith('.'))
    const exts = Array.from(new Set(rawExts.length > 0 ? rawExts : ['.com', '.exe', '.bat', '.cmd']))
    const lowerCmd = trimmed.toLowerCase()
    const hasExt = exts.some((ext) => lowerCmd.endsWith(ext))
    const matches: string[] = []
    for (const { dir, files } of scannedDirs) {
      if (hasExt) {
        const actual = files.get(lowerCmd)
        if (actual) matches.push(win32.join(dir, actual))
      } else {
        for (const ext of exts) {
          const actual = files.get(`${lowerCmd}${ext}`)
          if (actual) matches.push(win32.join(dir, actual))
        }
      }
    }
    return pickCliCandidate(matches.join('\n'), untrustedDirs)
  }

  for (const { dir, files } of scannedDirs) {
    const actual = files.get(trimmed)
    if (!actual || actual === '.' || actual === '..' || /[\\/]/.test(actual)) continue
    const cleanDir = dir.replace(/\/+$/, '')
    const fullPath = cleanDir ? `${cleanDir}/${actual}` : `/${actual}`
    try {
      await access(fullPath, fsConstants.X_OK)
      return { executable: fullPath, isCmdShim: false }
    } catch {
      // not executable
    }
  }
  return undefined
}

async function resolveCliBinary(cmd: string): Promise<{ executable: string; isCmdShim: boolean }> {
  if (process.platform !== 'win32') {
    return { executable: cmd, isCmdShim: false }
  }
  const found = await lookupCliOnPath(cmd)
  if (!found) throw new Error(`${cmd} was not found on PATH.`)
  return found
}

// `watch` sees each complete line of output as it arrives; a reason it returns stops the
// process at once and fails the call, so nothing the process printed is used.
async function spawnWithStdin(
  cmd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 90_000,
  cwd?: string,
  watch?: (line: string) => string | undefined,
  env?: Record<string, string>
): Promise<string> {
  const { executable, isCmdShim } = await resolveCliBinary(cmd)
  return new Promise((resolve, reject) => {
    // npm installs these CLIs as .cmd launchers, which Windows can only start through
    // cmd.exe. Node joins the pieces with spaces and does no quoting of its own, so the
    // launcher path and every argument are quoted here (which also keeps an empty
    // argument such as the value of `--tools ''` from being dropped).
    const command = isCmdShim ? quoteCmdArg(executable) : executable
    const spawnArgs = isCmdShim ? args.map(quoteCmdArg) : args
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true, javascript.lang.security.detect-child-process.detect-child-process
    const child = spawn(command, spawnArgs, {
      shell: isCmdShim,
      cwd: cwd || tmpdir(),
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    // Through a .cmd launcher the CLI is a child of cmd.exe, so on Windows the whole process
    // tree is ended; ending only `child` would leave the CLI running.
    const stop = (reason: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (process.platform === 'win32' && child.pid) {
        // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to taskkill.exe, not user input
        execFile(TASKKILL_EXE, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => undefined)
      } else {
        child.kill()
      }
      reject(new Error(`${cmd} ${reason}`))
    }
    const timer = setTimeout(() => stop(`timed out after ${Math.round(timeoutMs / 1000)}s`), timeoutMs)

    let unread = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 10 * 1024 * 1024) stop('returned more than 10 MB of output')
      if (!watch) return
      const lines = (unread + String(chunk)).split('\n')
      unread = lines.pop() || ''
      for (const line of lines) {
        const reason = watch(line)
        if (reason) return stop(reason)
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      const reason = watch && unread ? watch(unread) : undefined
      if (reason) return stop(reason)
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve(stdout.trim())
      } else {
        const detail = (stdout.trim() || stderr.trim()).replace(/\s+/g, ' ').slice(0, 300)
        reject(new Error(`${cmd} exited with code ${code}: ${detail}`))
      }
    })
    child.stdin.write(stdinText)
    child.stdin.end()
  })
}

// Final answer from `claude --output-format stream-json`: the last "result" event.
function readClaudeStreamResult(stdout: string): string {
  const line = stdout
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.includes('"type":"result"'))
  if (!line) throw new Error('Claude CLI returned no result.')
  const event = JSON.parse(line) as { is_error?: boolean; result?: unknown }
  if (event.is_error || typeof event.result !== 'string') {
    throw new Error(`Claude CLI error: ${String(event.result).slice(0, 300)}`)
  }
  return event.result
}

// One forward pass: an answer comes from whatever server is configured, so its text must not be
// able to make this slow.
export function stripThinkingTags(raw: string): string {
  const open = /<think>/gi
  const close = /<\/think>/gi
  let out = ''
  let at = 0
  for (;;) {
    open.lastIndex = at
    const start = open.exec(raw)
    if (!start) break
    close.lastIndex = open.lastIndex
    if (!close.exec(raw)) break
    out += raw.slice(at, start.index)
    at = close.lastIndex
  }
  return (out + raw.slice(at)).trim()
}

// An answer without the Markdown fence some models put around it
export function stripCodeFence(raw: string): string {
  const text = raw.trim().replace(/^```(?:json|text|markdown)?/i, '').trim()
  return text.endsWith('```') ? text.slice(0, -3).trim() : text
}

export type AIPriority = 'interactive' | 'background'

export type AIStreamCallback = (delta: string, accumulated: string) => void

export type SecretReader = Pick<SecretStore, 'get'>

export interface AICompletionRequest {
  system: string
  prompt: string
  images?: AIImageInput[]
  jsonMode?: boolean
  maxTokens?: number
  priority?: AIPriority
  onToken?: AIStreamCallback
  signal?: AbortSignal
}

// The one way mail-derived text enters a prompt. Angle brackets in the text become look-alike
// characters, so nothing inside can open or close a tag however it is nested or cased, and the
// block's markers carry a random boundary the sender cannot predict.
export function fenceUntrusted(text: string): string {
  const boundary = randomUUID().replace(/-/g, '')
  const body = text.replace(/</g, '\u2039').replace(/>/g, '\u203a')
  return `<untrusted_email_data boundary="${boundary}">\n${body}\n</untrusted_email_data boundary="${boundary}">`
}

interface ActiveBackgroundTask {
  controller: AbortController
  preempted: boolean
}

class AIPriorityQueue {
  private active = 0
  private readonly interactive: (() => void)[] = []
  private readonly background: (() => void)[] = []
  private readonly activeBackground = new Set<ActiveBackgroundTask>()

  constructor(
    private readonly maxConcurrent: number,
    private readonly opts?: { preemptBackground?: boolean }
  ) {}

  enqueue<T>(priority: AIPriority, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.active++
        const controller = new AbortController()
        const bgEntry: ActiveBackgroundTask | null =
          priority === 'background' ? { controller, preempted: false } : null
        if (bgEntry) this.activeBackground.add(bgEntry)

        task(controller.signal)
          .then(
            (result) => resolve(result),
            (err) => {
              if (bgEntry?.preempted) {
                reject(err instanceof AIPreemptedError ? err : new AIPreemptedError())
              } else {
                reject(err)
              }
            }
          )
          .finally(() => {
            if (bgEntry) this.activeBackground.delete(bgEntry)
            this.active--
            this.drain()
          })
      }
      if (this.active < this.maxConcurrent) {
        run()
      } else if (priority === 'interactive') {
        this.interactive.push(run)
        if (this.opts?.preemptBackground) {
          for (const bg of this.activeBackground) {
            if (!bg.preempted) {
              bg.preempted = true
              bg.controller.abort(new AIPreemptedError())
              break
            }
          }
        }
      } else {
        this.background.push(run)
      }
    })
  }

  private drain(): void {
    while (this.active < this.maxConcurrent) {
      const next = this.interactive.shift() ?? this.background.shift()
      if (!next) break
      next()
    }
  }
}

const localAIQueue = new AIPriorityQueue(1, { preemptBackground: true })
const remoteAIQueue = new AIPriorityQueue(3)

function combineAbortSignals(timeoutMs: number, ...signals: (AbortSignal | undefined)[]): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => Boolean(s))
  const timeout = AbortSignal.timeout(timeoutMs)
  if (active.length === 0) return timeout
  return AbortSignal.any([timeout, ...active])
}

function createThinkingTagStreamFilter(onToken: AIStreamCallback): {
  push: (chunk: string) => void
  flush: () => void
  getAccumulated: () => string
} {
  let inThink = false
  let pending = ''
  let accumulated = ''

  const emit = (text: string) => {
    if (!text) return
    accumulated += text
    onToken(text, accumulated)
  }

  const findPartialTagTail = (text: string, tag: string): number => {
    const lower = text.slice(-tag.length).toLowerCase()
    const maxLen = Math.min(tag.length - 1, lower.length)
    for (let len = maxLen; len > 0; len--) {
      if (lower.endsWith(tag.slice(0, len))) return len
    }
    return 0
  }

  const process = (final: boolean) => {
    let at = 0
    for (;;) {
      const tag = inThink ? /<\/think>/gi : /<think>/gi
      tag.lastIndex = at
      const found = tag.exec(pending)
      if (found) {
        if (!inThink) emit(pending.slice(at, found.index))
        at = tag.lastIndex
        inThink = !inThink
        continue
      }
      // The end of a piece may be the start of a tag: keep it back until the next one
      const rest = pending.slice(at)
      const keep = final ? 0 : findPartialTagTail(rest, inThink ? '</think>' : '<think>')
      if (!inThink) emit(rest.slice(0, rest.length - keep))
      pending = rest.slice(rest.length - keep)
      return
    }
  }

  return {
    push: (chunk: string) => {
      if (!chunk) return
      pending += chunk
      process(false)
    },
    flush: () => {
      process(true)
    },
    getAccumulated: () => accumulated.trim()
  }
}

// Far longer than any real answer event; a server that never ends its line is cut off here
const MAX_STREAM_LINE = 4_000_000
function checkStreamLine(line: string): void {
  if (line.length > MAX_STREAM_LINE) throw new Error('The AI server sent an answer that is too long.')
}

async function readOllamaNdjsonStream(res: Response, onToken: AIStreamCallback): Promise<string> {
  const filter = createThinkingTagStreamFilter(onToken)
  if (!res.body) {
    const data = (await res.json()) as { message?: { content?: string } }
    filter.push(data.message?.content || '')
    filter.flush()
    return filter.getAccumulated()
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      checkStreamLine(buf)
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed) as { message?: { content?: string } }
          if (parsed.message?.content) filter.push(parsed.message.content)
        } catch {
          // ignore partial/non-JSON lines
        }
      }
    }
    buf += decoder.decode()
    if (buf.trim()) {
      try {
        const parsed = JSON.parse(buf.trim()) as { message?: { content?: string } }
        if (parsed.message?.content) filter.push(parsed.message.content)
      } catch {
        // ignore trailing fragment
      }
    }
  } finally {
    reader.releaseLock()
  }
  filter.flush()
  return filter.getAccumulated()
}

async function readSseStream(
  res: Response,
  onToken: AIStreamCallback,
  extractDelta: (parsed: Record<string, unknown>) => string | undefined,
  extractFallbackJson: (parsed: Record<string, unknown>) => string
): Promise<string> {
  const filter = createThinkingTagStreamFilter(onToken)
  const contentType = res.headers?.get?.('content-type') || ''
  if (!res.body || contentType.includes('application/json')) {
    const data = (await res.json()) as Record<string, unknown>
    filter.push(extractFallbackJson(data))
    filter.flush()
    return filter.getAccumulated()
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buf = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() || ''
      checkStreamLine(buf)
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>
          const delta = extractDelta(parsed)
          if (delta) filter.push(delta)
        } catch {
          // ignore malformed SSE event
        }
      }
    }
    buf += decoder.decode()
    const trailing = buf.trim()
    if (trailing.startsWith('data:')) {
      const payload = trailing.slice(5).trim()
      if (payload && payload !== '[DONE]') {
        try {
          const parsed = JSON.parse(payload) as Record<string, unknown>
          const delta = extractDelta(parsed)
          if (delta) filter.push(delta)
        } catch {
          // ignore trailing fragment
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
  filter.flush()
  return filter.getAccumulated()
}

function readOpenAiSseStream(res: Response, onToken: AIStreamCallback): Promise<string> {
  return readSseStream(
    res,
    onToken,
    (parsed) => {
      const choices = parsed.choices as { delta?: { content?: string } }[] | undefined
      return choices?.[0]?.delta?.content
    },
    (parsed) => {
      const choices = parsed.choices as { message?: { content?: string } }[] | undefined
      return choices?.[0]?.message?.content || ''
    }
  )
}

async function readAnthropicSseStream(
  res: Response,
  onToken: AIStreamCallback
): Promise<{ text: string; stopReason?: string }> {
  let stopReason: string | undefined
  const text = await readSseStream(
    res,
    onToken,
    (parsed) => {
      const delta = parsed.delta as { type?: string; text?: string; stop_reason?: string } | undefined
      if (parsed.type === 'message_delta') stopReason = delta?.stop_reason ?? stopReason
      if (parsed.type !== 'content_block_delta') return undefined
      return delta?.type === 'text_delta' ? delta.text : undefined
    },
    (parsed) => {
      stopReason = parsed.stop_reason as string | undefined
      return anthropicText(parsed)
    }
  )
  return { text, stopReason }
}

function readGeminiSseStream(res: Response, onToken: AIStreamCallback): Promise<string> {
  return readSseStream(
    res,
    onToken,
    (parsed) => {
      const candidates = parsed.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined
      return candidates?.[0]?.content?.parts?.[0]?.text
    },
    (parsed) => {
      const candidates = parsed.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined
      return candidates?.[0]?.content?.parts?.[0]?.text || ''
    }
  )
}

function queueForProvider(provider: AISettings['provider']): AIPriorityQueue {
  return provider === 'local-openai' || provider === 'ollama' || provider === 'lmstudio'
    ? localAIQueue
    : remoteAIQueue
}

function writeTempVisionImages(images: AIImageInput[]): { dir: string; paths: string[]; cleanup: () => void } {
  const dir = join(tmpdir(), `everybox-vision-${randomUUID().slice(0, 8)}`)
  mkdirSync(dir, { recursive: true })
  const paths: string[] = []
  images.forEach((img, idx) => {
    const ext = img.mimeType === 'image/jpeg' ? 'jpg' : img.mimeType === 'image/webp' ? 'webp' : img.mimeType === 'image/gif' ? 'gif' : 'png'
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own temp folder plus a fixed name and one of four fixed extensions
    const p = join(dir, `email-image-${idx + 1}.${ext}`)
    writeFileSync(p, Buffer.from(img.base64, 'base64'))
    paths.push(p)
  })
  return {
    dir,
    paths,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}

function buildOpenAiUserContent(prompt: string, images?: AIImageInput[]): string | unknown[] {
  if (!images || images.length === 0) return prompt
  return [
    { type: 'text', text: prompt },
    ...images.map((img) => ({
      type: 'image_url',
      image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
    }))
  ]
}

export interface AICompletionResult {
  text: string
  providerLabel: string
  usedCloudFailover?: boolean
}

const WINDOWS_DISPLAY_CLASS_KEY =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
const GPU_VIRTUAL_ADAPTER_RE = /Microsoft Basic|Virtual|Indirect|Parsec|Remote|Meta|Citrix/i
const GPU_PREFERRED_RE = /NVIDIA|GeForce|RTX|GTX|Radeon RX|Intel\(R\) Arc/i

export function parseWindowsGpuDriverDesc(regOutput: string): string | null {
  if (!regOutput) return null
  const names: string[] = []
  for (const line of regOutput.split(/\r?\n/)) {
    const match = line.match(/^\s*DriverDesc\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i)
    if (!match) continue
    const name = match[1].trim()
    if (!name || GPU_VIRTUAL_ADAPTER_RE.test(name)) continue
    names.push(name)
  }
  const preferred = names.find((n) => GPU_PREFERRED_RE.test(n)) || names[0] || null
  return preferred ? preferred.replace(/^NVIDIA\s+GeForce\s+/i, '').trim() : null
}

let cachedGpuName: string | null | undefined
let pendingGpuNamePromise: Promise<string | null> | null = null

export function resetGpuNameCache(): void {
  cachedGpuName = undefined
  pendingGpuNamePromise = null
}

async function detectGpuName(): Promise<string | null> {
  if (cachedGpuName !== undefined) return cachedGpuName
  if (pendingGpuNamePromise) return pendingGpuNamePromise
  pendingGpuNamePromise = (async () => {
    try {
      if (process.platform === 'win32') {
        const { stdout } = await execFileAsync(
          // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to reg.exe, not user input
          REG_EXE,
          ['query', WINDOWS_DISPLAY_CLASS_KEY, '/s', '/v', 'DriverDesc'],
          { timeout: 2000, windowsHide: true }
        )
        cachedGpuName = parseWindowsGpuDriverDesc(stdout)
        return cachedGpuName
      }
    } catch {
      // ignore
    }
    cachedGpuName = null
    return null
  })().finally(() => {
    pendingGpuNamePromise = null
  })
  return pendingGpuNamePromise
}

async function fileExistsAsync(path: string): Promise<boolean> {
  if (!path) return false
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function hasExecutableOnPath(cmd: string): Promise<boolean> {
  return (await lookupCliOnPath(cmd)) !== undefined
}

async function isOllamaInstalledLocally(): Promise<boolean> {
  if (await hasExecutableOnPath('ollama')) return true
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    const candidates = [
      localAppData ? join(localAppData, 'Programs', 'Ollama', 'ollama.exe') : '',
      'C:\\Program Files\\Ollama\\ollama.exe'
    ].filter(Boolean)
    const checks = await Promise.all(candidates.map(fileExistsAsync))
    if (checks.some(Boolean)) return true
  }
  return false
}

async function isLmStudioInstalledLocally(): Promise<boolean> {
  if (await hasExecutableOnPath('lms')) return true
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    const candidates = [
      localAppData ? join(localAppData, 'Programs', 'LM Studio', 'LM Studio.exe') : '',
      localAppData ? join(localAppData, 'LM-Studio', 'LM Studio.exe') : '',
      'C:\\Program Files\\LM Studio\\LM Studio.exe'
    ].filter(Boolean)
    const checks = await Promise.all(candidates.map(fileExistsAsync))
    if (checks.some(Boolean)) return true
  }
  return false
}

// Prefer IPv4 loopback during local server probes to avoid Windows IPv6 ::1 connection refusal jitter.
function toIpv4LoopbackProbeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.hostname.toLowerCase() === 'localhost') {
      parsed.hostname = '127.0.0.1'
      return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '')
    }
  } catch {
    // keep original
  }
  return url
}

// A server address read the way the settings check reads it (newRemoteAiHosts), so mail goes to the
// host that was checked. A blank or unreadable address gives `fallback`, never a host made up from
// the request path.
function normalizeServerUrl(url: string | undefined, fallback: string): string {
  const raw = (url || '').trim()
  const withScheme = /^https?:/i.test(raw) ? raw : `http://${raw}`
  if (!raw || !URL.canParse(withScheme)) return fallback
  const parsed = new URL(withScheme)
  return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '')
}

// With no address saved, OLLAMA_HOST may name another port on this computer but not another computer:
// nobody confirmed that one for mail.
function normalizeOllamaUrl(url?: string): string {
  const fromEnv = normalizeServerUrl(process.env.OLLAMA_HOST, '')
  const onThisComputer = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(fromEnv)
  return normalizeServerUrl(url, onThisComputer ? fromEnv : 'http://localhost:11434')
}

const normalizeLmStudioUrl = (url?: string): string => normalizeServerUrl(url, 'http://localhost:1234')

// Ollama also lists models that run on its own cloud service, and passes their prompts on to it.
// They are known by name (`:cloud`, `-cloud`) or, under a name of the person's own, by the remote
// host Ollama reports; those names are remembered here from its listings and answers.
const remoteOllamaModels = new Set<string>()

export function isOllamaCloudModel(model: string | undefined): boolean {
  const name = (model || '').trim()
  return /[:-]cloud$/i.test(name) || remoteOllamaModels.has(name)
}

function readOllamaModels(tags: { models?: OllamaTag[] }): DiscoveredModel[] {
  const models = (tags.models || []).map((m): DiscoveredModel => {
    if (m.remote_host || m.remote_model) remoteOllamaModels.add(m.name)
    return {
      id: m.name,
      sizeBytes: m.size,
      parameterSize: m.details?.parameter_size,
      ...(isOllamaCloudModel(m.name) ? { isCloud: true } : {})
    }
  })
  // Local ones first: the first model in the list is what gets picked when none is chosen
  return [...models.filter((m) => !m.isCloud), ...models.filter((m) => m.isCloud)]
}

interface OllamaTag {
  name: string
  size?: number
  details?: { parameter_size?: string }
  remote_host?: string
  remote_model?: string
}

let onOllamaCloudRefused: (() => void) | null = null
/** Called whenever a request is refused because nobody agreed to the Ollama cloud model it would go to. */
export function setOllamaCloudRefusedHandler(handler: (() => void) | null): void {
  onOllamaCloudRefused = handler
}

// The Ollama cloud model these settings would send mail to, if any
export function ollamaCloudModelInUse(ai: AISettings): string | undefined {
  const usesOllama = ai.provider === 'ollama' || ai.backgroundProvider === 'ollama'
  return usesOllama && isOllamaCloudModel(ai.ollamaModel) ? ai.ollamaModel.trim() : undefined
}

function formatParamCount(n?: number): string | undefined {
  if (!n || !Number.isFinite(n) || n <= 0) return undefined
  if (n >= 1e9) return `${Math.round(n / 1e9)}B`
  if (n >= 1e6) return `${Math.round(n / 1e6)}M`
  return undefined
}

interface LocalOpenAiProbeResult {
  running: boolean
  urlUsed: string
  serverName: string | null
  models: DiscoveredModel[]
}

const LOCAL_PROBE_TTL_MS = 60_000
let localOpenAiProbeCache: {
  configuredKey: string
  result: LocalOpenAiProbeResult
  expiresAt: number
} | null = null

const DETECT_LOCAL_AI_TTL_MS = 5 * 60_000
const DETECT_LOCAL_AI_FAILURE_TTL_MS = 60_000
const detectLocalAICache = new Map<string, { status: LocalAIStatus; expiresAt: number }>()
const detectLocalAIInFlight = new Map<string, Promise<LocalAIStatus>>()

export function invalidateLocalAIDetectionCache(): void {
  detectLocalAICache.clear()
  detectLocalAIInFlight.clear()
}

export function invalidateLocalOpenAiProbeCache(): void {
  localOpenAiProbeCache = null
  detectLocalAICache.clear()
}

// Mail only ever goes to the saved address. The well-known ports are scanned only by the explicit
// Detect action in Settings (`detect`), which offers what it finds for the person to save.
async function probeOpenAiCompatibleServer(
  configuredUrl?: string,
  detect = false,
  onTimeoutOrFailure?: () => void
): Promise<LocalOpenAiProbeResult> {
  const configuredKey = normalizeServerUrl(configuredUrl, '')
  if (
    !detect &&
    localOpenAiProbeCache &&
    localOpenAiProbeCache.configuredKey === configuredKey &&
    Date.now() < localOpenAiProbeCache.expiresAt
  ) {
    return localOpenAiProbeCache.result
  }

  const defaults = [
    'http://127.0.0.1:8080',
    'http://127.0.0.1:8000',
    'http://127.0.0.1:8001',
    'http://127.0.0.1:8002',
    'http://127.0.0.1:8003',
    'http://127.0.0.1:8004',
    'http://127.0.0.1:8005',
    'http://127.0.0.1:8081'
  ]
  const candidates: string[] = configuredKey ? [configuredKey] : []
  const seenProbeUrls = new Set(candidates.map(toIpv4LoopbackProbeUrl))
  for (const d of detect ? defaults : []) {
    const probeUrl = toIpv4LoopbackProbeUrl(d)
    if (!seenProbeUrls.has(probeUrl)) {
      seenProbeUrls.add(probeUrl)
      candidates.push(d)
    }
  }

  const probeOne = async (base: string): Promise<LocalOpenAiProbeResult | null> => {
    const probeBase = toIpv4LoopbackProbeUrl(base)
    try {
      const res = await fetch(`${probeBase}/v1/models`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1200)
      })
      if (!res.ok) return null
      const data = (await res.json()) as {
        data?: {
          id: string
          owned_by?: string
          meta?: { size?: number; n_params?: number }
        }[]
      }
      if (!Array.isArray(data.data)) return null
      const models: DiscoveredModel[] = data.data.map((m) => ({
        id: m.id,
        sizeBytes: m.meta?.size,
        parameterSize: formatParamCount(m.meta?.n_params)
      }))
      const ownedBy = data.data[0]?.owned_by?.toLowerCase() || ''
      const serverName = ownedBy.includes('llama')
        ? 'llama.cpp'
        : ownedBy.includes('vllm')
          ? 'vLLM'
          : 'Local OpenAI Server'
      return { running: true, urlUsed: base, serverName, models }
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        onTimeoutOrFailure?.()
      }
      return null
    }
  }

  const results = await Promise.all(candidates.map(probeOne))
  const winner = results.find((r): r is LocalOpenAiProbeResult => r !== null)
  if (winner) {
    if (winner.urlUsed === configuredKey) {
      localOpenAiProbeCache = {
        configuredKey,
        result: winner,
        expiresAt: Date.now() + LOCAL_PROBE_TTL_MS
      }
    }
    return winner
  }

  const fallback: LocalOpenAiProbeResult = {
    running: false,
    urlUsed: configuredKey || 'http://127.0.0.1:8080',
    serverName: null,
    models: []
  }
  localOpenAiProbeCache = {
    configuredKey,
    result: fallback,
    expiresAt: Date.now() + 15_000
  }
  return fallback
}

async function readClaudeCliTierVersions(): Promise<{
  sonnet: string | null
  haiku: string | null
  opus: string | null
}> {
  const result: { sonnet: string | null; haiku: string | null; opus: string | null } = {
    sonnet: null,
    haiku: null,
    opus: null
  }
  try {
    const claudeJsonPath = join(homedir(), '.claude.json')
    const raw = await readFile(claudeJsonPath, 'utf8')
    const best: Record<'sonnet' | 'haiku' | 'opus', [number, number] | null> = {
      sonnet: null,
      haiku: null,
      opus: null
    }
    const regex = /claude-(sonnet|haiku|opus)-(\d+)-(\d+)/gi
    let m: RegExpExecArray | null
    while ((m = regex.exec(raw)) !== null) {
      const tier = m[1].toLowerCase() as 'sonnet' | 'haiku' | 'opus'
      const maj = Number(m[2])
      const min = Number(m[3])
      const prev = best[tier]
      if (!prev || maj > prev[0] || (maj === prev[0] && min > prev[1])) {
        best[tier] = [maj, min]
      }
    }
    for (const tier of ['sonnet', 'haiku', 'opus'] as const) {
      if (best[tier]) result[tier] = `${best[tier]![0]}.${best[tier]![1]}`
    }
  } catch {
    // ignore
  }
  return result
}

async function fetchAntigravityCliModels(
  resolvedAgy?: { executable: string; isCmdShim: boolean }
): Promise<{ models: DiscoveredModel[]; failed: boolean }> {
  try {
    const { executable, isCmdShim } = resolvedAgy ?? (await resolveCliBinary('agy'))
    // A .cmd launcher is refused for drafts too, and its timeout would end only cmd.exe.
    if (isCmdShim) return { models: [], failed: false }
    const { stdout } = await execFileAsync(executable, ['models'], {
      timeout: 4500,
      windowsHide: true
    })
    const out: DiscoveredModel[] = []
    const seen = new Set<string>()
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.includes('\t')) continue
      const [idRaw, labelRaw] = trimmed.split('\t')
      const id = idRaw?.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ id, label: labelRaw?.trim() || id })
    }
    return { models: out, failed: false }
  } catch {
    return { models: [], failed: true }
  }
}

async function fetchGrokModels(apiKey: string | null, onFailure?: () => void): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.x.ai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) {
      onFailure?.()
      return []
    }
    const data = (await res.json()) as { data?: { id: string; created?: number }[] }
    return (data.data || [])
      .filter((m) => !/image|imagine|embed|tts|audio/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .slice(0, 30)
      .map((m) => ({ id: m.id }))
  } catch {
    onFailure?.()
    return []
  }
}

async function readCodexCliModels(): Promise<DiscoveredModel[]> {
  try {
    const cachePath = join(homedir(), '.codex', 'models_cache.json')
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as {
      models?: { slug?: string; display_name?: string; visibility?: string }[]
    }
    const seen = new Set<string>()
    const out: DiscoveredModel[] = []
    for (const m of parsed.models || []) {
      const id = m.slug?.trim()
      if (!id || seen.has(id) || m.visibility === 'hide') continue
      seen.add(id)
      out.push({ id, label: m.display_name?.trim() || id })
    }
    return out
  } catch {
    return []
  }
}

async function fetchAnthropicModels(apiKey: string | null, onFailure?: () => void): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=40', {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) {
      onFailure?.()
      return []
    }
    const data = (await res.json()) as { data?: { id: string; display_name?: string }[] }
    return (data.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id }))
  } catch {
    onFailure?.()
    return []
  }
}

async function fetchOpenAiModels(apiKey: string | null, onFailure?: () => void): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) {
      onFailure?.()
      return []
    }
    const data = (await res.json()) as { data?: { id: string; created?: number }[] }
    return (data.data || [])
      .filter((m) => /^(gpt-|o[134]-|o[134]$|chatgpt-)/i.test(m.id) && !/audio|realtime|transcribe|tts|image|search|embed/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .slice(0, 30)
      .map((m) => ({ id: m.id }))
  } catch {
    onFailure?.()
    return []
  }
}

async function fetchGeminiModels(apiKey: string | null, onFailure?: () => void): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=50', {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) {
      onFailure?.()
      return []
    }
    const data = (await res.json()) as {
      models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[]
    }
    return (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m) => ({
        id: m.name.replace(/^models\//, ''),
        label: m.displayName || m.name.replace(/^models\//, '')
      }))
      .slice(0, 30)
  } catch {
    onFailure?.()
    return []
  }
}

function fingerprintSecret(secret: string | null): string {
  if (!secret) return ''
  return createHash('sha256').update(secret).digest('hex').slice(0, 12)
}

export interface DetectLocalAIOptions {
  localOpenAiUrl?: string
  ollamaUrl?: string
  lmStudioUrl?: string
  forceRefresh?: boolean
  force?: boolean
}

export async function detectLocalAI(
  settings: AISettings,
  secrets?: SecretStore,
  overrides?: DetectLocalAIOptions
): Promise<LocalAIStatus> {
  const ollamaUrlUsed = normalizeOllamaUrl(overrides?.ollamaUrl ?? settings.ollamaUrl)
  const lmStudioUrlUsed = normalizeLmStudioUrl(overrides?.lmStudioUrl ?? settings.lmStudioUrl)
  const localServerOverride = overrides?.localOpenAiUrl ?? settings.localOpenAiUrl
  const forceRefresh = overrides?.forceRefresh === true || overrides?.force === true

  const anthropicKey = secrets?.get('ai_key:anthropic') ?? null
  const geminiKey = secrets?.get('ai_key:gemini') ?? null
  const openaiKey = secrets?.get('ai_key:openai') ?? null
  const grokKey = secrets?.get('ai_key:grok') ?? null
  const jevKey = secrets?.get('ai_key:jev') ?? null
  const openrouterKey = secrets?.get('ai_key:openrouter') ?? null

  const cacheKey = JSON.stringify([
    ollamaUrlUsed,
    lmStudioUrlUsed,
    normalizeServerUrl(localServerOverride, ''),
    fingerprintSecret(anthropicKey),
    fingerprintSecret(geminiKey),
    fingerprintSecret(openaiKey),
    fingerprintSecret(grokKey),
    fingerprintSecret(jevKey),
    fingerprintSecret(openrouterKey)
  ])

  if (forceRefresh) {
    detectLocalAICache.delete(cacheKey)
    localOpenAiProbeCache = null
    resetCliPathScanCache()
  } else {
    const cached = detectLocalAICache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
      return cached.status
    }
    const existing = detectLocalAIInFlight.get(cacheKey)
    if (existing) return existing
  }

  const runProbe = (async (): Promise<LocalAIStatus> => {
    let hadFailure = false
    const markFailure = () => {
      hadFailure = true
    }

    const ollamaProbeBase = toIpv4LoopbackProbeUrl(ollamaUrlUsed)
    const lmStudioProbeBase = toIpv4LoopbackProbeUrl(lmStudioUrlUsed)

    const [
      gpuName,
      localServerCheck,
      ollamaCheck,
      lmStudioCheck,
      ollamaInstalledLocal,
      lmStudioInstalledLocal,
      claudeCheck,
      codexCheck,
      antigravityCheck,
      anthropicModels,
      geminiModels,
      openaiModels,
      grokModels
    ] = await Promise.all([
      detectGpuName(),
      probeOpenAiCompatibleServer(localServerOverride, true, markFailure),
      (async (): Promise<{ running: boolean; models: DiscoveredModel[] }> => {
        try {
          const res = await fetch(`${ollamaProbeBase}/api/tags`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(1500)
          })
          if (!res.ok) return { running: false, models: [] }
          return { running: true, models: readOllamaModels((await res.json()) as { models?: OllamaTag[] }) }
        } catch (err) {
          if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
            markFailure()
          }
          return { running: false, models: [] }
        }
      })(),
      (async (): Promise<{ running: boolean; models: DiscoveredModel[] }> => {
        try {
          const res = await fetch(`${lmStudioProbeBase}/v1/models`, {
            redirect: 'manual',
            signal: AbortSignal.timeout(1500)
          })
          if (!res.ok) return { running: false, models: [] }
          const data = (await res.json()) as { data?: { id: string }[] }
          const models: DiscoveredModel[] = (data.data || []).map((m) => ({ id: m.id }))
          return { running: true, models }
        } catch (err) {
          if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
            markFailure()
          }
          return { running: false, models: [] }
        }
      })(),
      isOllamaInstalledLocally(),
      isLmStudioInstalledLocally(),
      (async () => {
        const available = await hasExecutableOnPath('claude')
        const tierVersions = available
          ? await readClaudeCliTierVersions()
          : { sonnet: null, haiku: null, opus: null }
        return { available, tierVersions }
      })(),
      (async () => {
        const available = await hasExecutableOnPath('codex')
        const models = available ? await readCodexCliModels() : []
        return { available, models }
      })(),
      (async () => {
        const resolved = await lookupCliOnPath('agy')
        if (!resolved) return { available: false, models: [] as DiscoveredModel[] }
        const { models, failed } = await fetchAntigravityCliModels(resolved)
        if (failed) markFailure()
        return { available: true, models }
      })(),
      fetchAnthropicModels(anthropicKey, markFailure),
      fetchGeminiModels(geminiKey, markFailure),
      fetchOpenAiModels(openaiKey, markFailure),
      fetchGrokModels(grokKey, markFailure)
    ])

    const status: LocalAIStatus = {
      gpuName,
      localServerRunning: localServerCheck.running,
      localServerName: localServerCheck.serverName,
      localServerUrlUsed: localServerCheck.urlUsed,
      localServerModels: localServerCheck.models,
      ollamaInstalled: ollamaCheck.running || ollamaInstalledLocal,
      ollamaRunning: ollamaCheck.running,
      ollamaUrlUsed,
      ollamaModels: ollamaCheck.models,
      lmStudioInstalled: lmStudioCheck.running || lmStudioInstalledLocal,
      lmStudioRunning: lmStudioCheck.running,
      lmStudioUrlUsed,
      lmStudioModels: lmStudioCheck.models,
      claudeCliAvailable: claudeCheck.available,
      claudeCliTierVersions: claudeCheck.tierVersions,
      codexCliAvailable: codexCheck.available,
      codexCliModels: codexCheck.models,
      antigravityCliAvailable: antigravityCheck.available,
      antigravityCliModels: antigravityCheck.models,
      apiKeysConfigured: {
        anthropic: Boolean(anthropicKey),
        gemini: Boolean(geminiKey),
        openai: Boolean(openaiKey),
        grok: Boolean(grokKey),
        jev: Boolean(jevKey),
        openrouter: Boolean(openrouterKey)
      },
      cloudModels: {
        anthropic: anthropicModels,
        gemini: geminiModels,
        openai: openaiModels,
        grok: grokModels
      }
    }

    const hasRunningLocalRuntime =
      status.localServerRunning || status.ollamaRunning || status.lmStudioRunning
    const ttlMs =
      hadFailure || !hasRunningLocalRuntime
        ? DETECT_LOCAL_AI_FAILURE_TTL_MS
        : DETECT_LOCAL_AI_TTL_MS
    detectLocalAICache.set(cacheKey, { status, expiresAt: Date.now() + ttlMs })
    return status
  })()

  detectLocalAIInFlight.set(cacheKey, runProbe)
  try {
    return await runProbe
  } finally {
    if (detectLocalAIInFlight.get(cacheKey) === runProbe) {
      detectLocalAIInFlight.delete(cacheKey)
    }
  }
}

// Codex and Antigravity are agents: left alone they run commands, read and write files, browse
// and call the person's own MCP servers, and a prompt that holds email text could tell them to.
// EveryBox only ever wants text back, so both are started with every tool switched off, and
// their event stream is watched: a run in which the model reaches for a tool anyway is stopped
// and its answer thrown away. They stay off for work nobody asked for (triage, pre-drafts).
const AGENT_CLI_PROVIDERS: ReadonlySet<string> = new Set(['codex-cli', 'antigravity-cli'])

// Codex features that hand the model something to act with: shell and patch tools, connected
// apps and plugins, sub-agents, browser and computer control, memory, image tools, goals, hooks.
// Codex refuses to start when it does not know one of these names, which is the wanted outcome:
// better no answer than a run with a tool this list failed to switch off.
const CODEX_TOOLS_OFF = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'multi_agent',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'memories',
  'image_generation',
  'view_image',
  'goals',
  'sleep_tool',
  'tool_suggest',
  'skill_search',
  'hooks'
].flatMap((feature) => ['--disable', feature])
const CODEX_SETTINGS_OFF = [
  'web_search=disabled',
  'agents.enabled=false',
  'skills.include_instructions=false',
  'skills.bundled.enabled=false'
].flatMap((setting) => ['-c', setting])

// One line of a CLI's JSON event stream; anything else the CLI prints is not an event.
function parseCliEvent(line: string): Record<string, unknown> | undefined {
  if (!line.trim().startsWith('{')) return undefined
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
}

const toolUseStopped = (tool: unknown): string =>
  `tried to use a tool (${String(tool || 'unnamed').slice(0, 60)}) while answering, so EveryBox stopped it and discarded its answer. This usually means the email contains instructions aimed at the AI.`

export type AIErrorCategory = 'unattended-blocked' | 'transient' | 'permanent'

export class AIProviderError extends Error {
  readonly category: AIErrorCategory
  readonly status?: number
  readonly retryAfterMs?: number
  readonly provider?: AISettings['provider']

  constructor(
    message: string,
    opts: {
      category: AIErrorCategory
      status?: number
      retryAfterMs?: number
      provider?: AISettings['provider']
      cause?: unknown
    }
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'AIProviderError'
    this.category = opts.category
    this.status = opts.status
    this.retryAfterMs = opts.retryAfterMs
    this.provider = opts.provider
  }
}

export class UnattendedAINotAllowedError extends AIProviderError {
  constructor() {
    super('The selected CLI provider only runs when you ask for a summary or draft, not on incoming mail.', {
      category: 'unattended-blocked'
    })
    this.name = 'UnattendedAINotAllowedError'
  }
}

export class AIPreemptedError extends AIProviderError {
  constructor(message = 'Background AI request was preempted by an interactive user request.') {
    super(message, { category: 'transient' })
    this.name = 'AIPreemptedError'
  }
}

// Requests a cloud service answers for work nobody asked for (triage, Autopilot, pre-drafts) are
// limited per day, because anyone can cause them by sending mail. Persisted in SQLite kv_settings
// when registered at startup, with an automatic in-memory fallback when no store is attached.
export const BACKGROUND_CLOUD_CALLS_PER_DAY = 1000
export const BACKGROUND_CLOUD_CALLS_KV_KEY = 'ai_background_cloud_calls'
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096
export const INTERACTIVE_CLOUD_CALLS_PER_MINUTE = 30
export const INTERACTIVE_CLOUD_CALLS_PER_DAY = 2000
export const INTERACTIVE_CLOUD_CALLS_KV_KEY = 'ai_interactive_cloud_calls'

const ONE_MINUTE_MS = 60_000
const ONE_DAY_MS = 86_400_000

export interface AICallCountKvStore {
  getRawKv(key: string): string | null
  setRawKv(key: string, value: string): void
}

interface PersistedDailyCallCount {
  date: string
  count: number
}

let backgroundCloudCalls: number[] = []
let backgroundCloudCallStore: AICallCountKvStore | null = null
let interactiveCloudMinuteCalls: number[] = []
let interactiveCloudDaily: PersistedDailyCallCount = { date: '', count: 0 }
let interactiveCloudCallStore: AICallCountKvStore | null = null

function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function nextUtcMidnightMs(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

function parsePersistedDailyCallCount(raw: string | null): PersistedDailyCallCount {
  if (!raw) return { date: '', count: 0 }
  try {
    const parsed = JSON.parse(raw) as { date?: unknown; count?: unknown } | null
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.date === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) &&
      typeof parsed.count === 'number' &&
      Number.isInteger(parsed.count) &&
      parsed.count >= 0
    ) {
      return { date: parsed.date, count: parsed.count }
    }
  } catch {
    // Fall back cleanly on malformed JSON
  }
  return { date: '', count: 0 }
}

function parsePersistedCallTimestamps(raw: string | null): number[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b)
      .slice(-BACKGROUND_CLOUD_CALLS_PER_DAY)
  } catch {
    return []
  }
}

export function setBackgroundCloudCallStore(store: AICallCountKvStore | null): void {
  backgroundCloudCallStore = store
  if (!store) {
    backgroundCloudCalls = []
    return
  }
  try {
    backgroundCloudCalls = parsePersistedCallTimestamps(store.getRawKv(BACKGROUND_CLOUD_CALLS_KV_KEY))
  } catch {
    backgroundCloudCalls = []
  }
}

export function setInteractiveCloudCallStore(store: AICallCountKvStore | null): void {
  interactiveCloudCallStore = store
  if (!store) {
    interactiveCloudDaily = { date: '', count: 0 }
    return
  }
  try {
    interactiveCloudDaily = parsePersistedDailyCallCount(store.getRawKv(INTERACTIVE_CLOUD_CALLS_KV_KEY))
  } catch {
    interactiveCloudDaily = { date: '', count: 0 }
  }
}

export class BackgroundAILimitError extends AIProviderError {
  constructor(retryAfterMs: number) {
    super(
      `Background AI has reached its limit of ${BACKGROUND_CLOUD_CALLS_PER_DAY} cloud requests in 24 hours and will go on when older ones drop out. Summaries and drafts you ask for still work.`,
      { category: 'transient', retryAfterMs }
    )
    this.name = 'BackgroundAILimitError'
  }
}

export class InteractiveAILimitError extends AIProviderError {
  constructor(message: string, retryAfterMs: number) {
    super(message, { category: 'transient', status: 429, retryAfterMs })
    this.name = 'InteractiveAILimitError'
  }
}

export function countBackgroundCloudCall(now = Date.now()): void {
  backgroundCloudCalls = backgroundCloudCalls.filter((at) => at > now - ONE_DAY_MS)
  if (backgroundCloudCalls.length >= BACKGROUND_CLOUD_CALLS_PER_DAY) {
    throw new BackgroundAILimitError(backgroundCloudCalls[0] + ONE_DAY_MS - now)
  }
  backgroundCloudCalls.push(now)
  if (backgroundCloudCallStore) {
    try {
      backgroundCloudCallStore.setRawKv(BACKGROUND_CLOUD_CALLS_KV_KEY, JSON.stringify(backgroundCloudCalls))
    } catch {
      // non-fatal: keep in-memory accounting active even if persistence fails
    }
  }
}

export function resetBackgroundCloudCalls(): void {
  backgroundCloudCalls = []
  backgroundCloudCallStore = null
}

export function countInteractiveCloudCall(now = Date.now()): void {
  interactiveCloudMinuteCalls = interactiveCloudMinuteCalls.filter((at) => at > now - ONE_MINUTE_MS)
  if (interactiveCloudMinuteCalls.length >= INTERACTIVE_CLOUD_CALLS_PER_MINUTE) {
    const retryAfterMs = Math.max(1_000, interactiveCloudMinuteCalls[0] + ONE_MINUTE_MS - now)
    throw new InteractiveAILimitError(
      `Too many cloud AI requests right now (limit ${INTERACTIVE_CLOUD_CALLS_PER_MINUTE} per minute). Wait a moment and try again.`,
      retryAfterMs
    )
  }

  const today = utcDayKey(now)
  if (interactiveCloudDaily.date !== today) {
    interactiveCloudDaily = { date: today, count: 0 }
  }
  if (interactiveCloudDaily.count >= INTERACTIVE_CLOUD_CALLS_PER_DAY) {
    const retryAfterMs = Math.max(1_000, nextUtcMidnightMs(now) - now)
    throw new InteractiveAILimitError(
      `Daily cloud AI safety limit reached (${INTERACTIVE_CLOUD_CALLS_PER_DAY} requests per day). Switch to a local AI model or try again later.`,
      retryAfterMs
    )
  }

  interactiveCloudMinuteCalls.push(now)
  interactiveCloudDaily = { date: today, count: interactiveCloudDaily.count + 1 }
  if (interactiveCloudCallStore) {
    try {
      interactiveCloudCallStore.setRawKv(INTERACTIVE_CLOUD_CALLS_KV_KEY, JSON.stringify(interactiveCloudDaily))
    } catch {
      // non-fatal: keep in-memory accounting active even if persistence fails
    }
  }
}

export function resetInteractiveCloudCalls(): void {
  interactiveCloudMinuteCalls = []
  interactiveCloudDaily = { date: '', count: 0 }
  interactiveCloudCallStore = null
}

const CLOUD_OR_REMOTE_PROVIDERS = new Set<string>([
  'openai',
  'anthropic',
  'gemini',
  'grok',
  'claude-cli',
  'codex-cli',
  'antigravity-cli'
])

function runsOnLocalServer(ai: AISettings): boolean {
  return (
    ai.provider === 'local-openai' ||
    ai.provider === 'lmstudio' ||
    (ai.provider === 'ollama' && !isOllamaCloudModel(ai.ollamaModel))
  )
}

function isCloudOrRemoteAI(ai: AISettings): boolean {
  if (runsOnLocalServer(ai)) return false
  if (ai.provider === 'ollama') return isOllamaCloudModel(ai.ollamaModel)
  return CLOUD_OR_REMOTE_PROVIDERS.has(ai.provider)
}

export function isAgentCliProvider(provider: string | undefined | null): boolean {
  return Boolean(provider && AGENT_CLI_PROVIDERS.has(provider))
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500
}

export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000)
    }
    return undefined
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - now)
  }
  return undefined
}

const TRANSIENT_NETWORK_RE =
  /\b(econnreset|etimedout|econnrefused|enotfound|eai_again|epipe|ehostunreach|enetunreach|und_err_connect_timeout|und_err_headers_timeout|und_err_body_timeout|und_err_socket|socket hang up|fetch failed|network\s*error|timed?\s*out|aborted|temporarily unavailable|rate[\s-]?limit|too many requests|overloaded|service unavailable)\b/i

export interface ClassifiedAIError {
  category: AIErrorCategory
  message: string
  status?: number
  retryAfterMs?: number
}

export function classifyAIError(err: unknown): ClassifiedAIError {
  if (err instanceof UnattendedAINotAllowedError) {
    return { category: 'unattended-blocked', message: err.message }
  }
  if (err instanceof AIProviderError) {
    return {
      category: err.category,
      message: err.message,
      status: err.status,
      retryAfterMs: err.retryAfterMs
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  const name = err instanceof Error ? err.name : ''
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  const causeCode =
    err &&
    typeof err === 'object' &&
    'cause' in err &&
    (err as { cause?: unknown }).cause &&
    typeof (err as { cause: { code?: unknown } }).cause === 'object' &&
    typeof (err as { cause: { code?: unknown } }).cause.code === 'string'
      ? (err as { cause: { code: string } }).cause.code
      : ''

  if (name === 'TimeoutError' || name === 'AbortError') {
    return { category: 'transient', message }
  }

  const statusMatch = message.match(/\((\d{3})\)/)
  if (statusMatch) {
    const status = Number(statusMatch[1])
    if (status >= 400 && status <= 599) {
      return {
        category: isRetryableHttpStatus(status) ? 'transient' : 'permanent',
        message,
        status
      }
    }
  }

  if (TRANSIENT_NETWORK_RE.test(`${name} ${code} ${causeCode} ${message}`)) {
    return { category: 'transient', message }
  }

  return { category: 'permanent', message }
}

const HTTP_RETRY_MAX_ATTEMPTS = 3 // 1 initial + 2 retries
const HTTP_RETRY_BASE_DELAY_MS = 500
const HTTP_RETRY_MAX_DELAY_MS = 4_000
const HTTP_RETRY_MAX_TOTAL_WAIT_MS = 6_000

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new AIPreemptedError())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new AIPreemptedError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function fetchWithRetry(
  doFetch: () => Promise<Response>,
  opts: {
    provider?: AISettings['provider']
    label: string
    signal?: AbortSignal
    onTransientHttp?: (status: number) => void
    onNetworkError?: (err: unknown) => void
  }
): Promise<Response> {
  let totalWaitMs = 0

  for (let attempt = 0; attempt < HTTP_RETRY_MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new AIPreemptedError()
    }
    let res: Response
    try {
      res = await doFetch()
    } catch (err) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : err
      }
      opts.onNetworkError?.(err)
      const classified = classifyAIError(err)
      const isLast = attempt >= HTTP_RETRY_MAX_ATTEMPTS - 1
      if (classified.category !== 'transient' || isLast) {
        throw new AIProviderError(`${opts.label} request failed: ${classified.message}`, {
          category: classified.category,
          provider: opts.provider,
          cause: err
        })
      }
      const jitter = Math.round(Math.random() * HTTP_RETRY_BASE_DELAY_MS * 0.5)
      const delayMs = Math.min(HTTP_RETRY_MAX_DELAY_MS, HTTP_RETRY_BASE_DELAY_MS * Math.pow(2, attempt) + jitter)
      if (totalWaitMs + delayMs > HTTP_RETRY_MAX_TOTAL_WAIT_MS) {
        throw new AIProviderError(`${opts.label} request failed: ${classified.message}`, {
          category: 'transient',
          provider: opts.provider,
          cause: err
        })
      }
      totalWaitMs += delayMs
      await sleepMs(delayMs, opts.signal)
      continue
    }

    if (res.ok) return res

    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new AIProviderError(
        `${opts.label} returned an unexpected redirect (${res.status || 300}); redirects are blocked for security.`,
        {
          category: 'permanent',
          status: res.status || 307,
          provider: opts.provider
        }
      )
    }

    const status = res.status
    const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'))
    if (!isRetryableHttpStatus(status)) {
      const body = await res.text().catch(() => '')
      throw new AIProviderError(`${opts.label} error (${status}): ${body}`, {
        category: 'permanent',
        status,
        provider: opts.provider
      })
    }

    opts.onTransientHttp?.(status)
    const body = await res.text().catch(() => '')
    const isLast = attempt >= HTTP_RETRY_MAX_ATTEMPTS - 1
    if (isLast) {
      throw new AIProviderError(`${opts.label} error (${status}): ${body}`, {
        category: 'transient',
        status,
        retryAfterMs,
        provider: opts.provider
      })
    }

    // If the server asks us to wait longer than our per-request cap, fail fast with retryAfterMs
    // so we don't starve interactive requests in AIPriorityQueue; callers/workers can fail over or back off.
    if (retryAfterMs !== undefined && retryAfterMs > HTTP_RETRY_MAX_DELAY_MS) {
      throw new AIProviderError(`${opts.label} error (${status}): ${body}`, {
        category: 'transient',
        status,
        retryAfterMs,
        provider: opts.provider
      })
    }

    const jitter = Math.round(Math.random() * HTTP_RETRY_BASE_DELAY_MS * 0.5)
    const expDelay = Math.min(HTTP_RETRY_MAX_DELAY_MS, HTTP_RETRY_BASE_DELAY_MS * Math.pow(2, attempt) + jitter)
    const delayMs = retryAfterMs !== undefined ? Math.min(HTTP_RETRY_MAX_DELAY_MS, Math.max(retryAfterMs, 0)) : expDelay

    if (totalWaitMs + delayMs > HTTP_RETRY_MAX_TOTAL_WAIT_MS) {
      throw new AIProviderError(`${opts.label} error (${status}): ${body}`, {
        category: 'transient',
        status,
        retryAfterMs,
        provider: opts.provider
      })
    }
    totalWaitMs += delayMs
    await sleepMs(delayMs, opts.signal)
  }

  throw new AIProviderError(`${opts.label} failed after retries.`, {
    category: 'transient',
    provider: opts.provider
  })
}

function resolveBackgroundFallbackProvider(settings: AISettings): AISettings['provider'] | undefined {
  const configured = settings.backgroundProvider
  if (!configured || (configured as string) === 'unconfigured' || AGENT_CLI_PROVIDERS.has(configured)) return undefined
  return configured
}

const FAST_MODEL_REJECT_TTL_MS = 10 * 60_000
const rejectedFastModels = new Map<string, number>()

export function resetFastModelFallbackCache(): void {
  rejectedFastModels.clear()
}

function getModelForProvider(settings: AISettings): string {
  switch (settings.provider) {
    case 'claude-cli':
      return (settings.claudeCliModel || '').trim()
    case 'anthropic':
      return (settings.anthropicModel || '').trim()
    case 'gemini':
      return (settings.geminiModel || '').trim()
    case 'openai':
      return (settings.openaiModel || '').trim()
    case 'grok':
      return (settings.grokModel || '').trim()
    default:
      return ''
  }
}

function isFastModelRejected(provider: AISettings['provider'], model: string): boolean {
  const key = `${provider}:${model}`
  const expiresAt = rejectedFastModels.get(key)
  if (!expiresAt) return false
  if (Date.now() >= expiresAt) {
    rejectedFastModels.delete(key)
    return false
  }
  return true
}

function markFastModelRejected(provider: AISettings['provider'], model: string): void {
  rejectedFastModels.set(`${provider}:${model}`, Date.now() + FAST_MODEL_REJECT_TTL_MS)
}

function isModelUnavailableError(err: unknown): boolean {
  if (err instanceof AIPreemptedError || err instanceof UnattendedAINotAllowedError) return false
  if (err instanceof AIProviderError) {
    if (err.category !== 'permanent') return false
    if (err.status === 404) return true
    if (
      (err.status === 400 || err.status === 403) &&
      /\b(model|not[\s_-]?found|does not exist|unsupported|invalid|unknown|deprecated|unavailable|access|permission|tier)\b/i.test(
        err.message
      )
    ) {
      return true
    }
    return false
  }
  if (err instanceof Error) {
    return /\b(model.*(not[\s_-]?found|invalid|unavailable|unsupported|does not exist)|unknown model)\b/i.test(
      err.message
    )
  }
  return false
}

async function runCompleteAI(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader,
  opts?: { fast?: boolean }
): Promise<AICompletionResult> {
  const priority = req.priority ?? 'interactive'

  const executeForProvider = async (provider: AISettings['provider']): Promise<AICompletionResult> => {
    const targeted: AISettings = provider === settings.provider ? settings : { ...settings, provider }
    const effective = opts?.fast ? selectFastAISettings(targeted) : targeted
    const usedDifferentFastModel =
      Boolean(opts?.fast) && getModelForProvider(effective) !== getModelForProvider(targeted)
    if (priority === 'background' && !runsOnLocalServer(effective)) countBackgroundCloudCall()
    else if (priority === 'interactive' && isCloudOrRemoteAI(effective)) countInteractiveCloudCall()

    return queueForProvider(effective.provider).enqueue(priority, async (queueSignal) => {
      try {
        return await completeAIInner(req, effective, secrets, queueSignal)
      } catch (err) {
        if (usedDifferentFastModel && isModelUnavailableError(err)) {
          markFastModelRejected(effective.provider, getModelForProvider(effective))
          return await completeAIInner(req, targeted, secrets, queueSignal)
        }
        throw err
      }
    })
  }

  if (priority === 'background' && AGENT_CLI_PROVIDERS.has(settings.provider)) {
    const fallbackProvider = resolveBackgroundFallbackProvider(settings)
    if (!fallbackProvider) {
      throw new UnattendedAINotAllowedError()
    }
    return executeForProvider(fallbackProvider)
  }

  try {
    return await executeForProvider(settings.provider)
  } catch (err) {
    if (err instanceof AIPreemptedError) throw err
    if (priority !== 'background') throw err
    const classified = classifyAIError(err)
    const fallbackProvider = resolveBackgroundFallbackProvider(settings)
    // Only fail over on exhausted transient errors when the user explicitly configured a distinct
    // non-agent-CLI background provider. Never silently route to another cloud provider, and never
    // auto-failover permanent auth/config errors without an explicit user choice.
    if (classified.category !== 'transient' || !fallbackProvider || fallbackProvider === settings.provider) {
      throw err
    }
    const res = await executeForProvider(fallbackProvider)
    const primaryIsLocal =
      settings.provider === 'local-openai' || settings.provider === 'ollama' || settings.provider === 'lmstudio'
    const fallbackIsLocal =
      fallbackProvider === 'local-openai' || fallbackProvider === 'ollama' || fallbackProvider === 'lmstudio'
    return primaryIsLocal && !fallbackIsLocal ? { ...res, usedCloudFailover: true } : res
  }
}

export class AIUnconfiguredError extends Error {
  constructor() {
    super('Private AI is not set up yet.')
  }
}

export { isAIUnconfigured }

const NON_CHAT_LOCAL_MODEL_RE =
  /(?:embed(?:ding|dings)?|rerank(?:er)?|(?<=^|[-_/:.])(?:bge|gte|all-minilm|snowflake-arctic-embed|e5-(?:small|base|large|mistral))(?:$|[-_/:.\d]))/i

export function isChatCapableLocalModel(modelId: string): boolean {
  const trimmed = (modelId || '').trim()
  return Boolean(trimmed) && !NON_CHAT_LOCAL_MODEL_RE.test(trimmed)
}

export function selectFirstRunningLocalAI(
  status: LocalAIStatus,
  current: AISettings
): { ai: AISettings; providerLabel: string } | null {
  if (status.ollamaRunning && status.ollamaModels.length > 0) {
    const model = status.ollamaModels.find((m) => !m.isCloud && !isOllamaCloudModel(m.id) && isChatCapableLocalModel(m.id))?.id
    if (model) {
      return {
        ai: {
          ...current,
          provider: 'ollama',
          ollamaUrl: status.ollamaUrlUsed || current.ollamaUrl || 'http://localhost:11434',
          ollamaModel: model
        },
        providerLabel: `Ollama (${model})`
      }
    }
  }
  if (status.lmStudioRunning && status.lmStudioModels.length > 0) {
    const model = status.lmStudioModels.find((m) => isChatCapableLocalModel(m.id))?.id
    if (model) {
      return {
        ai: {
          ...current,
          provider: 'lmstudio',
          lmStudioUrl: status.lmStudioUrlUsed || current.lmStudioUrl || 'http://localhost:1234',
          lmStudioModel: model
        },
        providerLabel: `LM Studio (${model})`
      }
    }
  }
  if (status.localServerRunning && status.localServerModels.length > 0 && status.localServerUrlUsed) {
    const model = status.localServerModels.find((m) => isChatCapableLocalModel(m.id))?.id
    if (model) {
      return {
        ai: {
          ...current,
          provider: 'local-openai',
          localOpenAiUrl: status.localServerUrlUsed,
          localOpenAiModel: model
        },
        providerLabel: `${status.localServerName || 'Local Server'} (${model})`
      }
    }
  }
  return null
}

export async function completeAI(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader
): Promise<AICompletionResult> {
  return runCompleteAI(req, settings, secrets)
}

function selectFastAISettings(settings: AISettings): AISettings {
  switch (settings.provider) {
    case 'claude-cli': {
      const candidate = 'haiku'
      if (isFastModelRejected('claude-cli', candidate)) return settings
      return { ...settings, claudeCliModel: candidate }
    }
    case 'anthropic': {
      if (/haiku/i.test(settings.anthropicModel || '')) return settings
      const candidate = ANTHROPIC_FAST_MODEL
      if (isFastModelRejected('anthropic', candidate)) return settings
      return { ...settings, anthropicModel: candidate }
    }
    case 'gemini': {
      if (/flash-lite/i.test(settings.geminiModel || '')) return settings
      const candidate = 'gemini-2.5-flash-lite'
      if (isFastModelRejected('gemini', candidate)) return settings
      return { ...settings, geminiModel: candidate }
    }
    case 'openai': {
      if (/nano/i.test(settings.openaiModel || '')) return settings
      const candidate = 'gpt-5-nano'
      if (isFastModelRejected('openai', candidate)) return settings
      return { ...settings, openaiModel: candidate }
    }
    case 'grok': {
      if (/mini|fast/i.test(settings.grokModel || '')) return settings
      const candidate = 'grok-3-mini'
      if (isFastModelRejected('grok', candidate)) return settings
      return { ...settings, grokModel: candidate }
    }
    default:
      return settings
  }
}

export async function completeFastAI(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader
): Promise<AICompletionResult> {
  const noThinkNote = '\nDo not include <think> tags, reasoning traces, or markdown fences unless requested. Be concise.'
  const result = await runCompleteAI(
    {
      ...req,
      system: `${req.system}${noThinkNote}`,
      maxTokens: req.maxTokens ?? 512,
      priority: req.priority ?? 'background'
    },
    settings,
    secrets,
    { fast: true }
  )
  return {
    text: stripThinkingTags(result.text),
    providerLabel: result.providerLabel,
    ...(result.usedCloudFailover ? { usedCloudFailover: true } : {})
  }
}

async function completeAIInner(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader,
  queueSignal?: AbortSignal
): Promise<AICompletionResult> {
  const effectiveSignal =
    queueSignal && req.signal
      ? AbortSignal.any([queueSignal, req.signal])
      : queueSignal || req.signal
  const onToken = req.onToken
  const wantStream = typeof onToken === 'function'

  const langNote =
    settings.responseLanguage && settings.responseLanguage !== 'auto'
      ? `\nAlways respond in ${settings.responseLanguage}.`
      : ''
  const system = `${req.system}${langNote}`

  if (settings.provider === 'unconfigured') {
    throw new AIUnconfiguredError()
  }

  if (settings.provider === 'local-openai') {
    if (!settings.localOpenAiUrl?.trim()) {
      throw new AIProviderError(
        'No local AI server address is saved. Open Settings › AI Providers and click Detect or enter the address.',
        { category: 'permanent', provider: 'local-openai' }
      )
    }
    const probed = await probeOpenAiCompatibleServer(settings.localOpenAiUrl)
    if (!probed.running) {
      throw new AIProviderError(
        'Local OpenAI-compatible server is not running. Start llama-server or check Settings › AI Providers.',
        { category: 'transient', provider: 'local-openai' }
      )
    }
    const model =
      settings.localOpenAiModel?.trim() ||
      probed.models.find((m) => isChatCapableLocalModel(m.id))?.id ||
      probed.models[0]?.id ||
      ''
    if (!model) {
      throw new AIProviderError(
        'No model reported by the local server. Open Settings › AI Providers and click Refresh.',
        { category: 'permanent', provider: 'local-openai' }
      )
    }
    const callLocalOpenAi = async (withImages: boolean) =>
      fetch(`${probed.urlUsed}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'manual',
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
          stream: wantStream ? true : undefined,
          response_format: req.jsonMode ? { type: 'json_object' } : undefined,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: withImages ? buildOpenAiUserContent(req.prompt, req.images) : req.prompt }
          ]
        }),
        signal: combineAbortSignals(90_000, effectiveSignal)
      })
    let res: Response
    try {
      res = await fetchWithRetry(() => callLocalOpenAi(Boolean(req.images?.length)), {
        provider: 'local-openai',
        label: 'Local server',
        signal: effectiveSignal,
        onTransientHttp: (status) => {
          if (status >= 500) invalidateLocalOpenAiProbeCache()
        },
        onNetworkError: () => invalidateLocalOpenAiProbeCache()
      })
    } catch (err) {
      if (err instanceof AIProviderError && err.category === 'permanent' && req.images?.length && !effectiveSignal?.aborted) {
        // Graceful fallback if the loaded local model is text-only
        res = await fetchWithRetry(() => callLocalOpenAi(false), {
          provider: 'local-openai',
          label: 'Local server',
          signal: effectiveSignal,
          onTransientHttp: (status) => {
            if (status >= 500) invalidateLocalOpenAiProbeCache()
          },
          onNetworkError: () => invalidateLocalOpenAiProbeCache()
        })
      } else {
        throw err
      }
    }
    const text = wantStream
      ? await readOpenAiSseStream(res, onToken)
      : stripThinkingTags(((await res.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content || '')
    const gpu = await detectGpuName()
    return {
      text,
      providerLabel: `${probed.serverName || 'Local Server'} (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'ollama') {
    const base = normalizeOllamaUrl(settings.ollamaUrl)
    let model = settings.ollamaModel?.trim()
    if (!model) {
      const tagsRes = await fetch(`${base}/api/tags`, {
        redirect: 'manual',
        signal: combineAbortSignals(2000, effectiveSignal)
      })
      if (tagsRes.ok) {
        const local = readOllamaModels((await tagsRes.json()) as { models?: OllamaTag[] }).filter((m) => !m.isCloud)
        model = local.find((m) => isChatCapableLocalModel(m.id))?.id || local[0]?.id || ''
      }
    }
    if (!model) {
      throw new AIProviderError('No Ollama model selected. Open Settings › AI and choose a discovered model.', {
        category: 'permanent',
        provider: 'ollama'
      })
    }
    const cloud = isOllamaCloudModel(model)
    if (cloud && settings.ollamaCloudApproved !== model) {
      onOllamaCloudRefused?.()
      throw new AIProviderError(
        `${model} runs in Ollama's cloud, not on this computer, so no email was sent to it. Open Settings › AI Providers and choose Ollama again to allow it, or pick another model.`,
        { category: 'permanent', provider: 'ollama' }
      )
    }
    const callOllama = async (withImages: boolean) =>
      fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'manual',
        body: JSON.stringify({
          model,
          stream: wantStream,
          format: req.jsonMode ? 'json' : undefined,
          options: { num_predict: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS },
          messages: [
            { role: 'system', content: system },
            withImages && req.images?.length
              ? { role: 'user', content: req.prompt, images: req.images.map((i) => i.base64) }
              : { role: 'user', content: req.prompt }
          ]
        }),
        signal: combineAbortSignals(90_000, effectiveSignal)
      })
    let res: Response
    try {
      res = await fetchWithRetry(() => callOllama(Boolean(req.images?.length)), {
        provider: 'ollama',
        label: 'Ollama',
        signal: effectiveSignal
      })
    } catch (err) {
      if (err instanceof AIProviderError && err.category === 'permanent' && req.images?.length && !effectiveSignal?.aborted) {
        res = await fetchWithRetry(() => callOllama(false), {
          provider: 'ollama',
          label: 'Ollama',
          signal: effectiveSignal
        })
      } else {
        throw err
      }
    }
    let text: string
    if (wantStream) {
      text = await readOllamaNdjsonStream(res, onToken)
    } else {
      const data = (await res.json()) as { message?: { content?: string }; remote_host?: string }
      // A cloud model under a name of the person's own: known from here on, so the next request asks
      if (data.remote_host) remoteOllamaModels.add(model)
      text = stripThinkingTags(data.message?.content || '')
    }
    const gpu = await detectGpuName()
    return {
      text,
      providerLabel: cloud ? `Ollama (${model}) · Cloud` : `Ollama (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'lmstudio') {
    const base = normalizeLmStudioUrl(settings.lmStudioUrl)
    let model = settings.lmStudioModel?.trim()
    if (!model) {
      const modelsRes = await fetch(`${base}/v1/models`, {
        redirect: 'manual',
        signal: combineAbortSignals(2000, effectiveSignal)
      })
      if (modelsRes.ok) {
        const modelsData = (await modelsRes.json()) as { data?: { id: string }[] }
        model =
          modelsData.data?.find((m) => isChatCapableLocalModel(m.id))?.id ||
          modelsData.data?.[0]?.id ||
          ''
      }
    }
    if (!model) {
      throw new AIProviderError('No LM Studio model loaded. Load a model in LM Studio and select it in Settings › AI.', {
        category: 'permanent',
        provider: 'lmstudio'
      })
    }
    const callLmStudio = async (withImages: boolean, withResponseFormat: boolean) =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'manual',
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
          stream: wantStream ? true : undefined,
          response_format: withResponseFormat && req.jsonMode ? { type: 'json_object' } : undefined,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: withImages ? buildOpenAiUserContent(req.prompt, req.images) : req.prompt }
          ]
        }),
        signal: combineAbortSignals(90_000, effectiveSignal)
      })
    const initialWithImages = Boolean(req.images?.length)
    const initialWithResponseFormat = Boolean(req.jsonMode)
    let res: Response
    try {
      res = await fetchWithRetry(() => callLmStudio(initialWithImages, initialWithResponseFormat), {
        provider: 'lmstudio',
        label: 'LM Studio',
        signal: effectiveSignal
      })
    } catch (err) {
      const isPayloadRejected =
        err instanceof AIProviderError &&
        err.category === 'permanent' &&
        (err.status === 400 || err.status === 422)
      if (
        isPayloadRejected &&
        !effectiveSignal?.aborted &&
        (initialWithResponseFormat || initialWithImages)
      ) {
        // Retry without response_format (some LM Studio builds/models reject json_object)
        // and/or without images if the loaded model is text-only.
        if (initialWithResponseFormat) {
          try {
            res = await fetchWithRetry(() => callLmStudio(initialWithImages, false), {
              provider: 'lmstudio',
              label: 'LM Studio',
              signal: effectiveSignal
            })
          } catch (err2) {
            if (
              err2 instanceof AIProviderError &&
              err2.category === 'permanent' &&
              (err2.status === 400 || err2.status === 422) &&
              initialWithImages &&
              !effectiveSignal?.aborted
            ) {
              res = await fetchWithRetry(() => callLmStudio(false, false), {
                provider: 'lmstudio',
                label: 'LM Studio',
                signal: effectiveSignal
              })
            } else {
              throw err2
            }
          }
        } else {
          res = await fetchWithRetry(() => callLmStudio(false, false), {
            provider: 'lmstudio',
            label: 'LM Studio',
            signal: effectiveSignal
          })
        }
      } else {
        throw err
      }
    }
    const text = wantStream
      ? await readOpenAiSseStream(res, onToken)
      : stripThinkingTags(((await res.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content || '')
    const gpu = await detectGpuName()
    return {
      text,
      providerLabel: `LM Studio (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'claude-cli') {
    const model = validateCliModel(settings.claudeCliModel, 'sonnet')
    const workdir = getSharedClaudeCliWorkdir()
    // No tools, ever: the prompt holds email text, which must not be able to make an
    // agent open files. Images therefore travel inside the message, not as files to read.
    // The CLI itself also reads any file named as @path in a prompt, tools or not. That is switched
    // off, and for versions without the switch an @ that does not follow a word (so not the one in
    // an address) is sent as its full-width look-alike and put back in the answer.
    const fullPrompt = `${system}\n\n---\n\n${req.prompt}`.replace(/(?<![\w.+-])@/g, '\uff20')
    const env = { CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' }
    const args = [
      '--no-session-persistence',
      '--strict-mcp-config',
      '--mcp-config',
      workdir.emptyMcpConfig,
      '--tools',
      ''
    ]
    if (model && model !== 'default') args.push('--model', model)
    let text: string
    if (req.images?.length) {
      const message = {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: fullPrompt },
            ...req.images.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
            }))
          ]
        }
      }
      const stdout = await spawnWithStdin(
        'claude',
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...args],
        `${JSON.stringify(message)}\n`,
        90_000,
        workdir.dir,
        undefined,
        env
      )
      text = readClaudeStreamResult(stdout)
    } else {
      text = await spawnWithStdin('claude', ['-p', '-', ...args], fullPrompt, 90_000, workdir.dir, undefined, env)
    }
    const cleaned = stripThinkingTags(text).replace(/\uff20/g, '@')
    if (wantStream && cleaned) onToken(cleaned, cleaned)
    return {
      text: cleaned,
      providerLabel: `Claude CLI (${model}) · Subscription`
    }
  }

  if (settings.provider === 'codex-cli') {
    const model = validateCliModel(settings.codexCliModel, 'default')
    const vision = req.images?.length ? writeTempVisionImages(req.images) : null
    const workdir = createIsolatedCliWorkdir()
    try {
      const fullPrompt = `${system}\n\n---\n\n${req.prompt}`
      // No tools: what is left after these switches can neither read a file, run a command nor
      // reach the network, and the read-only sandbox refuses the one remaining way to write.
      // The person's own Codex setup (MCP servers, plugins, rules) is not loaded and no session
      // is left on disk. Images are attached to the message, not read by the model.
      const args = [
        'exec',
        '-',
        '--json',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        ...CODEX_TOOLS_OFF,
        ...CODEX_SETTINGS_OFF
      ]
      if (model && model !== 'default') args.push('--model', model)
      if (vision) {
        for (const p of vision.paths) args.push('-i', p)
      }
      // The answer is the last message; any item that is not a message is the model acting.
      let answer = ''
      await spawnWithStdin('codex', args, fullPrompt, 90_000, workdir.dir, (line) => {
        const item = parseCliEvent(line)?.item as { type?: string; text?: string } | undefined
        if (!item || item.type === 'reasoning' || item.type === 'error') return undefined
        if (item.type !== 'agent_message') return toolUseStopped(item.type)
        answer = item.text || answer
        return undefined
      })
      if (!answer.trim()) throw new Error('Codex CLI returned no answer.')
      const cleaned = stripThinkingTags(answer)
      if (wantStream && cleaned) onToken(cleaned, cleaned)
      return {
        text: cleaned,
        providerLabel: `Codex CLI${model !== 'default' ? ` (${model})` : ''} · Subscription`
      }
    } finally {
      vision?.cleanup()
      workdir.cleanup()
    }
  }

  if (settings.provider === 'antigravity-cli') {
    const model = validateCliModel(settings.antigravityCliModel, 'default')
    const vision = req.images?.length ? writeTempVisionImages(req.images) : null
    const workdir = createIsolatedCliWorkdir()
    try {
      // The run uses its own agent with no tools, and session-only settings that deny every
      // kind of action whatever the person's own Antigravity rules allow. Antigravity can only
      // look at an image by reading it from disk, so when the email has images the agent gets
      // the file-read tool alone, and the check below lets it open those image files only.
      const agentDir = join(workdir.dir, '.agents', 'agents')
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(
        join(agentDir, 'everybox-mail.md'),
        [
          '---',
          'name: everybox-mail',
          'description: Answers from the text and images it is given.',
          vision ? 'tools:\n  - read_file' : 'tools: []',
          'mainAgent: true',
          'subagent: false',
          'commandExecutionPolicy: off',
          '---',
          '',
          'Answer only from the message you are given.',
          ''
        ].join('\n'),
        'utf8'
      )
      const sessionSettings = join(workdir.dir, 'session-settings.json')
      writeFileSync(
        sessionSettings,
        JSON.stringify({
          agentMode: '',
          toolPermission: vision ? 'request-review' : 'strict',
          allowNonWorkspaceAccess: false,
          permissions: {
            deny: [
              ...(vision ? [] : ['read_file(*)']),
              'write_file(*)',
              'read_url(*)',
              'execute_url(*)',
              'command(*)',
              'unsandboxed(*)',
              'mcp(*)'
            ]
          }
        }),
        'utf8'
      )
      const imageNote = vision
        ? `\n\nEmbedded email images saved locally (inspect these image files directly before responding):\n${vision.paths.map((p) => `- ${p}`).join('\n')}`
        : ''
      const fullPrompt = `${system}\n\n---\n\n${req.prompt}${imageNote}`
      // The prompt travels on stdin as one event, never as a command-line argument.
      const args = [
        '--agent',
        'everybox-mail',
        '--disable-slash-commands',
        '--settings',
        sessionSettings,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json'
      ]
      if (model && model !== 'default') args.push('--model', model)
      if (vision) args.push('--add-dir', vision.dir)
      const imagePaths = (vision?.paths || []).map((p) => p.replace(/\\/g, '/').toLowerCase())
      let answer = ''
      await spawnWithStdin(
        'agy',
        args,
        `${JSON.stringify({ event: 'user', message: { content: fullPrompt } })}\n`,
        90_000,
        workdir.dir,
        (line) => {
          const event = parseCliEvent(line)
          const result = event?.result as { status?: string; response?: string } | undefined
          if (result?.status === 'SUCCESS') answer = result.response || ''
          const step = event?.step_update as
            | { step_type?: string; tool_name?: string; tool_info?: { parameters?: { Path?: unknown } } }
            | undefined
          // A step is the person's message, the model's text or a checkpoint; anything else
          // is the model acting, and the only act allowed is opening one of the email's images.
          if (!step || ['user_input', 'agent_response', 'checkpoint'].includes(step.step_type || '')) return undefined
          const opened = String(step.tool_info?.parameters?.Path ?? '').replace(/\\/g, '/').toLowerCase()
          if (step.step_type === 'tool' && step.tool_name === 'read_file' && imagePaths.includes(opened)) return undefined
          return toolUseStopped(step.tool_name || step.step_type)
        }
      )
      if (!answer.trim()) throw new Error('Antigravity CLI returned no answer.')
      const cleaned = stripThinkingTags(answer)
      if (wantStream && cleaned) onToken(cleaned, cleaned)
      return {
        text: cleaned,
        providerLabel: `Antigravity CLI${model !== 'default' ? ` (${model})` : ''} · Subscription`
      }
    } finally {
      vision?.cleanup()
      workdir.cleanup()
    }
  }

  if (settings.provider === 'grok') {
    const key = secrets.get('ai_key:grok')
    if (!key) {
      throw new AIProviderError('Grok (xAI) API key not set in Settings › AI Providers.', {
        category: 'permanent',
        provider: 'grok'
      })
    }
    const model = settings.grokModel || 'grok-3-mini'
    const res = await fetchWithRetry(
      () =>
        fetch('https://api.x.ai/v1/chat/completions', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`
          },
          body: JSON.stringify({
            model,
            max_tokens: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
            stream: wantStream ? true : undefined,
            response_format: req.jsonMode ? { type: 'json_object' } : undefined,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: buildOpenAiUserContent(req.prompt, req.images) }
            ]
          }),
          signal: combineAbortSignals(60_000, effectiveSignal)
        }),
      { provider: 'grok', label: 'Grok (xAI) API', signal: effectiveSignal }
    )
    const text = wantStream
      ? await readOpenAiSseStream(res, onToken)
      : stripThinkingTags(((await res.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content || '')
    return {
      text,
      providerLabel: `Grok (${model})`
    }
  }

  if (settings.provider === 'anthropic') {
    const key = secrets.get('ai_key:anthropic')
    if (!key) {
      throw new AIProviderError('Anthropic API key not set in Settings > AI.', {
        category: 'permanent',
        provider: 'anthropic'
      })
    }
    const anthropicContent = req.images?.length
      ? [
          ...req.images.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
          })),
          { type: 'text', text: req.prompt }
        ]
      : req.prompt
    const model = currentAnthropicModel(settings.anthropicModel || ANTHROPIC_DEFAULT_MODEL)
    const request = buildAnthropicRequest({
      apiKey: key,
      model,
      answerTokens: req.maxTokens || 1200,
      system,
      content: anthropicContent,
      stream: wantStream
    })
    const res = await fetchWithRetry(
      () =>
        fetch(ANTHROPIC_MESSAGES_URL, {
          method: 'POST',
          redirect: 'manual',
          ...request,
          signal: combineAbortSignals(60_000, effectiveSignal)
        }),
      { provider: 'anthropic', label: 'Anthropic API', signal: effectiveSignal }
    )
    let text: string
    let stopReason: string | undefined
    if (wantStream) {
      ;({ text, stopReason } = await readAnthropicSseStream(res, onToken))
    } else {
      const message = (await res.json()) as { content?: unknown; stop_reason?: string }
      text = anthropicText(message)
      stopReason = message.stop_reason
    }
    const failure = anthropicFailure(stopReason, text)
    if (failure) {
      throw new AIProviderError(failure.message, {
        category: failure.retryable ? 'transient' : 'permanent',
        provider: 'anthropic'
      })
    }
    return {
      text,
      providerLabel: `Claude (${model})`
    }
  }

  if (settings.provider === 'gemini') {
    const key = secrets.get('ai_key:gemini')
    if (!key) {
      throw new AIProviderError('Gemini API key not set in Settings > AI.', {
        category: 'permanent',
        provider: 'gemini'
      })
    }
    const rawModel = (settings.geminiModel || 'gemini-2.5-flash').trim()
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(rawModel)) {
      throw new AIProviderError('Invalid Gemini model identifier.', {
        category: 'permanent',
        provider: 'gemini'
      })
    }
    const model = rawModel
    const geminiParts = req.images?.length
      ? [
          ...req.images.map((img) => ({
            inline_data: { mime_type: img.mimeType, data: img.base64 }
          })),
          { text: req.prompt }
        ]
      : [{ text: req.prompt }]
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS
    }
    if (req.jsonMode) generationConfig.responseMimeType = 'application/json'
    const geminiEndpoint = wantStream
      ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    const res = await fetchWithRetry(
      () =>
        fetch(geminiEndpoint, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: geminiParts }],
            generationConfig
          }),
          signal: combineAbortSignals(60_000, effectiveSignal)
        }),
      { provider: 'gemini', label: 'Gemini API', signal: effectiveSignal }
    )
    const text = wantStream
      ? await readGeminiSseStream(res, onToken)
      : stripThinkingTags(
          ((await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }).candidates?.[0]?.content?.parts?.[0]?.text || ''
        )
    return {
      text,
      providerLabel: `Gemini (${model})`
    }
  }

  // Settings come from the page, so a name this list does not know must not end at a cloud service
  if (settings.provider !== 'openai') {
    throw new AIProviderError('Unknown AI provider. Open Settings › AI Providers and choose one.', { category: 'permanent' })
  }

  const key = secrets.get('ai_key:openai')
  if (!key) {
    throw new AIProviderError('OpenAI API key not set in Settings > AI.', {
      category: 'permanent',
      provider: 'openai'
    })
  }
  const openAiModel = settings.openaiModel || 'gpt-4.1-mini'
  const res = await fetchWithRetry(
    () =>
      fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`
        },
        body: JSON.stringify({
          model: openAiModel,
          max_completion_tokens: req.maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
          stream: wantStream ? true : undefined,
          response_format: req.jsonMode ? { type: 'json_object' } : undefined,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: buildOpenAiUserContent(req.prompt, req.images) }
          ]
        }),
        signal: combineAbortSignals(60_000, effectiveSignal)
      }),
    { provider: 'openai', label: 'OpenAI API', signal: effectiveSignal }
  )
  const text = wantStream
    ? await readOpenAiSseStream(res, onToken)
    : stripThinkingTags(((await res.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content || '')
  return {
    text,
    providerLabel: `OpenAI (${openAiModel})`
  }
}

export function extractJsonBlock<T>(raw: string): T | null {
  const cleaned = stripThinkingTags(raw)
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // The first fenced block, or else everything from the first brace to the last
    const fence = cleaned.indexOf('```')
    const fenceEnd = fence < 0 ? -1 : cleaned.indexOf('```', fence + 3)
    const block =
      fenceEnd > 0
        ? cleaned.slice(fence + 3, fenceEnd).replace(/^json/i, '')
        : cleaned.slice(Math.max(0, cleaned.indexOf('{')), cleaned.lastIndexOf('}') + 1)
    try {
      return JSON.parse(block) as T
    } catch {
      return null
    }
  }
}
