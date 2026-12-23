import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, ThreadDetail } from '../src/shared/types'

const images = vi.hoisted(() => ({ fetches: 0, bytes: new Map<string, Buffer>() }))
vi.mock('../src/main/mail/imap-sync', () => ({
  fetchImapInlineImages: async (_a: unknown, _s: unknown, opts: { contentIds: Set<string> }) => {
    images.fetches += 1
    return new Map([...images.bytes].filter(([cid]) => opts.contentIds.has(cid)))
  }
}))

const { hasTruncatedDataImageTag, MAX_INLINED_HTML_CHARS, replaceCidImagesInHtml, resolveInlineCidImagesForThread } = await import(
  '../src/main/mail/inline-cid'
)
const { extractBodyParts } = await import('../src/main/mail/gmail-sync')

const saved = new Map<string, string>()
const db = {
  getAccount: () => ({ id: 'acc', provider: 'imap' }),
  updateMessageBodyHtml: (id: string, html: string) => void saved.set(id, html)
} as never

let nextId = 0
const message = (bodyHtml: string, cids: string[]): Message =>
  ({
    id: `m${(nextId += 1)}`,
    remoteId: '5',
    folderRole: 'inbox',
    bodyHtml,
    attachments: cids.map((contentId, i) => ({ id: `a${i}`, contentId, mimeType: 'image/png', isInline: true, size: 10, filename: `${i}.png` }))
  }) as never
// What opening the conversation does, with the body as it was last stored
const open = async (msg: Message): Promise<string> => {
  const detail = { id: `t-${msg.id}`, accountId: 'acc', messages: [{ ...msg, bodyHtml: saved.get(msg.id) ?? msg.bodyHtml }] } as unknown as ThreadDetail
  return (await resolveInlineCidImagesForThread(detail, db, {} as never))!.messages[0].bodyHtml!
}

beforeEach(() => {
  images.fetches = 0
  images.bytes.clear()
  saved.clear()
})

describe('pictures inside a message', () => {
  it('are filled in, as often as an ordinary message repeats them', async () => {
    images.bytes.set('logo', Buffer.alloc(3000, 1))
    const html = await open(message('<img src="cid:logo"><p>Hi</p>'.repeat(20), ['logo']))
    expect(html.match(/data:image\/png/g)).toHaveLength(20)
    expect(html).not.toContain('cid:')
  })

  it('never make a message grow past the limit, however often one is repeated and however often it is opened', async () => {
    images.bytes.set('a', Buffer.alloc(300_000, 1))
    const msg = message('<img src="cid:a">'.repeat(3000), ['a'])
    const first = await open(msg)
    expect(first.length).toBeLessThanOrEqual(MAX_INLINED_HTML_CHARS)
    expect(first.length).toBeGreaterThan(MAX_INLINED_HTML_CHARS / 2)
    for (let i = 0; i < 4; i += 1) expect(await open(msg)).toBe(first)
    expect(images.fetches).toBe(1)
  })

  it('cut off by an older version are repaired once, and what is left over does not start the work again', async () => {
    images.bytes.set('a', Buffer.alloc(3000, 1))
    const msg = message(`<p>cid:x</p>${'<img src="data:image/png;base64,AAAA<br>'.repeat(500)}`, ['a'])
    const first = await open(msg)
    expect(first).toContain('<p>cid:x</p>')
    expect(first.match(/<img src="data:image\/png/g)).toHaveLength(1)
    expect(hasTruncatedDataImageTag(first)).toBe(false)
    for (let i = 0; i < 4; i += 1) expect(await open(msg)).toBe(first)
    expect(images.fetches).toBe(1)
  })

  it('leave a cut-off tag alone while the picture could not be fetched', async () => {
    const msg = message('<img src="data:image/png;base64,AAAA<br>', ['a'])
    expect(await open(msg)).toBe(msg.bodyHtml)
    await open(msg)
    expect(images.fetches).toBe(1)
  })

  it('that Gmail sends with the message are held to the same limit', () => {
    const data = Buffer.alloc(300_000, 1).toString('base64url')
    const { html } = extractBodyParts(
      {
        mimeType: 'multipart/related',
        parts: [
          { mimeType: 'text/html', body: { data: Buffer.from('<img src="cid:a">'.repeat(3000)).toString('base64url') } },
          { mimeType: 'image/png', partId: '1', headers: [{ name: 'Content-ID', value: '<a>' }], body: { data } }
        ]
      },
      'm'
    )
    expect(html.length).toBeLessThanOrEqual(MAX_INLINED_HTML_CHARS)
    expect(html).toContain('data:image/png')
  })

  it('are all shown when they are different ones, however large together', async () => {
    const cids = Array.from({ length: 8 }, (_, i) => `photo${i}`)
    cids.forEach((cid, i) => images.bytes.set(cid, Buffer.alloc(3 * 1024 * 1024, i + 1)))
    const html = await open(message(cids.map((cid) => `<img src="cid:${cid}">`).join(''), cids))
    expect(html.match(/data:image\/png/g)).toHaveLength(8)
    expect(html).not.toContain('cid:')
  })

  it('reports how many were filled in', () => {
    const urls = new Map([['a', `data:image/png;base64,${'A'.repeat(MAX_INLINED_HTML_CHARS / 2)}`]])
    expect(replaceCidImagesInHtml('<img src="cid:a"><img src="cid:a">', urls).replacedCount).toBe(1)
  })
})
