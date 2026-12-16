import React, { useEffect, useMemo, useState } from 'react'
import {
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderDown,
  FolderOpen,
  Paperclip
} from 'lucide-react'
import { ContextMenu, type ContextMenuState } from './ContextMenu'
import type { Attachment, Folder } from '../../../shared/types'
import { resolveAttachmentExtension } from '../../../shared/attachmentUtils'
import { displayFileName } from '../utils/displayText'

interface AttachmentBarProps {
  attachments: Attachment[]
  accountId: string
  remoteMessageId?: string
  folderRole?: Folder['role']
  folderName?: string
  onToast?: (msg: string, undo?: () => Promise<void>, durationMs?: number) => void
  className?: string
}

// Fixed safe document, media, and archive extensions eligible for OS file-icon probing.
// Executables, shortcuts, installers, scripts, icon/cursor resources, macro docs, and HTML/SVG
// never invoke Windows SHGetFileInfo and render bundled icons instead.
export const SAFE_OS_ICON_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.txt',
  '.md',
  '.csv',
  '.rtf',
  '.doc',
  '.docx',
  '.odt',
  '.xls',
  '.xlsx',
  '.ods',
  '.ppt',
  '.pptx',
  '.odp',
  '.ics',
  '.vcf',
  '.eml',
  '.json',
  '.xml',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.avif',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.avi',
  '.mkv',
  '.zip',
  '.7z',
  '.rar',
  '.tar',
  '.gz',
  '.tgz'
])

const MAX_OS_ICON_CACHE_ENTRIES = 64

// Renderer-side LRU cache of native OS file icons keyed by dotted extension (e.g. ".pdf" -> PNG data URL)
const osIconCache = new Map<string, string | null>()
const osIconInFlight = new Map<string, Promise<string | null>>()

function getOsIconCached(ext: string): string | null | undefined {
  if (!osIconCache.has(ext)) return undefined
  const value = osIconCache.get(ext) ?? null
  osIconCache.delete(ext)
  osIconCache.set(ext, value)
  return value
}

function setOsIconCached(ext: string, value: string | null): void {
  if (osIconCache.has(ext)) {
    osIconCache.delete(ext)
  } else if (osIconCache.size >= MAX_OS_ICON_CACHE_ENTRIES) {
    const oldest = osIconCache.keys().next().value
    if (oldest !== undefined) osIconCache.delete(oldest)
  }
  osIconCache.set(ext, value)
}

export function clearAttachmentOsIconCache(): void {
  osIconCache.clear()
  osIconInFlight.clear()
}

function fetchOsFileIcon(rawExt: string): Promise<string | null> {
  const ext = rawExt.trim().toLowerCase()
  if (!ext || !SAFE_OS_ICON_EXTENSIONS.has(ext)) return Promise.resolve(null)
  const cached = getOsIconCached(ext)
  if (cached !== undefined) return Promise.resolve(cached)
  const existing = osIconInFlight.get(ext)
  if (existing) return existing
  const getter = window.glassmail?.getFileIcon
  if (typeof getter !== 'function') return Promise.resolve(null)
  const promise = getter(ext)
    .then((url) => {
      const normalized = url || null
      setOsIconCached(ext, normalized)
      return normalized
    })
    .catch(() => {
      setOsIconCached(ext, null)
      return null
    })
    .finally(() => {
      osIconInFlight.delete(ext)
    })
  osIconInFlight.set(ext, promise)
  return promise
}

function getFileVisual(extWithDot: string): {
  extBadge: string
  bg: string
  color: string
  Icon: React.ComponentType<{ size?: number; style?: React.CSSProperties }>
} {
  const ext = extWithDot.replace(/^\./, '').toLowerCase()
  if (ext === 'pdf') {
    return { extBadge: '.PDF', bg: 'rgba(239, 68, 68, 0.12)', color: '#ef4444', Icon: FileText }
  }
  if (['xls', 'xlsx', 'xlsm', 'csv', 'ods'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(16, 185, 129, 0.12)', color: '#10b981', Icon: FileSpreadsheet }
  }
  if (['doc', 'docx', 'rtf', 'odt', 'txt', 'md'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(59, 130, 246, 0.12)', color: '#3b82f6', Icon: FileText }
  }
  if (['ppt', 'pptx', 'key'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(249, 115, 22, 0.12)', color: '#f97316', Icon: FileText }
  }
  if (['html', 'htm', 'xml', 'json', 'eml', 'ics', 'vcf'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(14, 165, 233, 0.12)', color: '#0ea5e9', Icon: FileCode2 }
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'avif'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(168, 85, 247, 0.12)', color: '#a855f7', Icon: FileImage }
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
    return { extBadge: `.${ext.toUpperCase()}`, bg: 'rgba(245, 158, 11, 0.12)', color: '#f59e0b', Icon: FileArchive }
  }
  return {
    extBadge: ext ? `.${ext.toUpperCase()}` : 'FILE',
    bg: 'var(--accent-soft)',
    color: 'var(--accent)',
    Icon: Paperclip
  }
}

function formatDisplayFilename(filename: string, extWithDot: string): string {
  const clean = displayFileName(filename)
  if (!extWithDot) return clean
  if (clean.toLowerCase().endsWith(extWithDot.toLowerCase())) return clean
  // Legacy unnamed IMAP attachments (e.g. "attachment-0") had no extension; show the real extension
  const lastDot = clean.lastIndexOf('.')
  if (lastDot <= 0) {
    return `${clean}${extWithDot}`
  }
  return clean
}

function formatBytes(size: number): string {
  if (!size || size <= 0) return ''
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(size / 1024))} KB`
}

export const AttachmentBar: React.FC<AttachmentBarProps> = ({
  attachments,
  accountId,
  remoteMessageId,
  folderRole,
  folderName,
  onToast,
  className = ''
}) => {
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const visible = useMemo(() => attachments.filter((a) => !a.isInline), [attachments])
  const uniqueExts = useMemo(
    () =>
      Array.from(
        new Set(
          visible
            .map((a) => resolveAttachmentExtension(a.filename, a.mimeType))
            .filter((ext) => Boolean(ext) && SAFE_OS_ICON_EXTENSIONS.has(ext))
        )
      ),
    [visible]
  )
  const [osIcons, setOsIcons] = useState<Record<string, string | null>>(() => {
    const initial: Record<string, string | null> = {}
    for (const ext of uniqueExts) {
      const cached = getOsIconCached(ext)
      if (cached !== undefined) initial[ext] = cached
    }
    return initial
  })

  useEffect(() => {
    let cancelled = false
    const missing = uniqueExts.filter((ext) => !osIconCache.has(ext))
    if (missing.length === 0) {
      setOsIcons((prev) => {
        let changed = false
        const next = { ...prev }
        for (const ext of uniqueExts) {
          const cached = getOsIconCached(ext) ?? null
          if (next[ext] !== cached) {
            next[ext] = cached
            changed = true
          }
        }
        return changed ? next : prev
      })
      return
    }
    void Promise.all(missing.map(async (ext) => [ext, await fetchOsFileIcon(ext)] as const)).then((entries) => {
      if (cancelled) return
      setOsIcons((prev) => {
        const next = { ...prev }
        for (const [ext, url] of entries) next[ext] = url
        return next
      })
    })
    return () => {
      cancelled = true
    }
  }, [uniqueExts])

  if (visible.length === 0) return null

  const totalBytes = visible.reduce((sum, a) => sum + (a.size || 0), 0)
  const totalSizeStr = formatBytes(totalBytes)

  const buildPayload = (att: Attachment) => ({
    accountId,
    filename: att.filename,
    mimeType: att.mimeType,
    localPath: att.localPath,
    remoteMessageId,
    remoteAttachmentId: att.remoteAttachmentId,
    folderRole,
    folderName
  })

  const labelFor = (att: Attachment) =>
    formatDisplayFilename(att.filename, resolveAttachmentExtension(att.filename, att.mimeType))

  const handleOpen = async (att: Attachment) => {
    const label = labelFor(att)
    onToast?.(`Opening ${label}…`, undefined, 2500)
    const res = await window.glassmail.openAttachment(buildPayload(att))
    if (!res.ok) {
      onToast?.(res.error || `Could not open ${label}`, undefined, 4500)
    }
  }

  const handleDownload = async (att: Attachment, revealInFolder = false) => {
    const label = labelFor(att)
    onToast?.(`Downloading ${label}…`, undefined, 2500)
    const res = await window.glassmail.downloadAttachment({
      ...buildPayload(att),
      revealInFolder
    })
    if (res.ok) {
      onToast?.(
        revealInFolder
          ? `Saved ${displayFileName(res.filename || label)} to Downloads`
          : `Downloaded ${displayFileName(res.filename || label)} to Downloads`,
        undefined,
        3500
      )
    } else {
      onToast?.(res.error || `Could not download ${label}`, undefined, 4500)
    }
  }

  const handleSaveAs = async (att: Attachment) => {
    const label = labelFor(att)
    const res = await window.glassmail.saveAttachmentAs(buildPayload(att))
    if (res.cancelled) return
    if (res.ok) {
      onToast?.(`Saved ${label}`, undefined, 3000)
    } else {
      onToast?.(res.error || `Could not save ${label}`, undefined, 4500)
    }
  }

  const handleSaveAll = async () => {
    const res = await window.glassmail.saveAllAttachments(visible.map(buildPayload))
    if (res.cancelled) return
    if (res.ok) {
      onToast?.(
        `Saved ${res.savedCount || visible.length} attachment${(res.savedCount || visible.length) === 1 ? '' : 's'}`,
        undefined,
        3500
      )
    } else {
      onToast?.(res.error || 'Could not save attachments', undefined, 4500)
    }
  }

  const openCardMenu = (e: React.MouseEvent, att: Attachment) => {
    e.preventDefault()
    e.stopPropagation()
    const label = labelFor(att)
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { type: 'header', label },
        {
          label: 'Open',
          icon: <ExternalLink size={13} />,
          onClick: () => void handleOpen(att)
        },
        {
          label: 'Download to Downloads',
          icon: <Download size={13} />,
          onClick: () => void handleDownload(att, false)
        },
        {
          label: 'Save As…',
          icon: <FolderDown size={13} />,
          onClick: () => void handleSaveAs(att)
        },
        {
          label: 'Download & Show in Folder',
          icon: <FolderOpen size={13} />,
          onClick: () => void handleDownload(att, true)
        },
        { type: 'separator' },
        {
          label: 'Copy filename',
          icon: <Copy size={13} />,
          onClick: async () => {
            await window.glassmail.copyText(label, 'Copied filename')
            onToast?.(`Copied "${label}"`, undefined, 2500)
          }
        }
      ]
    })
  }

  return (
    <div
      className={`rounded-xl border p-3.5 ${className}`}
      style={{
        background: 'color-mix(in srgb, var(--bg-elevated) 72%, var(--bg-main))',
        borderColor: 'var(--border-subtle)'
      }}
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div
          className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Paperclip size={13} style={{ color: 'var(--accent)' }} />
          <span>
            {visible.length} {visible.length === 1 ? 'Attachment' : 'Attachments'}
            {totalSizeStr ? ` · ${totalSizeStr}` : ''}
          </span>
        </div>
        {visible.length > 1 && (
          <button
            type="button"
            onClick={() => void handleSaveAll()}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition hover:border-[var(--accent)] hover:bg-[var(--bg-hover)]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)'
            }}
            title="Save all attachments to a folder"
          >
            <FolderDown size={13} style={{ color: 'var(--accent)' }} />
            <span>Save all…</span>
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-2.5">
        {visible.map((att) => {
          const extWithDot = resolveAttachmentExtension(att.filename, att.mimeType)
          const { extBadge, bg, color, Icon } = getFileVisual(extWithDot)
          const nativeIconUrl = extWithDot ? osIcons[extWithDot] : null
          const shownName = formatDisplayFilename(att.filename, extWithDot)
          const sizeStr = formatBytes(att.size)

          return (
            <div
              key={att.id}
              onContextMenu={(e) => openCardMenu(e, att)}
              className="group flex min-w-[260px] max-w-[380px] items-center overflow-hidden rounded-xl border transition hover:border-[var(--accent)] hover:shadow-sm"
              style={{ background: 'var(--bg-main)', borderColor: 'var(--border-strong)' }}
            >
              {/* Primary click area: Open file */}
              <button
                type="button"
                onClick={() => void handleOpen(att)}
                className="flex min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5 text-left transition hover:bg-[var(--bg-hover)]"
                title={`Click to open ${shownName} (right-click for more options)`}
              >
                <div
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border"
                  style={{
                    background: nativeIconUrl
                      ? 'color-mix(in srgb, var(--bg-elevated) 65%, var(--bg-main))'
                      : bg,
                    borderColor: nativeIconUrl ? 'var(--border-subtle)' : 'transparent'
                  }}
                >
                  {nativeIconUrl ? (
                    <img
                      src={nativeIconUrl}
                      alt={extBadge}
                      className="h-7 w-7 object-contain"
                      draggable={false}
                    />
                  ) : (
                    <Icon size={20} style={{ color }} />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate text-[13.5px] font-semibold leading-snug"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {shownName}
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-[11px] font-medium">
                    <span
                      className="inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none tracking-tight"
                      style={{ background: bg, color }}
                    >
                      {extBadge}
                    </span>
                    {sizeStr && <span style={{ color: 'var(--text-muted)' }}>{sizeStr}</span>}
                  </div>
                </div>
              </button>

              {/* Dedicated Download & Save As buttons */}
              <div
                className="flex shrink-0 items-center gap-0.5 self-stretch border-l px-1.5"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleDownload(att, false)
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-lg transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                  title="Download to Downloads folder"
                  aria-label={`Download ${shownName}`}
                >
                  <Download size={15} />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleSaveAs(att)
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-lg transition hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-secondary)' }}
                  title="Save As…"
                  aria-label={`Save ${shownName} as`}
                >
                  <FolderDown size={15} />
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {contextMenu && <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />}
    </div>
  )
}
