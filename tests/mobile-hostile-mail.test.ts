import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  getValidOAuthAccessToken: vi.fn(async () => 'test-access-token')
}))

const { fetchGmailSenderHeaders, sendGmailMessage, syncGmailAccount } = await import('../apps/mobile/src/sync/gmailRest')
const { fetchMicrosoftSenderHeaders, MICROSOFT_AUTH_SERVER, syncMicrosoftAccount } = await import('../apps/mobile/src/sync/graphDelta')
const { judgeSender } = await import('../packages/shared/src/sender-verification')

afterEach(() => vi.unstubAllGlobals())

const b64 = (text: string): string => Buffer.from(text, 'utf-8').toString('base64url')
// "DEEP" stands for parts nested 2000 deep, which some versions of Node cannot turn into text themselves
const DEEP = '{"mimeType":"multipart/mixed","parts":['.repeat(2000) + '{"mimeType":"text/plain"}' + ']}'.repeat(2000)
const json = (body: unknown): Response => new Response(JSON.stringify(body).replace('"DEEP"', DEEP), { status: 200 })

/** Runs a first Gmail sync over one message with these headers and payload. */
async function syncOne(headers: Record<string, string>, payload: Record<string, unknown> = {}, labelIds = ['INBOX']) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/profile')) return json({ historyId: '9' })
      if (url.includes('/messages?')) return json({ messages: [{ id: 'm1' }] })
      if (url.includes('/threads?')) return json({ threads: [{ id: 't1' }] })
      return json({
        id: 'm1',
        threadId: 't1',
        labelIds,
        snippet: 'preview',
        internalDate: '1000',
        payload: {
          mimeType: 'text/plain',
          body: { data: b64('hello') },
          ...payload,
          headers: Object.entries(headers).map(([name, value]) => ({ name, value }))
        }
      })
    })
  )
  const started = Date.now()
  const res = await syncGmailAccount({ accountId: 'acc', accountEmail: 'me@example.com' })
  return { message: res.messages[0], ms: Date.now() - started }
}

/** The header lines of the raw message handed to the Gmail send call. */
async function sentHeaders(extra: { inReplyTo?: string; references?: string }): Promise<string[]> {
  let raw = ''
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (!init?.body) return json({})
      raw = Buffer.from(JSON.parse(String(init?.body)).raw, 'base64url').toString('utf-8')
      return json({ id: 'sent' })
    })
  )
  await sendGmailMessage('acc', {
    fromEmail: 'me@example.com',
    to: ['colleague@example.com'],
    bcc: ['quiet@example.com'],
    subject: 'Fwd: Plans',
    bodyText: 'Private note',
    ...extra
  })
  return raw.slice(0, raw.indexOf('\r\n\r\n')).split('\r\n')
}

describe('Gmail send: ids taken from received mail', () => {
  it.each([
    ['text before the match', '<$`Bcc:copy@evil.example$\'>'],
    ['the match itself', '<a$&b@evil.example>'],
    ['an early end of the headers', '<$`$\'$`@evil.example>']
  ])('writes an id that names %s as it is', async (_label, id) => {
    const headers = await sentHeaders({ inReplyTo: id, references: id })
    expect(headers.filter((h) => /^(?:To|Bcc|From|Subject|References):/i.test(h))).toEqual([
      'From: me@example.com',
      'To: colleague@example.com',
      'Bcc: quiet@example.com',
      'Subject: Fwd: Plans',
      `References: ${id}`
    ])
  })

  it('keeps the whole chain of well-formed ids and drops anything else', async () => {
    const headers = await sentHeaders({ inReplyTo: '<b@example.com>', references: '<a@example.com> junk\r\nBcc:x@evil.example <b@example.com>' })
    expect(headers).toContain('In-Reply-To: <b@example.com>')
    expect(headers.filter((h) => h.startsWith('References:'))).toEqual(['References: <a@example.com> <b@example.com>'])
  })
})

describe('Gmail sync: headers and bodies written by a stranger', () => {
  it.each(['From', 'To', 'Cc', 'Bcc'])('reads a %s header with a long run of spaces quickly', async (header) => {
    const { message, ms } = await syncOne({ From: 'Dana <dana@example.com>', [header]: `a${' '.repeat(200_000)}b@example.com` })
    expect(message.remoteId).toBe('m1')
    expect(ms).toBeLessThan(1000)
  })

  it('still splits names from addresses', async () => {
    const { message } = await syncOne({
      From: '"Dana Example" <Dana@Example.com>',
      To: 'me@example.com, "Last, First" <first@example.com>, <plain@example.com>',
      Cc: 'Odd <a <b@example.com>'
    })
    expect(message.fromName).toBe('Dana Example')
    expect(message.fromEmail).toBe('dana@example.com')
    expect(message.toAddresses).toEqual([
      { name: 'me', email: 'me@example.com' },
      { name: 'Last, First', email: 'first@example.com' },
      { name: 'plain', email: 'plain@example.com' }
    ])
    expect(message.ccAddresses).toEqual([{ name: 'Odd <a', email: 'b@example.com' }])
  })

  it('cuts a very large plain-text body and says so', async () => {
    const { message } = await syncOne({ From: 'dana@example.com' }, { body: { data: b64('é'.repeat(3_000_000)) } })
    expect(message.bodyText.length).toBeLessThan(110_000)
    expect(message.bodyText).toMatch(/^é+/)
    expect(message.bodyText).toContain('too large to show in full')
  })

  it('leaves an ordinary long message whole', async () => {
    const text = 'A line of ordinary text.\n'.repeat(2000)
    const { message } = await syncOne({ From: 'dana@example.com' }, { body: { data: b64(text) } })
    expect(message.bodyText).toBe(text)
  })

  it('reads a message made of very many or very deep parts without failing', async () => {
    const wide = Array.from({ length: 20_000 }, (_, i) => ({ mimeType: 'image/png', filename: `f${i}.png`, body: { size: 1 } }))
    const text = { mimeType: 'text/plain', body: { data: b64('the text') } }
    const many = await syncOne({ From: 'dana@example.com' }, { mimeType: 'multipart/mixed', body: {}, parts: [text, ...wide] })
    expect(many.message.bodyText).toBe('the text')
    expect(many.message.attachments.length).toBeGreaterThan(400)
    expect(many.message.attachments.length).toBeLessThanOrEqual(1000)

    const nested = await syncOne({ From: 'dana@example.com' }, { mimeType: 'multipart/mixed', body: {}, parts: [text, 'DEEP'] })
    expect(nested.message.bodyText).toBe('the text')
  })
})

describe('Gmail sync: whose message it is', () => {
  const mine = { From: 'Me <me@example.com>' }

  it('goes by where Gmail filed it, not by the From address', async () => {
    const isSelf = async (from: Record<string, string>, labels: string[]) => (await syncOne(from, {}, labels)).message.isSelf
    expect(await isSelf(mine, ['INBOX', 'UNREAD'])).toBe(false)
    expect(await isSelf(mine, ['SPAM'])).toBe(false)
    expect(await isSelf(mine, ['SENT'])).toBe(true)
    expect(await isSelf(mine, ['SENT', 'INBOX'])).toBe(true)
    expect(await isSelf({ From: 'alias@example.org' }, ['SENT'])).toBe(true)
    expect(await isSelf({ From: 'pat@example.org' }, ['SENT', 'INBOX'])).toBe(false)
    expect(await isSelf(mine, ['DRAFT'])).toBe(true)
  })

  it('trusts only the topmost verdict of the receiving server', async () => {
    const payload = (values: string[]) => ({
      headers: [{ name: 'From', value: 'shop@example.org' }, ...values.map((value) => ({ name: 'Authentication-Results', value }))]
    })
    const verified = async (values: string[]) => {
      vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
        const url = String(input)
        if (url.includes('/profile')) return json({ historyId: '9' })
        if (url.includes('/messages?')) return json({ messages: [{ id: 'm1' }] })
        if (url.includes('/threads?')) return json({ threads: [] })
        return json({ id: 'm1', threadId: 't1', labelIds: ['INBOX'], payload: payload(values) })
      }))
      return (await syncGmailAccount({ accountId: 'acc', accountEmail: 'me@example.com' })).messages[0].senderVerified
    }
    const pass = 'mx.google.com; dmarc=pass header.from=example.org'
    const fail = 'mx.google.com; dmarc=fail header.from=example.org'
    expect(await verified([pass])).toBe(true)
    expect(await verified([fail, pass])).toBe(false)
    expect(await verified([])).toBe(false)
  })

  it('trusts only results that Google wrote, also for mail stored before', async () => {
    const results: Record<string, string> = { a: 'mx.elsewhere.example; dmarc=pass header.from=example.org', b: 'mx.google.com; dmarc=pass header.from=example.org' }
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const id = /messages\/(\w+)\?format=metadata/.exec(String(input))![1]
      if (!results[id]) return new Response('gone', { status: 404 })
      return json({ id, payload: { headers: [{ name: 'Received', value: 'by x' }, { name: 'Authentication-Results', value: results[id] }] } })
    }))
    const headers = await fetchGmailSenderHeaders('acc', ['a', 'b', 'c'])
    expect(['a', 'b', 'c'].map((id) => judgeSender(headers.get(id)!, 'a@example.org', 'google.com').verified)).toEqual([false, true, false])
  })
})

describe('Microsoft sync: size and progress', () => {
  const graphMessage = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    conversationId: `c-${id}`,
    subject: 'Hi',
    bodyPreview: 'preview',
    from: { emailAddress: { name: 'Dana', address: 'dana@example.com' } },
    receivedDateTime: '2026-12-01T10:00:00Z',
    ...extra
  })

  it('cuts a very large plain-text body and says so', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ value: [graphMessage('a', { body: { contentType: 'text', content: 'x'.repeat(3_000_000) } })] })))
    const res = await syncMicrosoftAccount({ accountId: 'acc', accountEmail: 'me@example.com' })
    expect(res.messages[0].bodyText.length).toBeLessThan(110_000)
    expect(res.messages[0].bodyText).toContain('too large to show in full')
  })

  it('learns from Microsoft whether it vouched for the sender', async () => {
    const header = (value: string) => [{ name: 'Received', value: 'from a by b' }, { name: 'Authentication-Results', value }, { name: 'Authentication-Results', value: 'dmarc=pass header.from=example.com' }]
    const bodies: Record<string, unknown> = {
      'm/1': { status: 200, body: { internetMessageHeaders: header('spf=pass smtp.mailfrom=example.com; dkim=none;dmarc=pass action=none header.from=example.com;compauth=pass') } },
      m2: { status: 200, body: { internetMessageHeaders: header('spf=fail smtp.mailfrom=evil.example; dkim=none;dmarc=fail action=none header.from=example.com') } },
      m3: { status: 429 }, m4: { status: 404, body: { error: {} } }, m5: { status: 200, body: {} }
    }
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init: RequestInit) => {
      urls.push(String(input))
      const { requests } = JSON.parse(String(init.body)) as { requests: { id: string; url: string }[] }
      expect(requests.length).toBeLessThanOrEqual(20)
      return json({ responses: requests.map((r) => ({ id: r.id, ...(bodies[decodeURIComponent(/messages\/([^?]+)/.exec(r.url)![1])] as object) })).reverse() })
    }))
    const headers = await fetchMicrosoftSenderHeaders('acc', Object.keys(bodies))
    expect(new Set(urls)).toEqual(new Set(['https://graph.microsoft.com/v1.0/$batch']))
    expect([...headers.keys()].sort()).toEqual(['m/1', 'm2', 'm4', 'm5'])
    expect(['m/1', 'm2', 'm5'].map((id) => judgeSender(headers.get(id)!, 'dana@example.com', MICROSOFT_AUTH_SERVER).verified)).toEqual([true, false, false])
  })

  it('goes on where it stopped when there are more changes than one pass takes', async () => {
    const page = (n: number): string => `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${n}`
    const fetchMock = vi.fn(async (input: unknown) => {
      const n = Number(/skiptoken=(\d+)/.exec(String(input))?.[1] ?? 0)
      return json({
        value: [graphMessage(`m${n}`)],
        ...(n < 14 ? { '@odata.nextLink': page(n + 1) } : { '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/delta?$deltatoken=done' })
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const first = await syncMicrosoftAccount({ accountId: 'acc', accountEmail: 'me@example.com' })
    expect(first.deltaLink).toBe(page(10))
    expect(first.caughtUp).toBe(false)
    const second = await syncMicrosoftAccount({ accountId: 'acc', accountEmail: 'me@example.com', deltaLink: first.deltaLink })
    expect(second.messages.map((m) => m.remoteId)).toEqual(['m10', 'm11', 'm12', 'm13', 'm14'])
    expect(second.deltaLink).toContain('deltatoken=done')
    expect(second.caughtUp).toBe(true)
  })
})
