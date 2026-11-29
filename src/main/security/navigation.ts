import { resolve, sep } from 'path'

// Local path named by a file: URL, or null when the URL is not a plain local file.
// A file: URL with a host (file://server/share/...) is a network share, never the app.
function localFilePath(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl)) return null
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'file:' || parsed.host !== '') return null
  let pathname: string
  try {
    pathname = decodeURIComponent(parsed.pathname)
  } catch {
    return null
  }
  return resolve(pathname.replace(/^\/([A-Za-z]:)/, '$1'))
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

// True only for the app's own page: the dev server origin, or the packaged index.html
// (rendererIndexPath is the app's own absolute path, never caller input).
// Used both to allow a window navigation and to accept an IPC call, so it must not
// match anything email content can point a link at.
export function isAppRendererUrl(rawUrl: string, rendererIndexPath: string, devOrigin?: string): boolean {
  if (devOrigin && URL.canParse(rawUrl) && new URL(rawUrl).origin === devOrigin) return true
  const target = localFilePath(rawUrl)
  return target !== null && samePath(target, rendererIndexPath)
}

// True for files the packaged page is allowed to load: only those inside its own folder
// (rendererDir is the app's own absolute path).
export function isAppRendererFile(rawUrl: string, rendererDir: string): boolean {
  const target = localFilePath(rawUrl)
  if (target === null) return false
  const root = rendererDir + sep
  return process.platform === 'win32'
    ? target.toLowerCase().startsWith(root.toLowerCase())
    : target.startsWith(root)
}
