import { execFile, spawn } from 'child_process'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, existsSync } from 'fs'
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import type {
  AppUpdateApplyResult,
  AppUpdateStatus,
  AppVersionInfo,
  UpdateApplyMode,
  UpdateChannel,
  UpdateCommitSummary,
  UpdateProgressEvent
} from '../shared/types'
import { UPDATE_TEMP_DIR_PREFIX } from './temp-cleanup'

const REPO_OWNER = 'SmelterLabs'
const REPO_NAME = 'EveryBox'
const RELEASES_LATEST_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`
const COMMITS_MAIN_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/commits?sha=main&per_page=5`
const MAIN_COMMITS_WEB_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/commits/main`

const REQUEST_TIMEOUT_MS = 8_000
const GIT_LOCAL_TIMEOUT_MS = 5_000
const GIT_REMOTE_TIMEOUT_MS = 20_000
const BUILD_TIMEOUT_MS = 180_000
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024 // 512 MB safety cap
const MAX_REDIRECTS = 5
const CHECKSUMS_ASSET_NAME = 'SHA256SUMS.txt'
const CHECKSUMS_TIMEOUT_MS = 15_000
const MAX_CHECKSUMS_BYTES = 64 * 1024
const SIGNATURE_TIMEOUT_MS = 15_000
const MAX_SIGNATURE_BYTES = 4096

// Installed by the Linux package together with a polkit policy that names this exact path
const LINUX_INSTALL_DIR = '/opt/EveryBox/'
const LINUX_INSTALL_HELPER = `${LINUX_INSTALL_DIR}resources/install-update.sh`
const LINUX_SIGNING_PUBKEY = `${LINUX_INSTALL_DIR}resources/update-signing-pub.pem`
const PKEXEC = '/usr/bin/pkexec'

const NOT_INSTALLED = 'The update was not installed and EveryBox is unchanged.'
const UNVERIFIED_MESSAGES = {
  missing: `This release has no checksum file, so EveryBox cannot confirm the installer is genuine. ${NOT_INSTALLED}`,
  downloadFailed: `EveryBox could not download the checksum file that confirms the installer is genuine. ${NOT_INSTALLED} Check your connection and try again.`,
  malformed: `This release's checksum file is not readable, so EveryBox cannot confirm the installer is genuine. ${NOT_INSTALLED}`,
  noEntry: `This release's checksum file does not list the installer, so EveryBox cannot confirm it is genuine. ${NOT_INSTALLED}`,
  ambiguous: `This release's checksum file lists the installer more than once, so EveryBox cannot confirm it is genuine. ${NOT_INSTALLED}`,
  mismatch: `The downloaded installer does not match the checksum published with this release, so it was deleted. ${NOT_INSTALLED} Try again to download a fresh copy.`,
  signatureMissing: `This release has no signature for the Linux package, so EveryBox cannot confirm it is genuine. ${NOT_INSTALLED}`,
  signatureDownloadFailed: `EveryBox could not download the signature for the Linux package. ${NOT_INSTALLED} Check your connection and try again.`,
  signatureInvalid: `This release's signature for the Linux package is empty or unreadable, so EveryBox cannot confirm it is genuine. ${NOT_INSTALLED}`
} as const

const ALLOWED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
])

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface GitHubReleaseAsset {
  name?: string
  browser_download_url?: string
  size?: number
}

interface GitHubLatestReleaseResponse {
  tag_name?: string
  html_url?: string
  name?: string
  published_at?: string
  assets?: GitHubReleaseAsset[]
}

interface GitHubCommitItem {
  sha?: string
  commit?: {
    message?: string
  }
}

interface GitHubCompareResponse {
  ahead_by?: number
  behind_by?: number
  commits?: GitHubCommitItem[]
}

/** Update status plus the verification assets that belong to the same release as the installer. */
interface ReleaseUpdateStatus extends AppUpdateStatus {
  checksumsDownloadUrl?: string
  signatureDownloadUrl?: string
}

export interface BuildMetadata {
  baseTag?: string
  commitsAhead?: number
  shortSha?: string
}

export interface ExecCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
}

export interface UpdaterDeps {
  fetchFn?: typeof fetch
  execGit?: (args: string[], cwd: string, timeoutMs?: number) => Promise<ExecCommandResult>
  runBuild?: (cwd: string) => Promise<ExecCommandResult>
  readBuildMetadata?: (appPath: string) => Promise<BuildMetadata | null>
  downloadInstaller?: (
    url: string,
    filename: string,
    onProgress: (percent?: number) => void
  ) => Promise<string>
  launchInstaller?: (installerPath: string) => Promise<void>
  /** Linux: whether this copy of EveryBox can install a package over itself */
  canInstallPackage?: () => boolean
  /** Linux: installs the signed package and returns when it is in place */
  installPackage?: (packagePath: string, signaturePath: string, sha256: string) => Promise<void>
  openExternal?: (url: string) => Promise<void>
  relaunchAndExit?: () => void
  quitApp?: () => void
  platform?: NodeJS.Platform
  now?: () => number
}

export interface RunningBuildOptions {
  appVersion: string
  isPackaged?: boolean
  repoDir?: string
  appPath?: string
  companionBridgeActive?: boolean
  /**
   * Identity captured once when this process started. The git checkout on disk can move
   * (a manual `git pull`, a branch switch) while the app keeps running the old build, so
   * update checks and the version badge must describe the running build, not the disk.
   */
  bootIdentity?: AppVersionInfo
}

export interface UpdateCheckOptions extends RunningBuildOptions {
  channel?: UpdateChannel
}

export interface UpdateApplyOptions extends RunningBuildOptions {
  channel: UpdateChannel
  onProgress?: (event: UpdateProgressEvent) => void
}

let applyInProgress = false

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

function normalizeTag(raw: string): string {
  const clean = normalizeVersion(raw)
  return clean ? `v${clean}` : 'v0.0.0'
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = normalizeVersion(raw).split('+')[0]
  if (!cleaned) return null
  const dashIdx = cleaned.indexOf('-')
  const corePart = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx)
  const prePart = dashIdx === -1 ? '' : cleaned.slice(dashIdx + 1)

  const segments = corePart.split('.')
  if (segments.length < 1 || segments.length > 3) return null
  const nums = segments.map((s) => (/^\d+$/.test(s) ? Number(s) : NaN))
  if (nums.some((n) => !Number.isFinite(n))) return null

  return {
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    prerelease: prePart ? prePart.split('.').filter(Boolean) : []
  }
}

/**
 * Returns > 0 if `a` is newer than `b`, < 0 if `a` is older, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0

  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch

  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && !bHasPre) return 0
  if (!aHasPre && bHasPre) return 1
  if (aHasPre && !bHasPre) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i]
    const idB = pb.prerelease[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    if (idA === idB) continue

    const aNum = /^\d+$/.test(idA)
    const bNum = /^\d+$/.test(idB)
    if (aNum && bNum) return Number(idA) - Number(idB)
    if (aNum && !bNum) return -1
    if (!aNum && bNum) return 1
    return idA.localeCompare(idB)
  }

  return 0
}

export function isNewerVersion(latest: string, current: string): boolean {
  return compareSemver(latest, current) > 0
}

/**
 * Formats the running build identity per versioning doctrine:
 * - On a tagged release: "EveryBox vX.Y.Z"
 * - Ahead of the last tag: "EveryBox vX.Y.Z+N · <short-sha>"
 */
export function formatRunningVersionDisplay(
  baseTag: string,
  commitsAhead: number,
  shortSha?: string
): string {
  const tag = normalizeTag(baseTag)
  const ahead = Number.isFinite(commitsAhead) && commitsAhead > 0 ? Math.floor(commitsAhead) : 0
  const sha = shortSha?.trim()
  if (ahead > 0) {
    return sha ? `EveryBox ${tag}+${ahead} · ${sha}` : `EveryBox ${tag}+${ahead}`
  }
  return `EveryBox ${tag}`
}

/**
 * Parses `git describe --tags --long --match "v*"` output such as `v0.2.1-95-g469290a`
 * or `v0.2.1-rc.1-3-g469290a`.
 */
export function parseGitDescribe(output: string): {
  baseTag: string
  commitsAhead: number
  shortSha: string
} | null {
  const trimmed = output.trim()
  const match = trimmed.match(/^(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(\d+)-g([0-9a-f]{4,40})$/i)
  if (!match) return null
  return {
    baseTag: match[1],
    commitsAhead: Number(match[2]),
    shortSha: match[3].toLowerCase()
  }
}

export function isAllowedReleaseUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined
  try {
    const parsed = new URL(rawUrl.trim())
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/releases/`)
    ) {
      return parsed.toString()
    }
  } catch {
    // ignore malformed URL
  }
  return undefined
}

export function isAllowedAssetDownloadUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'https:') return undefined
    if (!ALLOWED_ASSET_HOSTS.has(parsed.hostname)) return undefined
    if (
      parsed.hostname === 'github.com' &&
      !parsed.pathname.startsWith(`/${REPO_OWNER}/${REPO_NAME}/releases/download/`)
    ) {
      return undefined
    }
    return parsed.toString()
  } catch {
    // ignore malformed URL
  }
  return undefined
}

interface InstallerAsset {
  name: string
  downloadUrl: string
}

function downloadableAssets(assets: GitHubReleaseAsset[] | undefined): InstallerAsset[] {
  if (!Array.isArray(assets)) return []
  return assets
    .map((asset) => ({
      name: typeof asset.name === 'string' ? asset.name.trim() : '',
      downloadUrl: isAllowedAssetDownloadUrl(asset.browser_download_url)
    }))
    .filter((a): a is InstallerAsset => Boolean(a.name && a.downloadUrl))
}

/** The only Linux package is built for 64-bit Intel and AMD. */
export function selectLinuxPackageAsset(assets: GitHubReleaseAsset[] | undefined): InstallerAsset | undefined {
  return downloadableAssets(assets).find((a) => /_amd64\.deb$/i.test(a.name))
}

export function selectWindowsInstallerAsset(assets: GitHubReleaseAsset[] | undefined): InstallerAsset | undefined {
  const exeAssets = downloadableAssets(assets).filter((a) => /\.exe$/i.test(a.name))
  if (exeAssets.length === 0) return undefined

  // Prefer the NSIS setup installer over portable executables
  const setupExe =
    exeAssets.find((a) => /(?:^|[-_. ])setup(?:[-_. ]|$)/i.test(a.name) || /setup\.exe$/i.test(a.name)) ||
    exeAssets.find((a) => !/portable/i.test(a.name)) ||
    exeAssets[0]

  return setupExe
}

function selectChecksumsUrl(assets: GitHubReleaseAsset[] | undefined): string | undefined {
  if (!Array.isArray(assets)) return undefined
  const found = assets.filter((asset) => asset.name === CHECKSUMS_ASSET_NAME)
  return found.length === 1 ? isAllowedAssetDownloadUrl(found[0].browser_download_url) : undefined
}

export function selectSignatureAssetUrl(
  assets: GitHubReleaseAsset[] | undefined,
  installerAssetName: string | undefined
): string | undefined {
  if (!Array.isArray(assets) || !installerAssetName) return undefined
  const expectedName = `${installerAssetName}.sig`
  const found = assets.filter(
    (asset) => typeof asset.name === 'string' && asset.name.trim() === expectedName
  )
  return found.length === 1 ? isAllowedAssetDownloadUrl(found[0].browser_download_url) : undefined
}

function formatCommitSummary(commits: UpdateCommitSummary[]): string | undefined {
  if (commits.length === 0) return undefined
  if (commits.length === 1) return commits[0].subject
  const shown = commits.slice(0, 2).map((c) => c.subject)
  const extra = commits.length - shown.length
  return extra > 0 ? `${shown.join(' · ')} (+${extra} more)` : shown.join(' · ')
}

function parseGitLogLines(stdout: string): UpdateCommitSummary[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const tabIdx = line.indexOf('\t')
      if (tabIdx === -1) return { sha: '', subject: line }
      return {
        sha: line.slice(0, tabIdx).trim(),
        subject: line.slice(tabIdx + 1).trim()
      }
    })
    .filter((item) => Boolean(item.subject))
}

function defaultExecGit(
  args: string[],
  cwd: string,
  timeoutMs = GIT_LOCAL_TIMEOUT_MS
): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? ((err as NodeJS.ErrnoException & { code?: number }).code ?? null)
            : null
          resolve({
            ok: false,
            stdout: String(stdout || ''),
            stderr: String(stderr || err.message || ''),
            code
          })
          return
        }
        resolve({
          ok: true,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code: 0
        })
      }
    )
  })
}

function defaultRunBuild(cwd: string): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32'
    const cmd = isWin ? process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' : 'npm'
    const args = isWin ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build']
    execFile(
      cmd,
      args,
      { cwd, timeout: BUILD_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            stdout: String(stdout || ''),
            stderr: String(stderr || err.message || ''),
            code: null
          })
          return
        }
        resolve({
          ok: true,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code: 0
        })
      }
    )
  })
}

async function defaultReadBuildMetadata(appPath: string): Promise<BuildMetadata | null> {
  const candidates = [
    join(appPath, 'build-meta.json'), // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own install folder plus a fixed file name
    join(appPath, 'out', 'main', 'build-meta.json') // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the app's own install folder plus a fixed file name
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as BuildMetadata
      if (parsed && typeof parsed === 'object') {
        return {
          baseTag: typeof parsed.baseTag === 'string' ? parsed.baseTag : undefined,
          commitsAhead: typeof parsed.commitsAhead === 'number' ? parsed.commitsAhead : undefined,
          shortSha: typeof parsed.shortSha === 'string' ? parsed.shortSha : undefined
        }
      }
    } catch {
      // ignore malformed metadata
    }
  }
  return null
}

async function fetchJsonWithTimeout<T>(
  url: string,
  userAgentVersion: string,
  fetchFn: typeof fetch
): Promise<{ status: number; ok: boolean; data?: T }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `EveryBox/${userAgentVersion || '0.0.0'}`
      },
      signal: controller.signal
    })
    if (!res.ok) {
      return { status: res.status, ok: false }
    }
    const data = (await res.json()) as T
    return { status: res.status, ok: true, data }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeInstallerFilename(rawName: string): string {
  const base = basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!base || !/\.(?:exe|deb)$/i.test(base)) return 'EveryBox-Setup.exe'
  return base
}

/**
 * Requests a release asset, following redirects by hand so every hop is checked against the
 * trusted hosts. `label` starts the error text, for example "Installer download".
 */
async function fetchReleaseAsset(
  initialUrl: string,
  label: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal
): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  let currentUrl = isAllowedAssetDownloadUrl(initialUrl)
  if (!currentUrl) {
    throw new Error(`${label} blocked: untrusted download URL.`)
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'EveryBox-Updater' },
      signal
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`${label} redirect missing Location header.`)
      const nextUrl = isAllowedAssetDownloadUrl(new URL(location, currentUrl).toString())
      if (!nextUrl) throw new Error(`${label} blocked: redirect to untrusted host.`)
      currentUrl = nextUrl
      continue
    }
    if (!res.ok) {
      throw new Error(`${label} failed (HTTP ${res.status}).`)
    }
    if (!res.body) break
    return res as Response & { body: ReadableStream<Uint8Array> }
  }
  throw new Error(`${label} did not return a file stream.`)
}

/** Downloads the release's checksum file. Its text is not trusted until it has been parsed. */
async function downloadChecksums(url: string, fetchFn: typeof fetch): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHECKSUMS_TIMEOUT_MS)
  try {
    const response = await fetchReleaseAsset(url, 'Checksum download', fetchFn, controller.signal)
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let receivedBytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      receivedBytes += value.byteLength
      if (receivedBytes > MAX_CHECKSUMS_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Checksum file exceeds maximum allowed size.')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * GitHub replaces spaces in uploaded asset names with dots, so a checksum file written before
 * the upload can say "EveryBox Setup 1.0.0.exe" for the asset "EveryBox.Setup.1.0.0.exe".
 * Space and dot are the only characters treated as equal.
 */
function checksumNameKey(name: string): string {
  return name.replace(/ /g, '.')
}

/**
 * Returns the SHA-256 that a SHA256SUMS file lists for `assetName`. Throws unless every line is
 * well formed and exactly one of them names the asset.
 */
export function findPublishedSha256(checksumsText: string, assetName: string): string {
  const lines = checksumsText.split(/\r?\n/).filter((line) => line.trim())
  const entries = lines.map((line) => {
    const match = line.match(/^([0-9a-f]{64}) [ *]([^\s/\\](?:[^/\\]*[^\s/\\])?)$/i)
    if (!match) throw new Error(UNVERIFIED_MESSAGES.malformed)
    return { hash: match[1].toLowerCase(), name: match[2] }
  })
  if (entries.length === 0) throw new Error(UNVERIFIED_MESSAGES.malformed)

  const wanted = checksumNameKey(assetName)
  const matches = entries.filter((entry) => checksumNameKey(entry.name) === wanted)
  if (matches.length === 0) throw new Error(UNVERIFIED_MESSAGES.noEntry)
  if (matches.length > 1) throw new Error(UNVERIFIED_MESSAGES.ambiguous)
  return matches[0].hash
}

async function fetchPublishedSha256(
  checksumsUrl: string | undefined,
  assetName: string,
  fetchFn: typeof fetch
): Promise<string> {
  if (!checksumsUrl) throw new Error(UNVERIFIED_MESSAGES.missing)
  let text: string
  try {
    text = await downloadChecksums(checksumsUrl, fetchFn)
  } catch (err) {
    console.error('[EveryBox updater] checksum download failed', err)
    throw new Error(UNVERIFIED_MESSAGES.downloadFailed)
  }
  return findPublishedSha256(text, assetName)
}

async function downloadSignature(url: string, fetchFn: typeof fetch): Promise<Buffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SIGNATURE_TIMEOUT_MS)
  try {
    const response = await fetchReleaseAsset(url, 'Signature download', fetchFn, controller.signal)
    const contentLengthHeader = response.headers.get('content-length')
    const declaredBytes = contentLengthHeader ? Number(contentLengthHeader) : 0
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SIGNATURE_BYTES) {
      await response.body.cancel().catch(() => undefined)
      throw new Error('Signature file exceeds maximum allowed size.')
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let receivedBytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      receivedBytes += value.byteLength
      if (receivedBytes > MAX_SIGNATURE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Signature file exceeds maximum allowed size.')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks)
  } finally {
    clearTimeout(timer)
  }
}

async function fetchPublishedSignature(
  signatureUrl: string | undefined,
  fetchFn: typeof fetch
): Promise<Buffer> {
  if (!signatureUrl) throw new Error(UNVERIFIED_MESSAGES.signatureMissing)
  let bytes: Buffer
  try {
    bytes = await downloadSignature(signatureUrl, fetchFn)
  } catch (err) {
    console.error('[EveryBox updater] signature download failed', err)
    throw new Error(UNVERIFIED_MESSAGES.signatureDownloadFailed)
  }
  if (bytes.length === 0) throw new Error(UNVERIFIED_MESSAGES.signatureInvalid)
  return bytes
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Deletes a downloaded installer (and any detached signature), and its folder when nothing else is in it. */
async function discardInstaller(installerPath: string, sigPath?: string): Promise<void> {
  if (sigPath) {
    await rm(sigPath, { force: true, maxRetries: 3 }).catch(() => undefined)
  }
  await rm(installerPath, { force: true, maxRetries: 3 }).catch(() => undefined)
  await rmdir(dirname(installerPath)).catch(() => undefined)
}

async function defaultDownloadInstaller(
  url: string,
  filename: string,
  onProgress: (percent?: number) => void,
  fetchFn: typeof fetch = fetch
): Promise<string> {
  const response = await fetchReleaseAsset(url, 'Installer download', fetchFn)
  const contentLengthHeader = response.headers.get('content-length')
  const totalBytes = contentLengthHeader ? Number(contentLengthHeader) : 0
  if (totalBytes > MAX_DOWNLOAD_BYTES) {
    throw new Error('Installer file exceeds maximum allowed size.')
  }

  // A new randomly named folder for each download; temp-cleanup.ts sweeps this prefix
  const downloadDir = await mkdtemp(join(tmpdir(), UPDATE_TEMP_DIR_PREFIX))
  const destPath = join(downloadDir, sanitizeInstallerFilename(filename))
  const fileStream = createWriteStream(destPath, { flags: 'wx' })
  // Write failures reach the callbacks below; without a listener the event itself would be uncaught
  fileStream.on('error', () => undefined)
  const reader = response.body.getReader()
  let receivedBytes = 0
  let lastPercent = -1

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      receivedBytes += value.byteLength
      if (receivedBytes > MAX_DOWNLOAD_BYTES) {
        throw new Error('Installer download exceeded maximum allowed size.')
      }
      await new Promise<void>((resolve, reject) => {
        fileStream.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()))
      })
      if (totalBytes > 0) {
        const pct = Math.min(100, Math.round((receivedBytes / totalBytes) * 100))
        if (pct !== lastPercent) {
          lastPercent = pct
          onProgress(pct)
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      fileStream.end((err?: Error | null) => (err ? reject(err) : resolve()))
    })
    return destPath
  } catch (err) {
    void reader.cancel().catch(() => undefined)
    // Windows keeps the folder in use until the file handle is closed
    await new Promise<void>((resolve) => {
      if (fileStream.closed) return resolve()
      fileStream.once('close', () => resolve())
      fileStream.destroy()
    })
    await discardInstaller(destPath)
    throw err
  }
}

async function defaultLaunchInstaller(installerPath: string): Promise<void> {
  // nosemgrep: javascript.lang.security.detect-child-process.detect-child-process -- the installer this updater downloaded, run without a shell after its SHA-256 matched the release's checksum file
  const child = spawn(installerPath, [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  })
  // A failed start is reported as an event, so wait for one or the other before EveryBox closes
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  child.unref()
}

/** True for the installed package. A copy run from anywhere else would start its old self again. */
function defaultCanInstallPackage(): boolean {
  return (
    process.execPath.startsWith(LINUX_INSTALL_DIR) &&
    existsSync(LINUX_INSTALL_HELPER) &&
    existsSync(LINUX_SIGNING_PUBKEY) &&
    existsSync(PKEXEC)
  )
}

/** Installs the signed package as root. pkexec shows the system's own password window. */
function defaultInstallPackage(packagePath: string, signaturePath: string, sha256: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      PKEXEC,
      [LINUX_INSTALL_HELPER, packagePath, signaturePath, sha256],
      { maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (!err) return resolve()
        console.error('[EveryBox updater] package install failed', err.code, stderr)
        // pkexec's own codes: the password window was closed, the password was wrong, or no window could be shown
        if (err.code === 126 || err.code === 127) {
          return reject(new Error(`Linux needs your password to install the update and did not get it. ${NOT_INSTALLED}`))
        }
        const reason = stderr.trim().split('\n').pop() || 'unknown error'
        reject(new Error(`Linux could not install the update: ${reason}`))
      }
    )
  })
}

export async function resolveRunningBuildIdentity(
  opts: RunningBuildOptions,
  deps: UpdaterDeps = {}
): Promise<AppVersionInfo> {
  const companionBridgeActive = Boolean(opts.companionBridgeActive)
  if (opts.bootIdentity) {
    return { ...opts.bootIdentity, companionBridgeActive }
  }

  const normalizedVersion = normalizeVersion(opts.appVersion) || '0.0.0'
  const fallbackTag = normalizeTag(normalizedVersion)
  const isPackaged = Boolean(opts.isPackaged)
  const execGit = deps.execGit || defaultExecGit
  const readMeta = deps.readBuildMetadata || defaultReadBuildMetadata

  const repoDir = opts.repoDir || opts.appPath || process.cwd()

  if (!isPackaged) {
    const inside = await execGit(['rev-parse', '--is-inside-work-tree'], repoDir, GIT_LOCAL_TIMEOUT_MS)
    if (inside.ok && inside.stdout.trim() === 'true') {
      const [describeRes, shaRes, branchRes, fullShaRes] = await Promise.all([
        execGit(['describe', '--tags', '--long', '--match', 'v*'], repoDir, GIT_LOCAL_TIMEOUT_MS),
        execGit(['rev-parse', '--short', 'HEAD'], repoDir, GIT_LOCAL_TIMEOUT_MS),
        execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir, GIT_LOCAL_TIMEOUT_MS),
        execGit(['rev-parse', 'HEAD'], repoDir, GIT_LOCAL_TIMEOUT_MS)
      ])

      const parsedDescribe = describeRes.ok ? parseGitDescribe(describeRes.stdout) : null
      const baseTag = parsedDescribe?.baseTag || fallbackTag
      const commitsAhead = parsedDescribe?.commitsAhead ?? 0
      const shortSha = parsedDescribe?.shortSha || (shaRes.ok ? shaRes.stdout.trim() : undefined) || undefined
      const gitBranch = branchRes.ok ? branchRes.stdout.trim() || undefined : undefined
      const fullSha = fullShaRes.ok ? fullShaRes.stdout.trim() : ''
      const runningSha = /^[0-9a-f]{40}$/i.test(fullSha) ? fullSha.toLowerCase() : undefined

      return {
        appVersion: normalizedVersion,
        baseTag,
        commitsAhead,
        shortSha,
        runningVersionDisplay: formatRunningVersionDisplay(baseTag, commitsAhead, shortSha),
        isGitCheckout: true,
        isPackaged: false,
        gitBranch,
        runningSha,
        companionBridgeActive
      }
    }
  }

  // Packaged build (or non-git checkout): check optional embedded build metadata, then fall back to package version
  const meta = opts.appPath ? await readMeta(opts.appPath).catch(() => null) : null
  const baseTag = meta?.baseTag ? normalizeTag(meta.baseTag) : fallbackTag
  const commitsAhead =
    typeof meta?.commitsAhead === 'number' && Number.isFinite(meta.commitsAhead) && meta.commitsAhead > 0
      ? Math.floor(meta.commitsAhead)
      : 0
  const shortSha = meta?.shortSha?.trim() || undefined

  return {
    appVersion: normalizedVersion,
    baseTag,
    commitsAhead,
    shortSha,
    runningVersionDisplay: formatRunningVersionDisplay(baseTag, commitsAhead, shortSha),
    isGitCheckout: false,
    isPackaged,
    companionBridgeActive
  }
}

async function checkStableChannel(
  identity: AppVersionInfo,
  deps: UpdaterDeps
): Promise<ReleaseUpdateStatus> {
  const fetchFn = deps.fetchFn || fetch
  const now = deps.now || Date.now
  const platform = deps.platform || process.platform
  const checkedAt = now()

  try {
    const res = await fetchJsonWithTimeout<GitHubLatestReleaseResponse>(
      RELEASES_LATEST_URL,
      identity.appVersion,
      fetchFn
    )

    if (res.status === 404) {
      return {
        channel: 'stable',
        currentVersion: identity.appVersion,
        runningVersionDisplay: identity.runningVersionDisplay,
        baseTag: identity.baseTag,
        commitsAhead: identity.commitsAhead,
        shortSha: identity.shortSha,
        isGitCheckout: identity.isGitCheckout,
        updateAvailable: false,
        commitsBehind: 0,
        canAutoApply: false,
        applyMode: 'external',
        companionBridgeActive: identity.companionBridgeActive,
        checkedAt
      }
    }

    if (!res.ok || !res.data) {
      return {
        channel: 'stable',
        currentVersion: identity.appVersion,
        runningVersionDisplay: identity.runningVersionDisplay,
        baseTag: identity.baseTag,
        commitsAhead: identity.commitsAhead,
        shortSha: identity.shortSha,
        isGitCheckout: identity.isGitCheckout,
        updateAvailable: false,
        commitsBehind: 0,
        canAutoApply: false,
        applyMode: 'external',
        companionBridgeActive: identity.companionBridgeActive,
        checkedAt,
        error: `Update check failed (HTTP ${res.status})`
      }
    }

    const data = res.data
    const latestVersion = data.tag_name ? normalizeVersion(data.tag_name) : undefined
    const compareBase = normalizeVersion(identity.baseTag) || identity.appVersion
    const updateAvailable = latestVersion ? isNewerVersion(latestVersion, compareBase) : false
    const releaseUrl = isAllowedReleaseUrl(data.html_url)
    const releaseName = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : undefined
    // Anything that cannot install its own update opens the release page instead
    const installer =
      platform === 'win32'
        ? selectWindowsInstallerAsset(data.assets)
        : platform === 'linux' && (deps.canInstallPackage || defaultCanInstallPackage)()
          ? selectLinuxPackageAsset(data.assets)
          : undefined

    let applyMode: UpdateApplyMode = 'external'
    let canAutoApply = false
    if (updateAvailable) {
      if (installer) {
        applyMode = 'installer'
        canAutoApply = true
      } else if (releaseUrl) {
        applyMode = 'external'
        canAutoApply = true
      }
    }

    const targetVersion = latestVersion ? `v${latestVersion}` : undefined

    return {
      channel: 'stable',
      currentVersion: identity.appVersion,
      runningVersionDisplay: identity.runningVersionDisplay,
      baseTag: identity.baseTag,
      commitsAhead: identity.commitsAhead,
      shortSha: identity.shortSha,
      isGitCheckout: identity.isGitCheckout,
      latestVersion,
      updateAvailable,
      commitsBehind: 0,
      targetVersion,
      targetSummary: releaseName || targetVersion,
      releaseUrl,
      releaseName,
      installerAssetName: installer?.name,
      installerDownloadUrl: installer?.downloadUrl,
      checksumsDownloadUrl: selectChecksumsUrl(data.assets),
      signatureDownloadUrl: selectSignatureAssetUrl(data.assets, installer?.name),
      publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
      canAutoApply,
      applyMode,
      companionBridgeActive: identity.companionBridgeActive,
      checkedAt
    }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError'
    return {
      channel: 'stable',
      currentVersion: identity.appVersion,
      runningVersionDisplay: identity.runningVersionDisplay,
      baseTag: identity.baseTag,
      commitsAhead: identity.commitsAhead,
      shortSha: identity.shortSha,
      isGitCheckout: identity.isGitCheckout,
      updateAvailable: false,
      commitsBehind: 0,
      canAutoApply: false,
      applyMode: 'external',
      companionBridgeActive: identity.companionBridgeActive,
      checkedAt,
      error: isAbort ? 'Update check timed out' : err instanceof Error ? err.message : String(err)
    }
  }
}

function parseTrackedDirtyPaths(porcelainOutput: string): string[] {
  return porcelainOutput
    .split(/\r?\n/)
    .filter((line) => line.length >= 3 && !line.startsWith('??'))
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
}

async function checkMainChannelGit(
  identity: AppVersionInfo,
  repoDir: string,
  deps: UpdaterDeps
): Promise<AppUpdateStatus> {
  const execGit = deps.execGit || defaultExecGit
  const now = deps.now || Date.now
  const checkedAt = now()

  const fetchRes = await execGit(['fetch', 'origin', 'main', '--quiet'], repoDir, GIT_REMOTE_TIMEOUT_MS)
  if (!fetchRes.ok) {
    return {
      channel: 'main',
      currentVersion: identity.appVersion,
      runningVersionDisplay: identity.runningVersionDisplay,
      baseTag: identity.baseTag,
      commitsAhead: identity.commitsAhead,
      shortSha: identity.shortSha,
      isGitCheckout: true,
      updateAvailable: false,
      commitsBehind: 0,
      canAutoApply: false,
      applyMode: 'git-rebuild',
      companionBridgeActive: identity.companionBridgeActive,
      checkedAt,
      error: `Could not reach origin/main: ${fetchRes.stderr.trim() || 'git fetch failed'}`
    }
  }

  const runningSha = identity.runningSha
  const parseCount = (res: ExecCommandResult): number =>
    res.ok ? Math.max(0, Number.parseInt(res.stdout.trim(), 10) || 0) : 0

  const [countRes, targetShaRes, statusRes, branchRes, runningBehindRes, diskAheadRes] = await Promise.all([
    execGit(['rev-list', '--count', 'HEAD..origin/main'], repoDir, GIT_LOCAL_TIMEOUT_MS),
    execGit(['rev-parse', '--short', 'origin/main'], repoDir, GIT_LOCAL_TIMEOUT_MS),
    execGit(['status', '--porcelain', '--untracked-files=no'], repoDir, GIT_LOCAL_TIMEOUT_MS),
    execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir, GIT_LOCAL_TIMEOUT_MS),
    // Everything on origin/main or in the checkout that the RUNNING build does not contain
    runningSha
      ? execGit(['rev-list', '--count', 'HEAD', 'origin/main', `^${runningSha}`], repoDir, GIT_LOCAL_TIMEOUT_MS)
      : Promise.resolve<ExecCommandResult | null>(null),
    // Commits already pulled into the checkout but not yet running
    runningSha
      ? execGit(['rev-list', '--count', `${runningSha}..HEAD`], repoDir, GIT_LOCAL_TIMEOUT_MS)
      : Promise.resolve<ExecCommandResult | null>(null)
  ])

  // Commits the checkout on disk still needs from origin/main (what `git pull` would bring in)
  const diskCommitsBehind = parseCount(countRes)
  const diskCommitsAhead = diskAheadRes ? parseCount(diskAheadRes) : 0
  const commitsBehind =
    runningBehindRes && runningBehindRes.ok ? parseCount(runningBehindRes) : diskCommitsBehind
  const restartRequired = diskCommitsBehind === 0 && diskCommitsAhead > 0
  const targetSha = targetShaRes.ok ? targetShaRes.stdout.trim() || undefined : undefined
  const dirtyTrackedPaths = statusRes.ok ? parseTrackedDirtyPaths(statusRes.stdout) : []
  const isDirty = statusRes.ok ? dirtyTrackedPaths.length > 0 : true
  // Read the branch live: the checkout may have switched branches since this process started
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() || identity.gitBranch : identity.gitBranch
  const onMainBranch = currentBranch === 'main'

  let recentCommits: UpdateCommitSummary[] = []
  if (commitsBehind > 0) {
    const logRange = runningSha ? ['HEAD', 'origin/main', `^${runningSha}`] : ['HEAD..origin/main']
    const logRes = await execGit(
      ['log', '--format=%h%x09%s', '-n', '5', ...logRange],
      repoDir,
      GIT_LOCAL_TIMEOUT_MS
    )
    if (logRes.ok) {
      recentCommits = parseGitLogLines(logRes.stdout)
    }
  } else {
    const logRes = await execGit(
      ['log', '--format=%h%x09%s', '-n', '1', 'origin/main'],
      repoDir,
      GIT_LOCAL_TIMEOUT_MS
    )
    if (logRes.ok) {
      recentCommits = parseGitLogLines(logRes.stdout)
    }
  }

  let canAutoApply = false
  let applyBlockedReason: string | undefined
  if (restartRequired) {
    // The newer code is already in the checkout: nothing to pull, only rebuild and relaunch
    canAutoApply = true
  } else if (commitsBehind > 0) {
    if (isDirty) {
      const sample =
        dirtyTrackedPaths.length > 0
          ? ` (${dirtyTrackedPaths.slice(0, 3).join(', ')}${dirtyTrackedPaths.length > 3 ? `, +${dirtyTrackedPaths.length - 3} more` : ''})`
          : ''
      applyBlockedReason = `Local git working tree has uncommitted changes${sample}. Commit or stash your changes before updating from Main.`
    } else if (!onMainBranch) {
      const branchLabel = currentBranch || 'detached HEAD'
      applyBlockedReason = `Currently checked out on "${branchLabel}". Switch to the main branch before auto-updating from Main.`
    } else {
      canAutoApply = true
    }
  }

  return {
    channel: 'main',
    currentVersion: identity.appVersion,
    runningVersionDisplay: identity.runningVersionDisplay,
    baseTag: identity.baseTag,
    commitsAhead: identity.commitsAhead,
    shortSha: identity.shortSha,
    isGitCheckout: true,
    updateAvailable: commitsBehind > 0,
    commitsBehind,
    targetVersion: targetSha ? `main (${targetSha})` : 'main',
    targetSha,
    targetSummary: formatCommitSummary(recentCommits),
    recentCommits,
    releaseUrl: MAIN_COMMITS_WEB_URL,
    canAutoApply,
    applyMode: 'git-rebuild',
    applyBlockedReason,
    restartRequired: restartRequired || undefined,
    companionBridgeActive: identity.companionBridgeActive,
    checkedAt
  }
}

/** Reads the full commit SHA the git checkout is on right now, or undefined when it is not a checkout. */
export async function readCheckoutHeadSha(repoDir: string, deps: UpdaterDeps = {}): Promise<string | undefined> {
  const execGit = deps.execGit || defaultExecGit
  const res = await execGit(['rev-parse', 'HEAD'], repoDir, GIT_LOCAL_TIMEOUT_MS)
  const sha = res.ok ? res.stdout.trim().toLowerCase() : ''
  return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined
}

async function checkMainChannelRemoteApi(
  identity: AppVersionInfo,
  deps: UpdaterDeps
): Promise<AppUpdateStatus> {
  const fetchFn = deps.fetchFn || fetch
  const now = deps.now || Date.now
  const checkedAt = now()
  const blockedReason =
    'Automatic Main channel updates require a local git checkout. Run from a clean git checkout to pull and rebuild, or switch to the Stable channel.'

  try {
    // Try GitHub compare API against shortSha or baseTag to get an exact commits-behind count
    const baseRef = identity.shortSha || identity.baseTag
    if (baseRef) {
      const compareUrl = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/compare/${encodeURIComponent(baseRef)}...main`
      const compareRes = await fetchJsonWithTimeout<GitHubCompareResponse>(
        compareUrl,
        identity.appVersion,
        fetchFn
      )
      if (compareRes.ok && compareRes.data && typeof compareRes.data.ahead_by === 'number') {
        const commitsBehind = Math.max(0, compareRes.data.ahead_by)
        const apiCommits = Array.isArray(compareRes.data.commits) ? compareRes.data.commits : []
        const recentCommits: UpdateCommitSummary[] = apiCommits
          .slice(-5)
          .reverse()
          .map((c) => ({
            sha: typeof c.sha === 'string' ? c.sha.slice(0, 7) : '',
            subject: typeof c.commit?.message === 'string' ? c.commit.message.split(/\r?\n/)[0].trim() : ''
          }))
          .filter((c) => Boolean(c.subject))
        const targetSha = recentCommits[0]?.sha || undefined

        return {
          channel: 'main',
          currentVersion: identity.appVersion,
          runningVersionDisplay: identity.runningVersionDisplay,
          baseTag: identity.baseTag,
          commitsAhead: identity.commitsAhead,
          shortSha: identity.shortSha,
          isGitCheckout: false,
          updateAvailable: commitsBehind > 0,
          commitsBehind,
          targetVersion: targetSha ? `main (${targetSha})` : 'main',
          targetSha,
          targetSummary: formatCommitSummary(recentCommits),
          recentCommits,
          releaseUrl: MAIN_COMMITS_WEB_URL,
          canAutoApply: false,
          applyMode: 'external',
          applyBlockedReason: commitsBehind > 0 ? blockedReason : undefined,
          companionBridgeActive: identity.companionBridgeActive,
          checkedAt
        }
      }
    }

    // Fallback: query latest commits on main directly
    const commitsRes = await fetchJsonWithTimeout<GitHubCommitItem[]>(
      COMMITS_MAIN_URL,
      identity.appVersion,
      fetchFn
    )
    if (!commitsRes.ok || !Array.isArray(commitsRes.data)) {
      return {
        channel: 'main',
        currentVersion: identity.appVersion,
        runningVersionDisplay: identity.runningVersionDisplay,
        baseTag: identity.baseTag,
        commitsAhead: identity.commitsAhead,
        shortSha: identity.shortSha,
        isGitCheckout: false,
        updateAvailable: false,
        commitsBehind: 0,
        canAutoApply: false,
        applyMode: 'external',
        companionBridgeActive: identity.companionBridgeActive,
        checkedAt,
        error: `Update check failed (HTTP ${commitsRes.status})`
      }
    }

    const recentCommits: UpdateCommitSummary[] = commitsRes.data
      .map((c) => ({
        sha: typeof c.sha === 'string' ? c.sha.slice(0, 7) : '',
        subject: typeof c.commit?.message === 'string' ? c.commit.message.split(/\r?\n/)[0].trim() : ''
      }))
      .filter((c) => Boolean(c.subject))
    const latestSha = recentCommits[0]?.sha
    const matchesCurrent = Boolean(
      identity.shortSha &&
        latestSha &&
        latestSha.toLowerCase().startsWith(identity.shortSha.toLowerCase().slice(0, 7))
    )
    const commitsBehind = matchesCurrent ? 0 : recentCommits.length > 0 ? 1 : 0

    return {
      channel: 'main',
      currentVersion: identity.appVersion,
      runningVersionDisplay: identity.runningVersionDisplay,
      baseTag: identity.baseTag,
      commitsAhead: identity.commitsAhead,
      shortSha: identity.shortSha,
      isGitCheckout: false,
      updateAvailable: commitsBehind > 0,
      commitsBehind,
      targetVersion: latestSha ? `main (${latestSha})` : 'main',
      targetSha: latestSha,
      targetSummary: formatCommitSummary(recentCommits),
      recentCommits,
      releaseUrl: MAIN_COMMITS_WEB_URL,
      canAutoApply: false,
      applyMode: 'external',
      applyBlockedReason: commitsBehind > 0 ? blockedReason : undefined,
      companionBridgeActive: identity.companionBridgeActive,
      checkedAt
    }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError'
    return {
      channel: 'main',
      currentVersion: identity.appVersion,
      runningVersionDisplay: identity.runningVersionDisplay,
      baseTag: identity.baseTag,
      commitsAhead: identity.commitsAhead,
      shortSha: identity.shortSha,
      isGitCheckout: false,
      updateAvailable: false,
      commitsBehind: 0,
      canAutoApply: false,
      applyMode: 'external',
      companionBridgeActive: identity.companionBridgeActive,
      checkedAt,
      error: isAbort ? 'Update check timed out' : err instanceof Error ? err.message : String(err)
    }
  }
}

export async function checkForAppUpdates(
  currentVersionOrOpts: string | UpdateCheckOptions,
  deps: UpdaterDeps = {}
): Promise<ReleaseUpdateStatus> {
  const opts: UpdateCheckOptions =
    typeof currentVersionOrOpts === 'string'
      ? { appVersion: currentVersionOrOpts, channel: 'stable', isPackaged: true }
      : currentVersionOrOpts

  const channel: UpdateChannel = opts.channel === 'main' ? 'main' : 'stable'
  const identity = await resolveRunningBuildIdentity(opts, deps)

  if (channel === 'main') {
    if (identity.isGitCheckout) {
      const repoDir = opts.repoDir || opts.appPath || process.cwd()
      return checkMainChannelGit(identity, repoDir, deps)
    }
    return checkMainChannelRemoteApi(identity, deps)
  }

  return checkStableChannel(identity, deps)
}

export async function applyAppUpdate(
  opts: UpdateApplyOptions,
  deps: UpdaterDeps = {}
): Promise<AppUpdateApplyResult> {
  const channel: UpdateChannel = opts.channel === 'main' ? 'main' : 'stable'
  const now = deps.now || Date.now
  const emit = (
    stage: UpdateProgressEvent['stage'],
    message: string,
    extra?: { percent?: number; error?: string }
  ): void => {
    opts.onProgress?.({
      stage,
      channel,
      message,
      percent: extra?.percent,
      error: extra?.error,
      timestamp: now()
    })
  }

  if (applyInProgress) {
    const error = 'An update is already in progress.'
    emit('error', error, { error })
    return {
      ok: false,
      applyMode: channel === 'main' ? 'git-rebuild' : 'installer',
      error
    }
  }

  applyInProgress = true
  try {
    emit('checking', channel === 'main' ? 'Refreshing origin/main…' : 'Checking latest Stable release…')
    const status = await checkForAppUpdates({ ...opts, channel }, deps)

    if (status.error) {
      emit('error', status.error, { error: status.error })
      return { ok: false, applyMode: status.applyMode, error: status.error }
    }

    if (!status.updateAvailable) {
      const msg =
        channel === 'main'
          ? 'Already up to date with origin/main.'
          : `${status.runningVersionDisplay} is already up to date.`
      emit('idle', msg)
      return { ok: false, applyMode: status.applyMode, error: msg }
    }

    if (channel === 'stable') {
      if (status.applyMode === 'installer' && status.installerDownloadUrl) {
        const downloadFn =
          deps.downloadInstaller ||
          ((url, filename, onPct) => defaultDownloadInstaller(url, filename, onPct, deps.fetchFn))
        const launchFn = deps.launchInstaller || defaultLaunchInstaller

        const fetchFn = deps.fetchFn || fetch
        const isLinuxPackage = /\.deb$/i.test(status.installerAssetName || '')

        emit('downloading', `Downloading ${status.installerAssetName || 'EveryBox installer'}…`, {
          percent: 0
        })
        // Read first: without a usable checksum (and detached signature on Linux) there is no reason to download the installer
        const expectedSha256 = await fetchPublishedSha256(
          status.checksumsDownloadUrl,
          status.installerAssetName || '',
          fetchFn
        )
        const signatureBytes = isLinuxPackage
          ? await fetchPublishedSignature(status.signatureDownloadUrl, fetchFn)
          : undefined
        const installerPath = await downloadFn(
          status.installerDownloadUrl,
          status.installerAssetName || `EveryBox-${status.latestVersion || 'Setup'}.exe`,
          (percent) => {
            emit('downloading', `Downloading ${status.installerAssetName || 'EveryBox installer'}…`, {
              percent
            })
          }
        )

        let sigPath: string | undefined
        try {
          emit('downloading', 'Checking the downloaded installer…', { percent: 100 })
          // Hash what is on disk now, since that is the file that will run
          if ((await sha256OfFile(installerPath)) !== expectedSha256) {
            throw new Error(UNVERIFIED_MESSAGES.mismatch)
          }
          if (installerPath.endsWith('.deb')) {
            try {
              if (!signatureBytes || signatureBytes.length === 0) {
                throw new Error(UNVERIFIED_MESSAGES.signatureMissing)
              }
              sigPath = join(dirname(installerPath), `${basename(installerPath)}.sig`)
              await writeFile(sigPath, signatureBytes, { flag: 'wx' })
              emit('restarting', 'Enter your password when Linux asks. EveryBox restarts when the update is installed.')
              await (deps.installPackage || defaultInstallPackage)(installerPath, sigPath, expectedSha256)
            } finally {
              await discardInstaller(installerPath, sigPath)
            }
            deps.relaunchAndExit?.()
            return { ok: true, applyMode: 'installer', relaunching: true }
          }
          emit('restarting', 'Launching installer and closing EveryBox…', { percent: 100 })
          await launchFn(installerPath)
        } catch (err) {
          await discardInstaller(installerPath, sigPath)
          throw err
        }
        deps.quitApp?.()
        return {
          ok: true,
          applyMode: 'installer',
          relaunching: true,
          installerPath
        }
      }

      if (status.releaseUrl) {
        await deps.openExternal?.(status.releaseUrl)
        emit('idle', 'Opened GitHub Release in your browser.')
        return {
          ok: true,
          applyMode: 'external',
          openedUrl: status.releaseUrl
        }
      }

      const error = 'No installer asset or release page URL was found for this release.'
      emit('error', error, { error })
      return { ok: false, applyMode: 'external', error }
    }

    // Main channel apply: requires a clean git checkout on main
    if (!status.isGitCheckout) {
      const error =
        status.applyBlockedReason ||
        'Automatic Main channel updates require a local git checkout.'
      emit('error', error, { error })
      return { ok: false, applyMode: 'external', error }
    }

    if (!status.canAutoApply) {
      const error =
        status.applyBlockedReason ||
        'Cannot apply Main update automatically from the current git state.'
      emit('error', error, { error })
      return { ok: false, applyMode: 'git-rebuild', error }
    }

    const repoDir = opts.repoDir || opts.appPath || process.cwd()
    const execGit = deps.execGit || defaultExecGit
    const runBuild = deps.runBuild || defaultRunBuild

    if (!status.restartRequired) {
      emit('pulling', `Pulling ${status.commitsBehind} commit${status.commitsBehind === 1 ? '' : 's'} from origin/main…`)
      const pullRes = await execGit(['pull', '--ff-only', 'origin', 'main'], repoDir, GIT_REMOTE_TIMEOUT_MS)
      if (!pullRes.ok) {
        const error = `git pull --ff-only failed: ${pullRes.stderr.trim() || 'branch may have diverged from origin/main.'}`
        emit('error', error, { error })
        return { ok: false, applyMode: 'git-rebuild', error }
      }
    }

    emit('building', 'Rebuilding EveryBox…')
    const buildRes = await runBuild(repoDir)
    if (!buildRes.ok) {
      const error = `Build failed after pulling updates: ${buildRes.stderr.trim() || buildRes.stdout.trim() || 'npm run build exited with an error.'}`
      emit('error', error, { error })
      return { ok: false, applyMode: 'git-rebuild', error }
    }

    emit('restarting', 'Restarting EveryBox…')
    deps.relaunchAndExit?.()
    return {
      ok: true,
      applyMode: 'git-rebuild',
      relaunching: true
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    emit('error', error, { error })
    return {
      ok: false,
      applyMode: channel === 'main' ? 'git-rebuild' : 'installer',
      error
    }
  } finally {
    applyInProgress = false
  }
}
