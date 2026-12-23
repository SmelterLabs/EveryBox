import { lstat, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { ATTACHMENT_CACHE_DIR } from './security/attachments'

export const ATTACHMENT_CACHE_MAX_AGE_MS = 24 * 60 * 60_000
export const ATTACHMENT_CACHE_MAX_BYTES = 250 * 1024 * 1024
export const ATTACHMENT_CACHE_PRUNE_INTERVAL_MS = 30 * 60_000

/** Each update download gets its own folder: this prefix plus a random suffix. */
export const UPDATE_TEMP_DIR_PREFIX = 'everybox-update-'

export const ORPHAN_TEMP_DIR_PREFIXES = [
  'everybox-ai-cli-',
  'everybox-vision-',
  'everybox-outlook-',
  'everybox-invite-',
  UPDATE_TEMP_DIR_PREFIX,
  'everybox-updates' // download folder used by earlier versions
] as const

interface CacheEntryStats {
  path: string
  bytes: number
  mtimeMs: number
}

async function measureEntry(targetPath: string): Promise<CacheEntryStats | null> {
  const info = await lstat(targetPath).catch(() => null)
  if (!info) return null
  if (!info.isDirectory()) {
    return {
      path: targetPath,
      bytes: info.size,
      mtimeMs: info.mtimeMs
    }
  }

  let bytes = 0
  let newestMtime = info.mtimeMs
  const children = await readdir(targetPath, { withFileTypes: true }).catch(() => [])
  for (const child of children) {
    const childPath = join(targetPath, child.name) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from this folder; links are not followed
    const childStats = await measureEntry(childPath)
    if (!childStats) continue
    bytes += childStats.bytes
    if (childStats.mtimeMs > newestMtime) {
      newestMtime = childStats.mtimeMs
    }
  }
  return {
    path: targetPath,
    bytes,
    mtimeMs: newestMtime
  }
}

/**
 * Prunes the attachment cache directory by both age and total size so multi-day sessions
 * never grow unboundedly. Files currently locked by another program are skipped safely.
 * Only a real folder is pruned, and a link inside it is removed without touching its target.
 */
export async function pruneAttachmentCache(
  cacheDir: string = ATTACHMENT_CACHE_DIR,
  opts?: { maxAgeMs?: number; maxBytes?: number; nowMs?: number }
): Promise<{ removedEntries: number; freedBytes: number }> {
  const maxAgeMs = opts?.maxAgeMs ?? ATTACHMENT_CACHE_MAX_AGE_MS
  const maxBytes = opts?.maxBytes ?? ATTACHMENT_CACHE_MAX_BYTES
  const nowMs = opts?.nowMs ?? Date.now()

  const root = await lstat(cacheDir).catch(() => null)
  if (!root?.isDirectory()) return { removedEntries: 0, freedBytes: 0 }

  const dirents = await readdir(cacheDir, { withFileTypes: true }).catch(() => null)
  if (!dirents || dirents.length === 0) {
    return { removedEntries: 0, freedBytes: 0 }
  }

  const entries: CacheEntryStats[] = []
  for (const dirent of dirents) {
    const stats = await measureEntry(join(cacheDir, dirent.name)) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from the cache folder; links are not followed
    if (stats) entries.push(stats)
  }

  let removedEntries = 0
  let freedBytes = 0
  const remaining: CacheEntryStats[] = []

  // Phase 1: age-based pruning
  for (const entry of entries) {
    if (nowMs - entry.mtimeMs > maxAgeMs) {
      const ok = await rm(entry.path, { recursive: true, force: true }).then(
        () => true,
        () => false
      )
      if (ok) {
        removedEntries++
        freedBytes += entry.bytes
        continue
      }
    }
    remaining.push(entry)
  }

  // Phase 2: size-based pruning (oldest first)
  let totalBytes = remaining.reduce((sum, e) => sum + e.bytes, 0)
  if (totalBytes > maxBytes) {
    remaining.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of remaining) {
      if (totalBytes <= maxBytes) break
      const ok = await rm(entry.path, { recursive: true, force: true }).then(
        () => true,
        () => false
      )
      if (ok) {
        removedEntries++
        freedBytes += entry.bytes
        totalBytes -= entry.bytes
      }
    }
  }

  return { removedEntries, freedBytes }
}

/**
 * Sweeps orphaned EveryBox temporary directories left behind by crashed or interrupted
 * AI CLI, vision, or Outlook helper processes, and installers left by finished updates.
 */
export async function sweepOrphanedTempDirs(
  baseTmpDir: string = tmpdir(),
  opts?: { prefixes?: readonly string[]; minAgeMs?: number; nowMs?: number }
): Promise<{ removed: string[] }> {
  const prefixes = opts?.prefixes ?? ORPHAN_TEMP_DIR_PREFIXES
  const minAgeMs = opts?.minAgeMs ?? 0
  const nowMs = opts?.nowMs ?? Date.now()

  const dirents = await readdir(baseTmpDir, { withFileTypes: true }).catch(() => null)
  if (!dirents || dirents.length === 0) {
    return { removed: [] }
  }

  const removed: string[] = []
  for (const dirent of dirents) {
    if (!prefixes.some((prefix) => dirent.name.startsWith(prefix))) continue
    const fullPath = join(baseTmpDir, dirent.name) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from the temp folder; removing a link leaves its target alone
    if (minAgeMs > 0) {
      const info = await lstat(fullPath).catch(() => null)
      if (!info || nowMs - info.mtimeMs < minAgeMs) continue
    }
    const ok = await rm(fullPath, { recursive: true, force: true }).then(
      () => true,
      () => false
    )
    if (ok) {
      removed.push(dirent.name)
    }
  }

  return { removed }
}
