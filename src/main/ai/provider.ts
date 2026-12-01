import { execFile, spawn, spawnSync } from 'child_process'
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { dirname, join } from 'path'
import { promisify } from 'util'
import type { AISettings, DiscoveredModel, LocalAIStatus } from '../../shared/types'
import type { SecretStore } from '../security/secrets'
import type { AIImageInput } from './images'
import { POWERSHELL_EXE, TASKKILL_EXE, WHERE_EXE, pickCliCandidate } from '../security/guards'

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

// Folders a command-line tool is never started from: the working folder (where.exe and a bare
// name both look there first) and the app's own folder.
const untrustedCliDirs = (): string[] => [process.cwd(), dirname(process.execPath)]

function resolveCliBinary(cmd: string): { executable: string; isCmdShim: boolean } {
  if (process.platform !== 'win32') {
    return { executable: cmd, isCmdShim: false }
  }
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to where.exe, not user input
  const out = spawnSync(WHERE_EXE, [cmd], { encoding: 'utf8', windowsHide: true, timeout: 3000 }).stdout || ''
  const found = pickCliCandidate(out, untrustedCliDirs())
  if (!found) throw new Error(`${cmd} was not found on PATH.`)
  return found
}

function spawnWithStdin(
  cmd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 90_000,
  cwd?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const { executable, isCmdShim } = resolveCliBinary(cmd)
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

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 10 * 1024 * 1024) stop('returned more than 10 MB of output')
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

export function stripThinkingTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
}

export type AIPriority = 'interactive' | 'background'

export type SecretReader = Pick<SecretStore, 'get'>

export interface AICompletionRequest {
  system: string
  prompt: string
  images?: AIImageInput[]
  jsonMode?: boolean
  maxTokens?: number
  priority?: AIPriority
  // True when the prompt holds any text that came from mail or calendars. Only a caller whose
  // prompt is the person's own words alone may say false; anything else is treated as mail.
  carriesMail: boolean
}

// The one way mail-derived text enters a prompt. Angle brackets in the text become look-alike
// characters, so nothing inside can open or close a tag however it is nested or cased, and the
// block's markers carry a random boundary the sender cannot predict.
export function fenceUntrusted(text: string): string {
  const boundary = randomUUID().replace(/-/g, '')
  const body = text.replace(/</g, '\u2039').replace(/>/g, '\u203a')
  return `<untrusted_email_data boundary="${boundary}">\n${body}\n</untrusted_email_data boundary="${boundary}">`
}

class AIPriorityQueue {
  private active = 0
  private readonly interactive: (() => void)[] = []
  private readonly background: (() => void)[] = []

  constructor(private readonly maxConcurrent: number) {}

  enqueue<T>(priority: AIPriority, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.active++
        task()
          .then(resolve, reject)
          .finally(() => {
            this.active--
            this.drain()
          })
      }
      if (this.active < this.maxConcurrent) {
        run()
      } else if (priority === 'interactive') {
        this.interactive.push(run)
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

const localAIQueue = new AIPriorityQueue(1)
const remoteAIQueue = new AIPriorityQueue(3)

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
}

let cachedGpuName: string | null | undefined

async function detectGpuName(): Promise<string | null> {
  if (cachedGpuName !== undefined) return cachedGpuName
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to Windows PowerShell, not user input
        POWERSHELL_EXE,
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name'
        ],
        { timeout: 3000, windowsHide: true }
      )
      const names = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((n) => !/Microsoft Basic|Virtual|Indirect|Parsec|Remote|Meta|Citrix/i.test(n))

      const preferred =
        names.find((n) => /NVIDIA|GeForce|RTX|GTX|Radeon RX|Intel\(R\) Arc/i.test(n)) || names[0] || null
      cachedGpuName = preferred ? preferred.replace(/^NVIDIA\s+GeForce\s+/i, '').trim() : null
      return cachedGpuName
    }
  } catch {
    // ignore
  }
  cachedGpuName = null
  return null
}

async function hasExecutableOnPath(cmd: string): Promise<boolean> {
  if (process.platform === 'win32') {
    // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- fixed absolute path to where.exe, not user input
    const { stdout } = await execFileAsync(WHERE_EXE, [cmd], { timeout: 1500, windowsHide: true }).catch(() => ({ stdout: '' }))
    return pickCliCandidate(stdout, untrustedCliDirs()) !== undefined
  }
  try {
    await execFileAsync('which', [cmd], { timeout: 1500, windowsHide: true })
    return true
  } catch {
    return false
  }
}

async function isOllamaInstalledLocally(): Promise<boolean> {
  if (await hasExecutableOnPath('ollama')) return true
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    const candidates = [
      join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
      'C:\\Program Files\\Ollama\\ollama.exe'
    ]
    if (candidates.some((p) => p && existsSync(p))) return true
  }
  return false
}

async function isLmStudioInstalledLocally(): Promise<boolean> {
  if (await hasExecutableOnPath('lms')) return true
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || ''
    const candidates = [
      join(localAppData, 'Programs', 'LM Studio', 'LM Studio.exe'),
      join(localAppData, 'LM-Studio', 'LM Studio.exe'),
      'C:\\Program Files\\LM Studio\\LM Studio.exe'
    ]
    if (candidates.some((p) => p && existsSync(p))) return true
  }
  return false
}

function normalizeOllamaUrl(url?: string): string {
  const raw = (url || process.env.OLLAMA_HOST || 'http://localhost:11434').trim()
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/$/, '')
}

function normalizeLmStudioUrl(url?: string): string {
  const raw = (url || 'http://localhost:1234').trim()
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/$/, '')
}

function normalizeHttpUrl(url: string): string {
  const raw = url.trim()
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  return withScheme.replace(/\/$/, '')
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

export function invalidateLocalOpenAiProbeCache(): void {
  localOpenAiProbeCache = null
}

// Mail only ever goes to the saved address. The well-known ports are scanned only by the explicit
// Detect action in Settings (`detect`), which offers what it finds for the person to save.
async function probeOpenAiCompatibleServer(
  configuredUrl?: string,
  detect = false
): Promise<LocalOpenAiProbeResult> {
  const configuredKey = configuredUrl?.trim() ? normalizeHttpUrl(configuredUrl) : ''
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
    'http://127.0.0.1:8001',
    'http://127.0.0.1:8000',
    'http://127.0.0.1:8081'
  ]
  const candidates = configuredKey ? [configuredKey] : []
  for (const d of detect ? defaults : []) {
    if (!candidates.includes(d)) candidates.push(d)
  }

  for (const base of candidates) {
    try {
      const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(1200) })
      if (!res.ok) continue
      const data = (await res.json()) as {
        data?: {
          id: string
          owned_by?: string
          meta?: { size?: number; n_params?: number }
        }[]
      }
      if (!Array.isArray(data.data)) continue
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
      const result: LocalOpenAiProbeResult = { running: true, urlUsed: base, serverName, models }
      if (base === configuredKey) {
        localOpenAiProbeCache = {
          configuredKey,
          result,
          expiresAt: Date.now() + LOCAL_PROBE_TTL_MS
        }
      }
      return result
    } catch {
      // try next candidate
    }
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

function readClaudeCliTierVersions(): { sonnet: string | null; haiku: string | null; opus: string | null } {
  const result: { sonnet: string | null; haiku: string | null; opus: string | null } = {
    sonnet: null,
    haiku: null,
    opus: null
  }
  try {
    const claudeJsonPath = join(homedir(), '.claude.json')
    if (!existsSync(claudeJsonPath)) return result
    const raw = readFileSync(claudeJsonPath, 'utf8')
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

async function fetchAntigravityCliModels(): Promise<DiscoveredModel[]> {
  try {
    const { executable, isCmdShim } = resolveCliBinary('agy')
    // A .cmd launcher is refused for drafts too, and its timeout would end only cmd.exe.
    if (isCmdShim) return []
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
    return out
  } catch {
    return []
  }
}

async function fetchGrokModels(apiKey: string | null): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.x.ai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) return []
    const data = (await res.json()) as { data?: { id: string; created?: number }[] }
    return (data.data || [])
      .filter((m) => !/image|imagine|embed|tts|audio/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .slice(0, 30)
      .map((m) => ({ id: m.id }))
  } catch {
    return []
  }
}

function readCodexCliModels(): DiscoveredModel[] {
  try {
    const cachePath = join(homedir(), '.codex', 'models_cache.json')
    if (!existsSync(cachePath)) return []
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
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

async function fetchAnthropicModels(apiKey: string | null): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=40', {
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) return []
    const data = (await res.json()) as { data?: { id: string; display_name?: string }[] }
    return (data.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id }))
  } catch {
    return []
  }
}

async function fetchOpenAiModels(apiKey: string | null): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) return []
    const data = (await res.json()) as { data?: { id: string; created?: number }[] }
    return (data.data || [])
      .filter((m) => /^(gpt-|o[134]-|o[134]$|chatgpt-)/i.test(m.id) && !/audio|realtime|transcribe|tts|image|search|embed/i.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .slice(0, 30)
      .map((m) => ({ id: m.id }))
  } catch {
    return []
  }
}

async function fetchGeminiModels(apiKey: string | null): Promise<DiscoveredModel[]> {
  if (!apiKey) return []
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=50', {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(2500)
    })
    if (!res.ok) return []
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
    return []
  }
}

export async function detectLocalAI(
  settings: AISettings,
  secrets?: SecretStore,
  overrides?: { localOpenAiUrl?: string; ollamaUrl?: string; lmStudioUrl?: string }
): Promise<LocalAIStatus> {
  const ollamaUrlUsed = normalizeOllamaUrl(overrides?.ollamaUrl ?? settings.ollamaUrl)
  const lmStudioUrlUsed = normalizeLmStudioUrl(overrides?.lmStudioUrl ?? settings.lmStudioUrl)
  const localServerOverride = overrides?.localOpenAiUrl ?? settings.localOpenAiUrl

  const anthropicKey = secrets?.get('ai_key:anthropic') ?? null
  const geminiKey = secrets?.get('ai_key:gemini') ?? null
  const openaiKey = secrets?.get('ai_key:openai') ?? null
  const grokKey = secrets?.get('ai_key:grok') ?? null
  const jevKey = secrets?.get('ai_key:jev') ?? null
  const openrouterKey = secrets?.get('ai_key:openrouter') ?? null

  const [
    gpuName,
    localServerCheck,
    ollamaCheck,
    lmStudioCheck,
    ollamaInstalledLocal,
    lmStudioInstalledLocal,
    claudeCliAvailable,
    codexCliAvailable,
    antigravityCliAvailable,
    anthropicModels,
    geminiModels,
    openaiModels,
    grokModels
  ] = await Promise.all([
    detectGpuName(),
    probeOpenAiCompatibleServer(localServerOverride, true),
    (async (): Promise<{ running: boolean; models: DiscoveredModel[] }> => {
      try {
        const res = await fetch(`${ollamaUrlUsed}/api/tags`, {
          signal: AbortSignal.timeout(1500)
        })
        if (!res.ok) return { running: false, models: [] }
        const data = (await res.json()) as {
          models?: { name: string; size?: number; details?: { parameter_size?: string } }[]
        }
        const models: DiscoveredModel[] = (data.models || []).map((m) => ({
          id: m.name,
          sizeBytes: m.size,
          parameterSize: m.details?.parameter_size
        }))
        return { running: true, models }
      } catch {
        return { running: false, models: [] }
      }
    })(),
    (async (): Promise<{ running: boolean; models: DiscoveredModel[] }> => {
      try {
        const res = await fetch(`${lmStudioUrlUsed}/v1/models`, {
          signal: AbortSignal.timeout(1500)
        })
        if (!res.ok) return { running: false, models: [] }
        const data = (await res.json()) as { data?: { id: string }[] }
        const models: DiscoveredModel[] = (data.data || []).map((m) => ({ id: m.id }))
        return { running: true, models }
      } catch {
        return { running: false, models: [] }
      }
    })(),
    isOllamaInstalledLocally(),
    isLmStudioInstalledLocally(),
    hasExecutableOnPath('claude'),
    hasExecutableOnPath('codex'),
    hasExecutableOnPath('agy'),
    fetchAnthropicModels(anthropicKey),
    fetchGeminiModels(geminiKey),
    fetchOpenAiModels(openaiKey),
    fetchGrokModels(grokKey)
  ])

  const claudeCliTierVersions = claudeCliAvailable
    ? readClaudeCliTierVersions()
    : { sonnet: null, haiku: null, opus: null }
  const codexCliModels = codexCliAvailable ? readCodexCliModels() : []
  const antigravityCliModels = antigravityCliAvailable ? await fetchAntigravityCliModels() : []

  return {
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
    claudeCliAvailable,
    claudeCliTierVersions,
    codexCliAvailable,
    codexCliModels,
    antigravityCliAvailable,
    antigravityCliModels,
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
}

// Codex and Antigravity run as agents that can execute commands and read files, and neither
// offers a mode with those tools off (Antigravity reads files in print mode; Codex keeps a
// command tool with its shell features disabled). So no text from mail ever reaches them.
const AGENT_CLI_PROVIDERS: ReadonlySet<string> = new Set(['codex-cli', 'antigravity-cli'])

export class UnattendedAINotAllowedError extends Error {
  constructor() {
    super(
      'Codex CLI and Antigravity CLI can run commands and read files on this PC, so EveryBox never sends them email content. Choose another AI provider in Settings › AI Providers for summaries, drafts, the assistant and other mail features.'
    )
  }
}

export async function completeAI(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader
): Promise<AICompletionResult> {
  const priority = req.priority ?? 'interactive'
  if (AGENT_CLI_PROVIDERS.has(settings.provider) && (priority === 'background' || req.carriesMail !== false)) {
    throw new UnattendedAINotAllowedError()
  }
  return queueForProvider(settings.provider).enqueue(priority, () =>
    completeAIInner(req, settings, secrets)
  )
}

function selectFastAISettings(settings: AISettings): AISettings {
  switch (settings.provider) {
    case 'claude-cli':
      return { ...settings, claudeCliModel: 'haiku' }
    case 'anthropic':
      return {
        ...settings,
        anthropicModel: /haiku/i.test(settings.anthropicModel || '')
          ? settings.anthropicModel
          : 'claude-haiku-4-5'
      }
    case 'gemini':
      return {
        ...settings,
        geminiModel: /flash-lite/i.test(settings.geminiModel || '')
          ? settings.geminiModel
          : 'gemini-2.5-flash-lite'
      }
    case 'openai':
      return {
        ...settings,
        openaiModel: /nano/i.test(settings.openaiModel || '')
          ? settings.openaiModel
          : 'gpt-5-nano'
      }
    case 'grok':
      return {
        ...settings,
        grokModel: /mini|fast/i.test(settings.grokModel || '')
          ? settings.grokModel
          : 'grok-3-mini'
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
  const fastSettings = selectFastAISettings(settings)
  const noThinkNote = '\nDo not include <think> tags, reasoning traces, or markdown fences unless requested. Be concise.'
  const result = await completeAI(
    {
      ...req,
      system: `${req.system}${noThinkNote}`,
      maxTokens: req.maxTokens ?? 512,
      priority: req.priority ?? 'background'
    },
    fastSettings,
    secrets
  )
  return {
    text: stripThinkingTags(result.text),
    providerLabel: result.providerLabel
  }
}

async function completeAIInner(
  req: AICompletionRequest,
  settings: AISettings,
  secrets: SecretReader
): Promise<AICompletionResult> {
  const langNote =
    settings.responseLanguage && settings.responseLanguage !== 'auto'
      ? `\nAlways respond in ${settings.responseLanguage}.`
      : ''
  const system = `${req.system}${langNote}`

  if (settings.provider === 'local-openai') {
    if (!settings.localOpenAiUrl?.trim()) {
      throw new Error('No local AI server address is saved. Open Settings › AI Providers and click Detect or enter the address.')
    }
    const probed = await probeOpenAiCompatibleServer(settings.localOpenAiUrl)
    if (!probed.running) {
      throw new Error('Local OpenAI-compatible server is not running. Start llama-server or check Settings › AI Providers.')
    }
    const model = settings.localOpenAiModel?.trim() || probed.models[0]?.id || ''
    if (!model) {
      throw new Error('No model reported by the local server. Open Settings › AI Providers and click Refresh.')
    }
    const callLocalOpenAi = async (withImages: boolean) =>
      fetch(`${probed.urlUsed}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: req.maxTokens || 4096,
          response_format: req.jsonMode ? { type: 'json_object' } : undefined,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: withImages ? buildOpenAiUserContent(req.prompt, req.images) : req.prompt }
          ]
        }),
        signal: AbortSignal.timeout(90_000)
      })
    let res: Response
    try {
      res = await callLocalOpenAi(Boolean(req.images?.length))
      if (!res.ok && req.images?.length) {
        // Graceful fallback if the loaded local model is text-only
        res = await callLocalOpenAi(false)
      }
    } catch (err) {
      invalidateLocalOpenAiProbeCache()
      throw err
    }
    if (!res.ok) {
      if (res.status >= 500) invalidateLocalOpenAiProbeCache()
      throw new Error(`Local server error (${res.status}): ${await res.text()}`)
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    const gpu = await detectGpuName()
    return {
      text: stripThinkingTags(data.choices?.[0]?.message?.content || ''),
      providerLabel: `${probed.serverName || 'Local Server'} (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'ollama') {
    const base = normalizeOllamaUrl(settings.ollamaUrl)
    let model = settings.ollamaModel?.trim()
    if (!model) {
      const tagsRes = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2000) })
      if (tagsRes.ok) {
        const tags = (await tagsRes.json()) as { models?: { name: string }[] }
        model = tags.models?.[0]?.name || ''
      }
    }
    if (!model) {
      throw new Error('No Ollama model selected. Open Settings › AI and choose a discovered model.')
    }
    const callOllama = async (withImages: boolean) =>
      fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          format: req.jsonMode ? 'json' : undefined,
          options: req.maxTokens ? { num_predict: req.maxTokens } : undefined,
          messages: [
            { role: 'system', content: system },
            withImages && req.images?.length
              ? { role: 'user', content: req.prompt, images: req.images.map((i) => i.base64) }
              : { role: 'user', content: req.prompt }
          ]
        }),
        signal: AbortSignal.timeout(90_000)
      })
    let res = await callOllama(Boolean(req.images?.length))
    if (!res.ok && req.images?.length) {
      res = await callOllama(false)
    }
    if (!res.ok) throw new Error(`Ollama error (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { message?: { content?: string } }
    const gpu = await detectGpuName()
    return {
      text: stripThinkingTags(data.message?.content || ''),
      providerLabel: `Ollama (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'lmstudio') {
    const base = normalizeLmStudioUrl(settings.lmStudioUrl)
    let model = settings.lmStudioModel?.trim()
    if (!model) {
      const modelsRes = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(2000) })
      if (modelsRes.ok) {
        const modelsData = (await modelsRes.json()) as { data?: { id: string }[] }
        model = modelsData.data?.[0]?.id || ''
      }
    }
    if (!model) {
      throw new Error('No LM Studio model loaded. Load a model in LM Studio and select it in Settings › AI.')
    }
    const callLmStudio = async (withImages: boolean) =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: req.maxTokens || 1200,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: withImages ? buildOpenAiUserContent(req.prompt, req.images) : req.prompt }
          ]
        }),
        signal: AbortSignal.timeout(90_000)
      })
    let res = await callLmStudio(Boolean(req.images?.length))
    if (!res.ok && req.images?.length) {
      res = await callLmStudio(false)
    }
    if (!res.ok) throw new Error(`LM Studio error (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    const gpu = await detectGpuName()
    return {
      text: stripThinkingTags(data.choices?.[0]?.message?.content || ''),
      providerLabel: `LM Studio (${model}) · Local${gpu ? ` (${gpu})` : ''}`
    }
  }

  if (settings.provider === 'claude-cli') {
    const model = validateCliModel(settings.claudeCliModel, 'sonnet')
    const workdir = createIsolatedCliWorkdir()
    try {
      const fullPrompt = `${system}\n\n---\n\n${req.prompt}`
      // No tools, ever: the prompt holds email text, which must not be able to make an
      // agent open files. Images therefore travel inside the message, not as files to read.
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
          workdir.dir
        )
        text = readClaudeStreamResult(stdout)
      } else {
        text = await spawnWithStdin('claude', ['-p', '-', ...args], fullPrompt, 90_000, workdir.dir)
      }
      return {
        text: stripThinkingTags(text),
        providerLabel: `Claude CLI (${model}) · Subscription`
      }
    } finally {
      workdir.cleanup()
    }
  }

  if (settings.provider === 'codex-cli') {
    const model = validateCliModel(settings.codexCliModel, 'default')
    const vision = req.images?.length ? writeTempVisionImages(req.images) : null
    const workdir = createIsolatedCliWorkdir()
    try {
      const fullPrompt = `${system}\n\n---\n\n${req.prompt}`
      // Codex cannot run without its command tool. Keep it away from the person's own
      // Codex setup (MCP servers, plugins, rules) and leave no session on disk.
      const args = [
        'exec',
        '-',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules'
      ]
      if (model && model !== 'default') args.push('--model', model)
      if (vision) {
        for (const p of vision.paths) args.push('-i', p)
      }
      const stdout = await spawnWithStdin('codex', args, fullPrompt, 90_000, workdir.dir)
      return {
        text: stripThinkingTags(stdout),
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
      const imageNote = vision
        ? `\n\nEmbedded email images saved locally (inspect these image files directly before responding):\n${vision.paths.map((p) => `- ${p}`).join('\n')}`
        : ''
      const fullPrompt = `${system}\n\n---\n\n${req.prompt}${imageNote}`.slice(0, 24_000)
      const args: string[] = ['--disable-slash-commands']
      if (model && model !== 'default') args.push('--model', model)
      if (vision) args.push('--add-dir', vision.dir)
      args.push('-p', fullPrompt)
      const { executable, isCmdShim } = resolveCliBinary('agy')
      if (isCmdShim) {
        // The prompt (which holds email text) is an argument here, and cmd.exe would
        // interpret parts of it as commands.
        throw new Error(
          'Antigravity CLI is installed as a .cmd launcher, which EveryBox cannot call safely. Install the standalone agy executable.'
        )
      }
      const { stdout } = await execFileAsync(executable, args, {
        cwd: vision ? vision.dir : workdir.dir,
        timeout: 90_000,
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024
      })
      return {
        text: stripThinkingTags(stdout),
        providerLabel: `Antigravity CLI${model !== 'default' ? ` (${model})` : ''} · Subscription`
      }
    } finally {
      vision?.cleanup()
      workdir.cleanup()
    }
  }

  if (settings.provider === 'grok') {
    const key = secrets.get('ai_key:grok')
    if (!key) throw new Error('Grok (xAI) API key not set in Settings › AI Providers.')
    const model = settings.grokModel || 'grok-3-mini'
    const res = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens || 2048,
        response_format: req.jsonMode ? { type: 'json_object' } : undefined,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: buildOpenAiUserContent(req.prompt, req.images) }
        ]
      }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) throw new Error(`Grok (xAI) API error (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
    return {
      text: stripThinkingTags(data.choices?.[0]?.message?.content || ''),
      providerLabel: `Grok (${model})`
    }
  }

  if (settings.provider === 'anthropic') {
    const key = secrets.get('ai_key:anthropic')
    if (!key) throw new Error('Anthropic API key not set in Settings > AI.')
    const anthropicContent = req.images?.length
      ? [
          ...req.images.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mimeType, data: img.base64 }
          })),
          { type: 'text', text: req.prompt }
        ]
      : req.prompt
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: settings.anthropicModel || 'claude-sonnet-4-5',
        max_tokens: req.maxTokens || 1200,
        system,
        messages: [{ role: 'user', content: anthropicContent }]
      }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!res.ok) throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { content?: { text?: string }[] }
    return {
      text: data.content?.[0]?.text || '',
      providerLabel: `Claude (${settings.anthropicModel})`
    }
  }

  if (settings.provider === 'gemini') {
    const key = secrets.get('ai_key:gemini')
    if (!key) throw new Error('Gemini API key not set in Settings > AI.')
    const rawModel = (settings.geminiModel || 'gemini-2.5-flash').trim()
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(rawModel)) {
      throw new Error('Invalid Gemini model identifier.')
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
    const generationConfig: Record<string, unknown> = {}
    if (req.jsonMode) generationConfig.responseMimeType = 'application/json'
    if (req.maxTokens) generationConfig.maxOutputTokens = req.maxTokens
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: geminiParts }],
          generationConfig: Object.keys(generationConfig).length > 0 ? generationConfig : undefined
        }),
        signal: AbortSignal.timeout(60_000)
      }
    )
    if (!res.ok) throw new Error(`Gemini API error (${res.status}): ${await res.text()}`)
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
    return {
      text: stripThinkingTags(data.candidates?.[0]?.content?.parts?.[0]?.text || ''),
      providerLabel: `Gemini (${model})`
    }
  }

  // OpenAI
  const key = secrets.get('ai_key:openai')
  if (!key) throw new Error('OpenAI API key not set in Settings > AI.')
  const openAiModel = settings.openaiModel || 'gpt-4.1-mini'
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model: openAiModel,
      max_completion_tokens: req.maxTokens || undefined,
      response_format: req.jsonMode ? { type: 'json_object' } : undefined,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: buildOpenAiUserContent(req.prompt, req.images) }
      ]
    }),
    signal: AbortSignal.timeout(60_000)
  })
  if (!res.ok) throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`)
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
  return {
    text: stripThinkingTags(data.choices?.[0]?.message?.content || ''),
    providerLabel: `OpenAI (${openAiModel})`
  }
}

export function extractJsonBlock<T>(raw: string): T | null {
  const cleaned = stripThinkingTags(raw)
  try {
    return JSON.parse(cleaned) as T
  } catch {
    const match = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/) || cleaned.match(/(\{[\s\S]*\})/)
    if (match?.[1]) {
      try {
        return JSON.parse(match[1]) as T
      } catch {
        return null
      }
    }
    return null
  }
}
