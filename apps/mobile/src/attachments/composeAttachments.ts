export const MAX_OUTBOUND_ATTACHMENT_BYTES = 25 * 1024 * 1024 // 25 MB
export const GRAPH_UPLOAD_SESSION_THRESHOLD_BYTES = 3 * 1024 * 1024 // 3 MB

export interface ComposeAttachmentItem {
  id: string
  filename: string
  mimeType: string
  sizeBytes: number
  localPath?: string | null
  source: 'picked' | 'forwarded'
  included: boolean
  sourceAttachmentId?: string | null
  originalLocalPath?: string | null
  originalSizeBytes?: number
  compressed?: boolean
}

export interface OutboundAttachmentData {
  filename: string
  mimeType: string
  sizeBytes: number
  localPath?: string
  contentBase64?: string
}

export interface AttachmentBudgetSummary {
  totalBytes: number
  maxBytes: number
  remainingBytes: number
  percentUsed: number
  includedCount: number
  isOverLimit: boolean
}

export function formatBytesLabel(bytes: number): string {
  const safe = Math.max(0, Number(bytes) || 0)
  if (safe < 1024) return `${safe} B`
  if (safe < 1024 * 1024) return `${Math.max(1, Math.round(safe / 1024))} KB`
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`
}

export function computeAttachmentBudget(
  items: ReadonlyArray<Pick<ComposeAttachmentItem, 'sizeBytes' | 'included'>>,
  maxBytes = MAX_OUTBOUND_ATTACHMENT_BYTES
): AttachmentBudgetSummary {
  let totalBytes = 0
  let includedCount = 0
  for (const item of items) {
    if (!item.included) continue
    totalBytes += Math.max(0, Number(item.sizeBytes) || 0)
    includedCount += 1
  }
  const remainingBytes = Math.max(0, maxBytes - totalBytes)
  const percentUsed = maxBytes > 0 ? Math.min(100, Math.round((totalBytes / maxBytes) * 100)) : 0
  return {
    totalBytes,
    maxBytes,
    remainingBytes,
    percentUsed,
    includedCount,
    isOverLimit: totalBytes > maxBytes
  }
}

export function isCompressibleImage(mimeType?: string, filename?: string): boolean {
  const mime = (mimeType || '').toLowerCase()
  if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png' || mime === 'image/webp') {
    return true
  }
  const lower = (filename || '').toLowerCase()
  return (
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp')
  )
}
