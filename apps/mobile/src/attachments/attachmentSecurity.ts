/**
 * Mobile attachment security rules mirroring desktop `src/main/security/attachments.ts`.
 * Ensures unsafe file types are never auto-executed and filenames are sanitized before caching.
 */

export const OPENS_DIRECTLY: ReadonlySet<string> = new Set([
  '.pdf',
  '.txt',
  '.csv',
  '.docx',
  '.xlsx',
  '.pptx',
  '.doc',
  '.xls',
  '.ppt',
  '.ics',
  '.vcf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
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
  '.mkv'
])

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
const TEXT_EXTENSIONS = new Set(['.txt', '.csv', '.ics', '.vcf'])
const WINDOWS_RESERVED_FILENAME =
  /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9]|lpt[1-9])(\.|$)/i

export function extractFileExtension(filename: string): string {
  const clean = filename.trim()
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === base.length - 1) return ''
  return base.slice(dotIdx).toLowerCase()
}

export function sanitizeAttachmentFilename(raw: string | undefined): string {
  const normalized = String(raw || 'attachment').normalize('NFKC')
  const slashIdx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  let name = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  if (name.length > 180) {
    const ext = extractFileExtension(name).slice(0, 20)
    name = name.slice(0, 180 - ext.length) + ext
  }
  name = name
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/^[\s\p{Z}]+|[.\s\p{Z}]+$/gu, '')
  if (!name) return 'attachment'
  return WINDOWS_RESERVED_FILENAME.test(name) ? `_${name}` : name
}

export function isSafeToOpenDirectly(filename: string, _mimeType?: string): boolean {
  const safeName = sanitizeAttachmentFilename(filename)
  const ext = extractFileExtension(safeName)
  return ext.length > 0 && OPENS_DIRECTLY.has(ext)
}

export type AttachmentPreviewKind = 'image' | 'pdf' | 'text' | 'unsupported' | 'blocked'

export function getPreviewKind(filename: string, mimeType?: string): AttachmentPreviewKind {
  const safeName = sanitizeAttachmentFilename(filename)
  const ext = extractFileExtension(safeName)
  const mime = (mimeType || '').toLowerCase().split(';')[0].trim()

  if (!ext || !OPENS_DIRECTLY.has(ext)) {
    return 'blocked'
  }
  if (ext === '.pdf' || mime === 'application/pdf') {
    return 'pdf'
  }
  if (IMAGE_EXTENSIONS.has(ext) || (mime.startsWith('image/') && ext !== '.svg')) {
    return 'image'
  }
  if (TEXT_EXTENSIONS.has(ext) || mime === 'text/plain' || mime === 'text/csv') {
    return 'text'
  }
  return 'unsupported'
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Builds a strict, zero-script sandboxed HTML document for rendering a cached PDF via base64 data URI.
 * Script execution is disabled at both CSP and WebView level (`javaScriptEnabled={false}`).
 */
export function buildSandboxedPdfPreviewHtml(
  pdfBase64: string,
  opts: { filename: string; isDark: boolean }
): string {
  const bg = opts.isDark ? '#181c25' : '#f4f6fa'
  const fg = opts.isDark ? '#dfe2ef' : '#111827'
  const safeBase64 = pdfBase64.replace(/[^A-Za-z0-9+/=]/g, '')
  const safeName = escapeHtml(sanitizeAttachmentFilename(opts.filename))
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; object-src data:; frame-src data:; img-src data:;" />
<title>${safeName}</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: ${bg}; color: ${fg}; font-family: system-ui, -apple-system, sans-serif; overflow: hidden; }
  embed, iframe, object { width: 100%; height: 100%; border: 0; display: block; }
  .fallback { padding: 24px; text-align: center; font-size: 14px; line-height: 1.5; }
</style>
</head>
<body>
  <object data="data:application/pdf;base64,${safeBase64}#toolbar=0&navpanes=0" type="application/pdf">
    <div class="fallback">
      <p><strong>${safeName}</strong></p>
      <p>PDF cached offline. Use Open in App or Share to view in your PDF reader.</p>
    </div>
  </object>
</body>
</html>`
}

/**
 * Builds a strict, zero-script sandboxed HTML document for plain-text / CSV preview.
 */
export function buildSandboxedTextPreviewHtml(
  content: string,
  opts: { filename: string; isDark: boolean }
): string {
  const bg = opts.isDark ? '#181c25' : '#ffffff'
  const fg = opts.isDark ? '#dfe2ef' : '#111827'
  const safeName = escapeHtml(sanitizeAttachmentFilename(opts.filename))
  const truncated = content.length > 200_000 ? `${content.slice(0, 200_000)}\n\n[Preview truncated]` : content
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline';" />
<title>${safeName}</title>
<style>
  html, body { margin: 0; padding: 14px; background: ${bg}; color: ${fg}; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.55; }
  pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body><pre>${escapeHtml(truncated)}</pre></body>
</html>`
}
