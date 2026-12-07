import { extname } from 'path'
import { describe, expect, it } from 'vitest'
import { OPENS_DIRECTLY, attachmentCacheKey, sanitizeAttachmentFilename } from '../src/main/security/attachments'
import { extensionFromMimeType, resolveAttachmentExtension } from '../src/shared/attachmentUtils'

// Windows drops trailing dots and spaces when it opens a path; other blanks hide the real type
const unsafeEnding = /[.\s\p{Z}\p{Cf}]$/u

describe('sanitizeAttachmentFilename', () => {
  it.each([
    ['a dot', 'invoice.exe.'],
    ['a space', 'invoice.exe '],
    ['a dot and a no-break space', 'invoice.exe.\u00A0'],
    ['a dot and a zero-width no-break space', 'invoice.exe.\uFEFF'],
    ['a zero-width space', 'invoice.exe\u200B'],
    ['a full-width full stop', 'invoice.exe\uFF0E'],
    ['a mix of dots and blanks', 'invoice.exe . \u00A0.\uFEFF\u3000']
  ])('removes %s from the end so the checked type is the type on disk', (_label, raw) => {
    expect(sanitizeAttachmentFilename(raw)).toBe('invoice.exe')
  })

  it.each([
    ['spaces', ' '],
    ['no-break spaces', '\u00A0'],
    ['ideographic spaces', '\u3000'],
    ['zero-width no-break spaces', '\uFEFF']
  ])('keeps a clean ending when a long name is cut inside an extension padded with %s', (_label, filler) => {
    const name = sanitizeAttachmentFilename(`${'a'.repeat(200)}.exe${filler.repeat(20)}x`)
    expect(name.length).toBeLessThanOrEqual(180)
    expect(name).not.toMatch(unsafeEnding)
    expect(extname(name)).toBe('.exe')
  })

  it('removes control and direction-override characters', () => {
    expect(sanitizeAttachmentFilename('invoice\u202Efdp.exe')).toBe('invoicefdp.exe')
    expect(sanitizeAttachmentFilename('in\u0007voice.pdf')).toBe('invoice.pdf')
  })

  it('keeps ordinary names as they are', () => {
    expect(sanitizeAttachmentFilename('Quarterly report (final).pdf')).toBe('Quarterly report (final).pdf')
    expect(sanitizeAttachmentFilename('r\u00E9sum\u00E9.docx')).toBe('r\u00E9sum\u00E9.docx')
  })

  it('falls back to a plain name and avoids reserved device names', () => {
    expect(sanitizeAttachmentFilename('...')).toBe('attachment')
    expect(sanitizeAttachmentFilename(' \u00A0\uFEFF')).toBe('attachment')
    expect(sanitizeAttachmentFilename(undefined)).toBe('attachment')
    expect(sanitizeAttachmentFilename('CON.txt')).toBe('_CON.txt')
    expect(sanitizeAttachmentFilename('a<b>:c.txt')).toBe('a_b__c.txt')
  })
})

describe('OPENS_DIRECTLY', () => {
  it('opens common documents, images, audio, video and text', () => {
    for (const ext of ['.pdf', '.docx', '.xlsx', '.pptx', '.txt', '.csv', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp3', '.wav', '.mp4', '.mov']) {
      expect(OPENS_DIRECTLY.has(ext), ext).toBe(true)
    }
  })

  it('opens older Office documents, which Office shows in Protected View', () => {
    for (const ext of ['.doc', '.xls', '.ppt']) expect(OPENS_DIRECTLY.has(ext)).toBe(true)
  })

  it('opens calendar invites and contact cards', () => {
    for (const ext of ['.ics', '.vcf']) expect(OPENS_DIRECTLY.has(ext)).toBe(true)
  })

  it('does not open macro documents, shortcuts, scripts, installers, web pages or archives', () => {
    const blocked = [
      '.docm', '.xlsm', '.pptm', '.dotm', '.xlam', '.rtf', '.one', '.xll',
      '.lnk', '.url', '.website', '.library-ms', '.search-ms', '.searchconnector-ms', '.settingcontent-ms',
      '.theme', '.themepack', '.rdp', '.ps1', '.bat', '.cmd', '.js', '.vbs', '.wsf', '.hta', '.jar', '.py',
      '.exe', '.msi', '.msp', '.msix', '.appx', '.appinstaller', '.application', '.appref-ms', '.dll', '.cpl', '.reg',
      '.html', '.htm', '.xhtml', '.svg', '.mht', '.mhtml', '.xml',
      '.zip', '.7z', '.rar', '.cab', '.iso', '.img', '.vhd', '.vhdx', '', '.'
    ]
    for (const ext of blocked) {
      expect(OPENS_DIRECTLY.has(ext), ext).toBe(false)
    }
  })
})

describe('attachmentCacheKey', () => {
  const base = { accountId: 'acc-1', remoteMessageId: 'msg-1', remoteAttachmentId: '1', folderRole: 'inbox', filename: 'invoice.pdf' }

  it('differs for the same file name in another account, message, folder or attachment', () => {
    const variants = [
      base,
      { ...base, accountId: 'acc-2' },
      { ...base, remoteMessageId: 'msg-2' },
      { ...base, remoteAttachmentId: '2' },
      { ...base, folderRole: 'archive' },
      { ...base, folderName: 'Receipts' },
      { ...base, filename: 'invoice (2).pdf' }
    ]
    expect(new Set(variants.map(attachmentCacheKey)).size).toBe(variants.length)
  })

  it('differs when long ids share the same start', () => {
    const shared = 'A'.repeat(40)
    expect(attachmentCacheKey({ ...base, remoteAttachmentId: `${shared}1` })).not.toBe(
      attachmentCacheKey({ ...base, remoteAttachmentId: `${shared}2` })
    )
  })

  it('differs when text moves from one field to the next', () => {
    expect(attachmentCacheKey({ ...base, accountId: 'acc-1', remoteMessageId: '2-msg' })).not.toBe(
      attachmentCacheKey({ ...base, accountId: 'acc-1-2', remoteMessageId: 'msg' })
    )
  })

  it('is a fixed-length name that is the same for the same attachment', () => {
    expect(attachmentCacheKey(base)).toMatch(/^[0-9a-f]{32}$/)
    expect(attachmentCacheKey({ ...base })).toBe(attachmentCacheKey(base))
  })
})

describe('attachment extension resolution', () => {
  it('infers extensions from common MIME types', () => {
    expect(extensionFromMimeType('text/plain; charset=utf-8')).toBe('.txt')
    expect(extensionFromMimeType('text/html')).toBe('.html')
    expect(extensionFromMimeType('application/pdf')).toBe('.pdf')
    expect(extensionFromMimeType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe('.xlsx')
    expect(extensionFromMimeType('application/octet-stream')).toBe('')
  })

  it('prefers the filename extension and falls back to MIME type when unnamed', () => {
    expect(resolveAttachmentExtension('report.PDF', 'application/octet-stream')).toBe('.pdf')
    expect(resolveAttachmentExtension('attachment-0', 'text/plain')).toBe('.txt')
    expect(resolveAttachmentExtension('attachment-1', 'text/html')).toBe('.html')
    expect(resolveAttachmentExtension('attachment-2', 'application/octet-stream')).toBe('')
  })
})
