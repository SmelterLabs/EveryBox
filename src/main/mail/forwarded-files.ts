import { createHash } from 'crypto'
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm } from 'fs/promises'
import { join, sep } from 'path'
import type { ComposerAttachment, Folder } from '../../shared/types'
import type { GlassmailDB } from '../db/database'
import { sanitizeAttachmentFilename } from '../security/attachments'

const UNUSED_FILE_MAX_AGE_MS = 2 * 24 * 60 * 60_000
export const DRAFT_DISCARD_RELEASE_DELAY_MS = 15_000

type ForwardOf = NonNullable<ComposerAttachment['forwardOf']>

export interface ForwardedFileSource {
  accountId: string
  filename: string
  mimeType?: string
  localPath?: string
  remoteMessageId: string
  remoteAttachmentId?: string
  folderRole: Folder['role']
  folderName?: string
}

/**
 * The files of forwarded emails. A forward names the stored attachment it carries; this fetches the
 * file once and keeps it in the app's data folder, so it can still be sent after the original was
 * archived or deleted, from another account, or by a draft or scheduled message after a restart.
 */
export class ForwardedFiles {
  private readonly fetching = new Map<string, Promise<string>>()
  private readonly pendingReleases = new Set<ReturnType<typeof setTimeout>>()

  constructor(
    private readonly db: GlassmailDB,
    private readonly dir: string,
    private readonly resolve: (
      source: ForwardedFileSource
    ) => Promise<{ ok: true; filePath: string } | { ok: false; error: string }>
  ) {}

  /** Whether a real path is one of the kept files, which came from email and not from the person's disk. */
  async holds(filePath: string): Promise<boolean> {
    const root = await realpath(this.dir).catch(() => null)
    return root !== null && filePath.startsWith(`${root}${sep}`)
  }

  /** The real path of the kept file, fetched now if it is not here yet. */
  keep(ref: ForwardOf): Promise<string> {
    const key = createHash('sha256').update(JSON.stringify([ref.messageId, ref.attachmentId])).digest('hex').slice(0, 32)
    const running = this.fetching.get(key)
    if (running) return running
    const started = this.fetch(key, ref).finally(() => this.fetching.delete(key))
    this.fetching.set(key, started)
    return started
  }

  private async fetch(key: string, ref: ForwardOf): Promise<string> {
    const folder = join(this.dir, key) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the key is a hex digest
    const [kept] = await readdir(folder).catch(() => [])
    if (kept) return realpath(join(folder, kept)) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from this folder

    const row = this.db.db
      .prepare(
        `SELECT m.account_id, m.remote_id, m.folder_role, m.folder_name,
                a.filename, a.mime_type, a.local_path, a.remote_attachment_id
         FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE a.id = ? AND a.message_id = ?`
      )
      .get(ref.attachmentId, ref.messageId) as Record<string, string | null> | undefined
    if (!row) throw new Error('The original email is no longer stored. Open it again and forward it from there.')
    const resolved = await this.resolve({
      accountId: row.account_id!,
      filename: row.filename!,
      mimeType: row.mime_type ?? undefined,
      localPath: row.local_path ?? undefined,
      remoteMessageId: row.remote_id!,
      remoteAttachmentId: row.remote_attachment_id ?? undefined,
      folderRole: row.folder_role as Folder['role'],
      folderName: row.folder_name ?? undefined
    })
    if (!resolved.ok) throw new Error(resolved.error)

    // Copied beside its folder and then moved in, so a copy that stops halfway is never taken for the file
    await mkdir(folder, { recursive: true })
    const partial = `${folder}.part`
    const target = join(folder, sanitizeAttachmentFilename(row.filename!)) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the sanitized name has no separators
    await copyFile(resolved.filePath, partial)
    await rename(partial, target)
    return realpath(target)
  }

  /** The attachments with every forwarded file on disk, or why one of them could not be had. */
  async attach(
    attachments: ComposerAttachment[]
  ): Promise<{ ok: true; attachments: ComposerAttachment[] } | { ok: false; error: string }> {
    const ready: ComposerAttachment[] = []
    for (const att of attachments) {
      if (att.localPath || !att.forwardOf) {
        ready.push(att)
        continue
      }
      try {
        ready.push({ ...att, localPath: await this.keep(att.forwardOf) })
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return { ok: false, error: `Could not get "${att.filename}" from the original email: ${reason}` }
      }
    }
    return { ok: true, attachments: ready }
  }

  /**
   * Immediately removes kept forwarded-file folders for any candidate path no longer
   * referenced by any draft or scheduled email in `draft_authorized_attachments`.
   * Only entries strictly inside `this.dir` are eligible; user files elsewhere are untouched.
   */
  async releaseOrphaned(candidatePaths: readonly string[]): Promise<void> {
    if (candidatePaths.length === 0) return
    const root = await realpath(this.dir).catch(() => null)
    if (!root) return
    const prefix = `${root}${sep}`
    const prefixLower = process.platform === 'win32' ? prefix.toLowerCase() : prefix
    const seenFolders = new Set<string>()
    for (const candidate of candidatePaths) {
      if (!candidate) continue
      const resolved = await realpath(candidate).catch(() => null)
      if (!resolved) continue
      const resolvedCmp = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (!resolvedCmp.startsWith(prefixLower)) continue
      // Check both canonical realpath and the original stored spelling (e.g., Windows 8.3 short paths)
      if (
        this.db.isDraftAttachmentPathAuthorized(resolved) ||
        (candidate !== resolved && this.db.isDraftAttachmentPathAuthorized(candidate))
      ) {
        continue
      }
      const rel = resolved.slice(prefix.length)
      const topDir = rel.split(sep)[0]
      if (!topDir || topDir === '.' || topDir === '..' || seenFolders.has(topDir)) continue
      seenFolders.add(topDir)
      await rm(join(root, topDir), { recursive: true, force: true }).catch(() => undefined) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- topDir is a single path segment inside realpath(this.dir)
    }
  }

  /**
   * Schedules orphaned forwarded-file cleanup after the composer's Undo window passes,
   * so clicking Undo after discarding a draft can still restore and re-authorize its files.
   */
  scheduleReleaseOrphaned(
    candidatePaths: readonly string[],
    delayMs: number = DRAFT_DISCARD_RELEASE_DELAY_MS
  ): void {
    if (candidatePaths.length === 0) return
    const snapshot = [...candidatePaths]
    const timer = setTimeout(() => {
      this.pendingReleases.delete(timer)
      void this.releaseOrphaned(snapshot).catch(() => undefined)
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.pendingReleases.add(timer)
  }

  /** Cancels any pending delayed cleanup timers (for shutdown or tests). */
  cancelPendingReleases(): void {
    for (const timer of this.pendingReleases) clearTimeout(timer)
    this.pendingReleases.clear()
  }

  /** Removes files no saved draft or scheduled message holds, once they are two days old. */
  async sweep(nowMs: number = Date.now()): Promise<void> {
    for (const name of await readdir(this.dir).catch(() => [])) {
      const entry = join(this.dir, name) // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from this folder
      const info = await lstat(entry).catch(() => null)
      if (!info || nowMs - info.mtimeMs < UNUSED_FILE_MAX_AGE_MS) continue
      const [file] = await readdir(entry).catch(() => [])
      const rawPath = file ? join(entry, file) : null // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a name read from this folder
      const path = rawPath ? await realpath(rawPath).catch(() => null) : null
      if (
        (path && this.db.isDraftAttachmentPathAuthorized(path)) ||
        (rawPath && rawPath !== path && this.db.isDraftAttachmentPathAuthorized(rawPath))
      ) {
        continue
      }
      await rm(entry, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
