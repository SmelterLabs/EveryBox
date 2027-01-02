import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve, win32 } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AISettings } from '../src/shared/types'

const execCalls = vi.hoisted(() => [] as { cmd: string; args: string[] }[])
const execBehavior = vi.hoisted(() => ({
  regStdout:
    '\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0001\r\n' +
    '    DriverDesc    REG_SZ    Microsoft Basic Display Adapter\r\n\r\n' +
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0002\r\n' +
    '    DriverDesc    REG_SZ    NVIDIA GeForce RTX 4070\r\n',
  agyStdout: 'gemini-2.5-pro\tGemini 2.5 Pro\n',
  agyError: null as Error | null
}))

vi.mock('child_process', () => ({
  execFile: (
    cmd: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out: { stdout: string; stderr: string }) => void
  ) => {
    execCalls.push({ cmd, args })
    const lower = cmd.toLowerCase()
    if (lower.endsWith('reg.exe')) {
      cb(null, { stdout: execBehavior.regStdout, stderr: '' })
      return
    }
    if (lower.endsWith('agy.exe') || lower.endsWith('agy')) {
      if (execBehavior.agyError) {
        cb(execBehavior.agyError, { stdout: '', stderr: execBehavior.agyError.message })
      } else {
        cb(null, { stdout: execBehavior.agyStdout, stderr: '' })
      }
      return
    }
    cb(new Error(`Unexpected execFile in test: ${cmd}`), { stdout: '', stderr: '' })
  },
  spawn: () => {
    throw new Error('spawn should not be called during detectLocalAI')
  }
}))

import {
  detectLocalAI,
  invalidateLocalAIDetectionCache,
  invalidateLocalOpenAiProbeCache,
  lookupCliOnPath,
  parseWindowsGpuDriverDesc,
  resetCliPathScanCache,
  resetGpuNameCache
} from '../src/main/ai/provider'

const baseSettings = (overrides: Partial<AISettings> = {}): AISettings =>
  ({
    provider: 'unconfigured',
    localOpenAiUrl: '',
    localOpenAiModel: '',
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: '',
    lmStudioUrl: 'http://localhost:1234',
    lmStudioModel: '',
    anthropicModel: '',
    geminiModel: '',
    openaiModel: '',
    grokModel: '',
    responseLanguage: 'auto',
    ...overrides
  }) as AISettings

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  execCalls.length = 0
  execBehavior.agyError = null
  execBehavior.agyStdout = 'gemini-2.5-pro\tGemini 2.5 Pro\n'
  invalidateLocalOpenAiProbeCache()
  invalidateLocalAIDetectionCache()
  resetCliPathScanCache()
  resetGpuNameCache()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('parseWindowsGpuDriverDesc', () => {
  it('excludes virtual/basic adapters and prefers NVIDIA/Radeon/Arc discrete GPUs', () => {
    const sample = [
      'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0000',
      '    DriverDesc    REG_SZ    Microsoft Basic Display Adapter',
      '    DriverDesc    REG_SZ    Parsec Virtual Display Adapter',
      '    DriverDesc    REG_SZ    Citrix Indirect Display Adapter',
      '    DriverDesc    REG_SZ    Intel(R) UHD Graphics 770',
      '    DriverDesc    REG_SZ    NVIDIA GeForce RTX 4070'
    ].join('\r\n')
    expect(parseWindowsGpuDriverDesc(sample)).toBe('RTX 4070')

    const radeonSample = [
      '    DriverDesc    REG_SZ    Intel(R) UHD Graphics',
      '    DriverDesc    REG_SZ    AMD Radeon RX 7800 XT'
    ].join('\r\n')
    expect(parseWindowsGpuDriverDesc(radeonSample)).toBe('AMD Radeon RX 7800 XT')

    const arcSample = [
      '    DriverDesc    REG_SZ    Meta Virtual Monitor',
      '    DriverDesc    REG_SZ    Intel(R) Arc A770 Graphics'
    ].join('\r\n')
    expect(parseWindowsGpuDriverDesc(arcSample)).toBe('Intel(R) Arc A770 Graphics')
  })

  it('falls back to the first non-virtual adapter or null when only virtual adapters exist', () => {
    const integratedOnly = [
      '    DriverDesc    REG_SZ    Microsoft Basic Display Adapter',
      '    DriverDesc    REG_SZ    Intel(R) Iris(R) Xe Graphics'
    ].join('\r\n')
    expect(parseWindowsGpuDriverDesc(integratedOnly)).toBe('Intel(R) Iris(R) Xe Graphics')

    const virtualOnly = [
      '    DriverDesc    REG_SZ    Microsoft Basic Display Adapter',
      '    DriverDesc    REG_SZ    Remote Desktop Virtual Adapter'
    ].join('\r\n')
    expect(parseWindowsGpuDriverDesc(virtualOnly)).toBeNull()
    expect(parseWindowsGpuDriverDesc('')).toBeNull()
  })
})

describe('lookupCliOnPath security and PATHEXT precedence', () => {
  it('excludes untrusted directories (cwd, execPath dir, and relative ".") even when first on PATH', async () => {
    const root = makeTempDir('everybox-path-sec-')
    const untrustedCwd = join(root, 'cwd')
    const untrustedApp = join(root, 'app')
    const trustedDir = join(root, 'trusted')
    mkdirSync(untrustedCwd, { recursive: true })
    mkdirSync(untrustedApp, { recursive: true })
    mkdirSync(trustedDir, { recursive: true })

    writeFileSync(join(untrustedCwd, 'claude.exe'), '')
    writeFileSync(join(untrustedApp, 'claude.exe'), '')
    writeFileSync(join(trustedDir, 'claude.exe'), '')
    writeFileSync(join(untrustedCwd, 'only-untrusted.exe'), '')

    const envPath = `${untrustedCwd};${untrustedApp};.;"${trustedDir}"`
    const untrustedDirs = [untrustedCwd, untrustedApp, process.cwd()]

    const resolved = await lookupCliOnPath('claude', {
      envPath,
      envPathext: '.COM;.EXE;.BAT;.CMD',
      untrustedDirs,
      platform: 'win32'
    })
    expect(resolved).toEqual({
      executable: win32.join(trustedDir, 'claude.exe'),
      isCmdShim: false
    })

    const blocked = await lookupCliOnPath('only-untrusted', {
      envPath,
      envPathext: '.COM;.EXE;.BAT;.CMD',
      untrustedDirs,
      platform: 'win32'
    })
    expect(blocked).toBeUndefined()
  })

  it('prefers .exe over .cmd/.bat shims and flags .cmd shims accurately', async () => {
    const root = makeTempDir('everybox-path-ext-')
    const shimDir = join(root, 'npm')
    const binDir = join(root, 'bin')
    mkdirSync(shimDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })

    writeFileSync(join(shimDir, 'codex.cmd'), '')
    writeFileSync(join(binDir, 'codex.exe'), '')
    writeFileSync(join(shimDir, 'agy.cmd'), '')

    const envPath = `${shimDir};${binDir}`
    const codex = await lookupCliOnPath('codex', {
      envPath,
      envPathext: '.COM;.EXE;.BAT;.CMD',
      untrustedDirs: [],
      platform: 'win32'
    })
    expect(codex).toEqual({
      executable: win32.join(binDir, 'codex.exe'),
      isCmdShim: false
    })

    const agy = await lookupCliOnPath('agy', {
      envPath,
      envPathext: '.COM;.EXE;.BAT;.CMD',
      untrustedDirs: [],
      platform: 'win32'
    })
    expect(agy).toEqual({
      executable: win32.join(shimDir, 'agy.cmd'),
      isCmdShim: true
    })
  })
})

describe('detectLocalAI caching, parallel probes, and forceRefresh', () => {
  it('uses reg.exe (not powershell/where), caches for 5 minutes, deduplicates in-flight calls, and bypasses cache on forceRefresh/force', async () => {
    const fakeBin = makeTempDir('everybox-detect-bin-')
    writeFileSync(join(fakeBin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '', { mode: 0o755 })
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))

    const fetchedUrls: string[] = []
    let ollamaModelName = 'llama3.2:latest'
    vi.stubGlobal('fetch', async (url: string) => {
      const s = String(url)
      fetchedUrls.push(s)
      if (s.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: ollamaModelName }] }))
      }
      throw new Error('ECONNREFUSED')
    })

    // 1. In-flight deduplication: two concurrent calls run only one probe
    const [r1, r2] = await Promise.all([detectLocalAI(baseSettings()), detectLocalAI(baseSettings())])
    expect(r1).toBe(r2)
    expect(r1.ollamaRunning).toBe(true)
    expect(r1.ollamaModels[0]?.id).toBe('llama3.2:latest')
    // Loopback probes use 127.0.0.1 instead of localhost
    expect(fetchedUrls).toContain('http://127.0.0.1:11434/api/tags')
    expect(fetchedUrls).toContain('http://127.0.0.1:1234/v1/models')
    expect(fetchedUrls.some((u) => u.includes('://localhost:'))).toBe(false)
    // Never spawns where.exe or powershell.exe
    expect(execCalls.some((c) => /where\.exe|powershell\.exe/i.test(c.cmd))).toBe(false)
    if (process.platform === 'win32') {
      expect(r1.gpuName).toBe('RTX 4070')
      expect(execCalls.filter((c) => c.cmd.toLowerCase().endsWith('reg.exe'))).toHaveLength(1)
    }
    expect(r1.antigravityCliAvailable).toBe(true)
    expect(r1.antigravityCliModels).toEqual([{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }])

    // 2. Warm repeat call returns cached result immediately with 0 additional fetches/spawns
    const fetchesAfterFirst = fetchedUrls.length
    const execsAfterFirst = execCalls.length
    ollamaModelName = 'qwen2.5:7b'
    const r3 = await detectLocalAI(baseSettings())
    expect(r3).toBe(r1)
    expect(fetchedUrls.length).toBe(fetchesAfterFirst)
    expect(execCalls.length).toBe(execsAfterFirst)

    // 3. forceRefresh bypasses cache and sees new models (while GPU stays cached for process lifetime)
    const r4 = await detectLocalAI(baseSettings(), undefined, { forceRefresh: true })
    expect(r4.ollamaModels[0]?.id).toBe('qwen2.5:7b')
    expect(fetchedUrls.length).toBeGreaterThan(fetchesAfterFirst)
    if (process.platform === 'win32') {
      expect(execCalls.filter((c) => c.cmd.toLowerCase().endsWith('reg.exe'))).toHaveLength(1)
    }

    // 4. force alias also bypasses cache
    const fetchesBeforeForce = fetchedUrls.length
    ollamaModelName = 'mistral:latest'
    const r5 = await detectLocalAI(baseSettings(), undefined, { force: true })
    expect(r5.ollamaModels[0]?.id).toBe('mistral:latest')
    expect(fetchedUrls.length).toBeGreaterThan(fetchesBeforeForce)
  })

  it('refuses .cmd shims for agy model discovery', async () => {
    if (process.platform !== 'win32') return
    const fakeBin = makeTempDir('everybox-agy-shim-')
    writeFileSync(join(fakeBin, 'agy.cmd'), '')
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED')
    })

    const res = await detectLocalAI(baseSettings())
    expect(res.antigravityCliAvailable).toBe(true)
    expect(res.antigravityCliModels).toEqual([])
    expect(execCalls.some((c) => /agy/i.test(c.cmd))).toBe(false)
  })

  it('probes OpenAI-compatible ports in parallel while preserving candidate priority order', async () => {
    const fakeBin = makeTempDir('everybox-empty-bin-')
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))

    const seenPorts: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      const s = String(url)
      if (s.includes(':8080/v1/models')) {
        seenPorts.push('8080')
        // Slower response on higher-priority port 8080
        await new Promise((r) => setTimeout(r, 25))
        return new Response(JSON.stringify({ data: [{ id: 'model-8080', owned_by: 'llamacpp' }] }))
      }
      if (s.includes(':8001/v1/models')) {
        seenPorts.push('8001')
        // Faster response on lower-priority port 8001
        return new Response(JSON.stringify({ data: [{ id: 'model-8001', owned_by: 'vllm' }] }))
      }
      throw new Error('ECONNREFUSED')
    })

    const res = await detectLocalAI(baseSettings())
    expect(seenPorts).toContain('8080')
    expect(seenPorts).toContain('8001')
    expect(res.localServerRunning).toBe(true)
    expect(res.localServerUrlUsed).toBe('http://127.0.0.1:8080')
    expect(res.localServerModels[0]?.id).toBe('model-8080')
  })

  it('auto-detects local OpenAI-compatible servers on ports 8002-8005 and custom configured URLs', async () => {
    const fakeBin = makeTempDir('everybox-empty-bin-')
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))

    vi.stubGlobal('fetch', async (url: string) => {
      const s = String(url)
      if (s === 'http://127.0.0.1:8003/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'local-gguf-model', owned_by: 'llamacpp' }] }))
      }
      if (s === 'http://127.0.0.1:9009/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'custom-port-model', owned_by: 'llamacpp' }] }))
      }
      throw new Error('ECONNREFUSED')
    })

    const detected = await detectLocalAI(baseSettings(), undefined, { forceRefresh: true })
    expect(detected.localServerRunning).toBe(true)
    expect(detected.localServerName).toBe('llama.cpp')
    expect(detected.localServerUrlUsed).toBe('http://127.0.0.1:8003')
    expect(detected.localServerModels[0]?.id).toBe('local-gguf-model')

    const custom = await detectLocalAI(
      { ...baseSettings(), localOpenAiUrl: 'http://127.0.0.1:9009' },
      undefined,
      { forceRefresh: true }
    )
    expect(custom.localServerRunning).toBe(true)
    expect(custom.localServerUrlUsed).toBe('http://127.0.0.1:9009')
    expect(custom.localServerModels[0]?.id).toBe('custom-port-model')
  })

  it('uses a shorter 60s TTL on probe failure or when no local runtime is running, and a 5-minute TTL when a local runtime is running', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'))

    const fakeBin = makeTempDir('everybox-ttl-bin-')
    writeFileSync(join(fakeBin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '', { mode: 0o755 })
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))

    let fetchCount = 0
    let ollamaUp = false
    vi.stubGlobal('fetch', async (url: string) => {
      fetchCount += 1
      if (ollamaUp && String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }))
      }
      throw new Error('ECONNREFUSED')
    })

    // Failure / no-local-runtime case -> 60s TTL
    execBehavior.agyError = new Error('agy timed out')
    await detectLocalAI(baseSettings())
    const countAfterFail = fetchCount

    vi.advanceTimersByTime(30_000)
    await detectLocalAI(baseSettings())
    expect(fetchCount).toBe(countAfterFail)

    // After 61s, shorter cache expires and re-probes; now Ollama is running -> 5-minute TTL
    execBehavior.agyError = null
    ollamaUp = true
    vi.advanceTimersByTime(31_000)
    const upRes = await detectLocalAI(baseSettings())
    expect(upRes.ollamaRunning).toBe(true)
    expect(fetchCount).toBeGreaterThan(countAfterFail)
    const countAfterSuccess = fetchCount

    // Healthy probe with running local runtime stays cached at 4 minutes
    vi.advanceTimersByTime(4 * 60_000)
    await detectLocalAI(baseSettings())
    expect(fetchCount).toBe(countAfterSuccess)

    // Expires after 5 minutes total
    vi.advanceTimersByTime(61_000)
    await detectLocalAI(baseSettings())
    expect(fetchCount).toBeGreaterThan(countAfterSuccess)
  })

  it('discovers Ollama immediately after it starts when explicit detect passes forceRefresh (as ai:auto-detect-and-select does)', async () => {
    const fakeBin = makeTempDir('everybox-autodetect-bin-')
    vi.stubEnv('PATH', fakeBin)
    vi.stubEnv('Path', fakeBin)
    vi.stubEnv('LOCALAPPDATA', makeTempDir('everybox-empty-local-'))

    let ollamaRunning = false
    vi.stubGlobal('fetch', async (url: string) => {
      if (ollamaRunning && String(url).endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'llama3.2:latest' }] }))
      }
      throw new Error('ECONNREFUSED')
    })

    // 1. Initial scan while Ollama is stopped caches the miss
    const miss = await detectLocalAI(baseSettings())
    expect(miss.ollamaRunning).toBe(false)

    // 2. User starts Ollama and clicks Detect immediately (within TTL)
    ollamaRunning = true
    const fresh = await detectLocalAI(baseSettings(), undefined, { forceRefresh: true })
    expect(fresh.ollamaRunning).toBe(true)
    expect(fresh.ollamaModels.map((m) => m.id)).toEqual(['llama3.2:latest'])

    // 3. Verify main-process ai:auto-detect-and-select handler explicitly passes forceRefresh: true
    const mainIndexSrc = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    const handlerStart = mainIndexSrc.indexOf("ipcMain.handle('ai:auto-detect-and-select'")
    expect(handlerStart).toBeGreaterThan(-1)
    const handlerSlice = mainIndexSrc.slice(handlerStart, handlerStart + 400)
    expect(handlerSlice).toContain('detectLocalAI(currentSettings.ai, secrets, { forceRefresh: true })')
  })
})
