import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { describe, expect, it } from 'vitest'
import { isAppRendererFile, isAppRendererUrl } from '../src/main/security/navigation'

const rendererDir = resolve('install', 'resources', 'app.asar', 'out', 'renderer')
const indexPath = join(rendererDir, 'index.html')
const indexUrl = pathToFileURL(indexPath).href
// The same path as seen on a network share: file://server/<path>
const onShare = (url: string): string => url.replace('file:///', 'file://fileserver/')

describe('isAppRendererUrl', () => {
  it('accepts the packaged page, with or without a query', () => {
    expect(isAppRendererUrl(indexUrl, indexPath)).toBe(true)
    expect(isAppRendererUrl(`${indexUrl}?popoutThread=abc`, indexPath)).toBe(true)
  })

  it('rejects the same path served from a network share', () => {
    expect(isAppRendererUrl(onShare(indexUrl), indexPath)).toBe(false)
  })

  it('rejects other files, including ones beside or under the app folder', () => {
    expect(isAppRendererUrl(pathToFileURL(join(rendererDir, 'other.html')).href, indexPath)).toBe(false)
    expect(isAppRendererUrl(pathToFileURL(join(rendererDir, 'assets', 'index.html')).href, indexPath)).toBe(false)
    expect(isAppRendererUrl(pathToFileURL(`${rendererDir}-evil/index.html`).href, indexPath)).toBe(false)
  })

  it('rejects web pages, malformed URLs and undecodable paths', () => {
    expect(isAppRendererUrl('https://example.com/index.html', indexPath)).toBe(false)
    expect(isAppRendererUrl('', indexPath)).toBe(false)
    expect(isAppRendererUrl('not a url', indexPath)).toBe(false)
    expect(isAppRendererUrl('file:///%E0%A4%A/index.html', indexPath)).toBe(false)
  })

  // An empty host does not make a URL local: the path part can itself spell a network
  // location, and ".." would then appear to walk back into the install folder.
  it('rejects a network path written inside the path part', () => {
    const pathPart = new URL(indexUrl).pathname.replace(/^\/([A-Za-z]:)?/, '')
    for (const prefix of ['%5C%5Cfileserver%5Cshare%5C..%5C..%5C', '%2F%2Ffileserver%2Fshare%2F..%2F..%2F', '%5c%5cfileserver%5cshare%5c..%5c..%5c']) {
      const url = `file:///${prefix}${pathPart}`
      expect(isAppRendererUrl(url, indexPath)).toBe(false)
      expect(isAppRendererFile(url, rendererDir)).toBe(false)
    }
    expect(isAppRendererUrl(`file:////fileserver/share/${pathPart}`, indexPath)).toBe(false)
  })

  it.runIf(process.platform === 'win32')('rejects a path with no drive letter on Windows', () => {
    const driveless = `file:///${new URL(indexUrl).pathname.replace(/^\/[A-Za-z]:\//, '')}`
    expect(isAppRendererUrl(driveless, indexPath)).toBe(false)
    expect(isAppRendererFile(driveless, rendererDir)).toBe(false)
  })

  it('accepts only the dev server origin in development', () => {
    expect(isAppRendererUrl('http://localhost:5173/?popoutThread=a', indexPath, 'http://localhost:5173')).toBe(true)
    expect(isAppRendererUrl('http://localhost:5174/', indexPath, 'http://localhost:5173')).toBe(false)
    expect(isAppRendererUrl('http://localhost:5173/', indexPath)).toBe(false)
  })
})

describe('isAppRendererFile', () => {
  it('allows files inside the app folder', () => {
    expect(isAppRendererFile(indexUrl, rendererDir)).toBe(true)
    expect(isAppRendererFile(pathToFileURL(join(rendererDir, 'assets', 'index-abc.js')).href, rendererDir)).toBe(true)
  })

  it('blocks network shares, even when the path mirrors the app folder', () => {
    expect(isAppRendererFile('file://fileserver/share/a.png', rendererDir)).toBe(false)
    expect(isAppRendererFile(onShare(indexUrl), rendererDir)).toBe(false)
  })

  it('blocks local files outside the app folder', () => {
    expect(isAppRendererFile(pathToFileURL(resolve('elsewhere', 'photo.jpg')).href, rendererDir)).toBe(false)
    expect(isAppRendererFile(pathToFileURL(`${rendererDir}-evil/a.js`).href, rendererDir)).toBe(false)
    expect(isAppRendererFile(pathToFileURL(join(rendererDir, '..', 'main', 'index.js')).href, rendererDir)).toBe(false)
  })
})
