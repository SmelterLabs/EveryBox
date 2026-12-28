import { beforeEach, describe, expect, it, vi } from 'vitest'

const disk = vi.hoisted(() => new Map<string, Uint8Array>())
vi.mock('expo-file-system/next', () => {
  const join = (parts: unknown[]) =>
    parts.map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri).replace(/\/$/, '')).join('/')
  class File {
    uri: string
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
    get exists() {
      return disk.has(this.uri)
    }
    get size() {
      return disk.get(this.uri)?.length ?? null
    }
    create() {
      disk.set(this.uri, new Uint8Array())
    }
    write(bytes: Uint8Array) {
      disk.set(this.uri, bytes)
    }
    delete() {
      disk.delete(this.uri)
    }
    copy(to: File) {
      disk.set(to.uri, disk.get(this.uri)!)
    }
    move(to: File) {
      this.copy(to)
      this.delete()
      this.uri = to.uri
    }
  }
  class Directory {
    uri: string
    exists = true
    constructor(...parts: unknown[]) {
      this.uri = join(parts)
    }
  }
  return { File, Directory, Paths: { cache: { uri: 'file:///cache' }, document: { uri: 'file:///files' } } }
})
vi.mock('expo-file-system', () => ({}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-intent-launcher', () => ({}))
vi.mock('expo-sharing', () => ({}))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({}))
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getMessageRemoteRef: () => ({ accountId: 'g', remoteId: 't1' }),
  listAccounts: () => [{ id: 'g', provider: 'gmail' }]
}))
const fetchFile = vi.hoisted(() => vi.fn())
vi.mock('../apps/mobile/src/sync/gmailRest', () => ({ fetchGmailAttachmentBase64: fetchFile }))

import { attachReceivedFile, discardPickedFiles } from '../apps/mobile/src/data/attachmentFiles'

const REF = { messageId: 'g|m1', index: 0, filename: 'agenda.docx', mimeType: 'application/msword' }

describe('forwarding a received file from the device', () => {
  beforeEach(() => {
    disk.clear()
    fetchFile.mockReset().mockResolvedValue(Buffer.from('agenda').toString('base64'))
  })

  it('brings the file over and keeps a copy Android does not clear', async () => {
    const file = await attachReceivedFile(REF)
    expect(fetchFile).toHaveBeenCalledWith('g', 'm1', 'agenda.docx', 0)
    expect(file).toMatchObject({ name: 'agenda.docx', mimeType: 'application/msword', size: 6 })
    expect(file.uri).toMatch(/^file:\/\/\/files\/outgoing\/.+-agenda\.docx$/)
    expect(Buffer.from(disk.get(file.uri)!).toString()).toBe('agenda')
  })

  it('leaves the copy the reader opens alone when the forward is thrown away', async () => {
    discardPickedFiles([await attachReceivedFile(REF)])
    await attachReceivedFile(REF)
    expect(fetchFile).toHaveBeenCalledTimes(1)
  })

  it('fails when the file cannot be fetched', async () => {
    fetchFile.mockRejectedValue(new Error('That attachment is no longer on the message.'))
    await expect(attachReceivedFile(REF)).rejects.toThrow('no longer on the message')
    expect(disk.size).toBe(0)
  })
})
