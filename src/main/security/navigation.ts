import { sep } from 'path'
import { fileURLToPath } from 'url'

// Local path named by a file: URL, or null when the URL is not a plain local file.
// A file: URL with a host (file://server/share/...) is a network share, never the app.
// Node's own converter does the work because it refuses the shapes that a browser and a
// path library read differently: encoded slashes or backslashes (which can spell a
// network path inside the path part) and, on Windows, paths without a drive letter.
function localFilePath(rawUrl: string): string | null {
  if (!URL.canParse(rawUrl)) return null
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'file:' || parsed.host !== '') return null
  try {
    return fileURLToPath(parsed)
  } catch {
    return null
  }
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
