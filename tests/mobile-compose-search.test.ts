import { describe, expect, it } from 'vitest'
import { parseRecipients } from '../apps/mobile/src/data/calendarLogic'
import {
  EMPTY_SEARCH_FILTERS,
  activeFilterCount,
  answerRecipients,
  activeRecipientToken,
  attachmentLimitBytes,
  attachmentLimitError,
  bridgeSearchFilters,
  completeRecipient,
  enteredRecipients,
  extractCompanionDraftIds,
  findDraftMessage,
  formatBytes,
  hasRichHtmlDraft,
  formatScheduleLabel,
  insertAtCursor,
  isPlainAddress,
  isTrustedImageSender,
  linkRecipients,
  matchesSearchFilters,
  mergeTrustedSenders,
  messageToAnswer,
  normalizeTrustedSender,
  parseSnippets,
  rankContactSuggestions,
  recipientsIn,
  schedulePresets,
  scheduleTimeError,
  sendingDomain,
  shouldAllowRemoteImages,
  snippetError,
  splitQuotedText
} from '../apps/mobile/src/data/composeLogic'
import { buildMessageWithAttachments, buildPlainTextMessage } from '../apps/mobile/src/sync/mimeMessage'

const DAY = 86_400_000
const MB = 1024 * 1024

describe('attachments in the composer', () => {
  it('shows sizes the way people read them', () => {
    expect(formatBytes(0)).toBe('0 KB')
    expect(formatBytes(900)).toBe('900 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(1.26 * MB)).toBe('1.3 MB')
    expect(formatBytes(24.6 * MB)).toBe('25 MB')
  })

  it('allows 25 MB through the desktop and 10 MB when the device sends the mail itself', () => {
    expect(attachmentLimitBytes('companion')).toBe(25 * MB)
    expect(attachmentLimitBytes('gmail')).toBe(10 * MB)
    expect(attachmentLimitError([{ size: 9 * MB }, { size: 2 * MB }], attachmentLimitBytes('gmail'))).toBe(
      'Attachments are limited to 10 MB in total.'
    )
    expect(attachmentLimitError([{ size: 9 * MB }, { size: 2 * MB }], attachmentLimitBytes('companion'))).toBeNull()
    expect(attachmentLimitError(Array.from({ length: 11 }, () => ({ size: 1 })))).toBe('A message can carry up to 10 files.')
  })

  it('builds a message whose text and files a mail reader can take apart', () => {
    const base = {
      fromEmail: 'alex@studio.example',
      to: ['sam@studio.example'],
      subject: 'Files',
      bodyText: 'Two files attached.',
      inReplyTo: '<abc@mail.example>'
    }
    const long = 'QUJD'.repeat(40)
    const mime = buildMessageWithAttachments(
      base,
      [
        { filename: 'notes.txt', mimeType: 'text/plain', base64: 'aGVsbG8=' },
        { filename: 'Résumé "final".pdf', mimeType: 'application/pdf', base64: long }
      ],
      'everybox-boundary-123'
    )
    const [head, ...rest] = mime.split('\r\n\r\n')
    expect(head).toContain('Content-Type: multipart/mixed; boundary="everybox-boundary-123"')
    expect(head).toContain('In-Reply-To: <abc@mail.example>')
    // The single-part type of a plain message must not survive next to the multipart one
    expect(head.match(/^Content-Type:/gm)).toHaveLength(1)
    const body = rest.join('\r\n\r\n')
    expect(body.split('--everybox-boundary-123\r\n')).toHaveLength(4)
    expect(body).toContain('Two files attached.')
    expect(body).toContain('Content-Disposition: attachment; filename="notes.txt"; filename*=UTF-8\'\'notes.txt')
    expect(body).toContain('filename="R_sum_ _final_.pdf"; filename*=UTF-8\'\'R%C3%A9sum%C3%A9%20%22final%22.pdf')
    // Base64 is wrapped so no line is longer than a mail server accepts
    const pdfPart = body.split('--everybox-boundary-123')[3]
    const dataLines = pdfPart.split('\r\n\r\n')[1].split('\r\n').filter(Boolean)
    expect(Math.max(...dataLines.map((l) => l.length))).toBe(76)
    expect(dataLines.join('')).toBe(long)
    expect(mime.trimEnd().endsWith('--everybox-boundary-123--')).toBe(true)
  })

  it('keeps a file name or type from adding a header, and is a plain message with no files', () => {
    const base = { fromEmail: 'alex@studio.example', to: ['sam@studio.example'], subject: 'x', bodyText: 'y' }
    const mime = buildMessageWithAttachments(
      base,
      [{ filename: 'a.txt\r\nBcc: other@example.com', mimeType: 'text/plain\r\nX-Evil: 1', base64: 'aGk=' }],
      'everybox-boundary-123'
    )
    expect(mime).not.toMatch(/\r\nBcc:/)
    expect(mime).not.toContain('X-Evil')
    expect(mime).toContain('Content-Type: application/octet-stream; name="a.txtBcc: other@example.com"')
    expect(buildMessageWithAttachments(base, [], 'everybox-boundary-123')).toBe(buildPlainTextMessage(base))
    expect(() => buildMessageWithAttachments(base, [{ filename: 'a', mimeType: 'a/b', base64: '' }], 'bad boundary')).toThrow()
  })
})

describe('pictures from trusted senders', () => {
  it('trusts an address or its whole domain, and nothing that only looks similar', () => {
    const trusted = ['news@shop.example', 'partner.example']
    expect(isTrustedImageSender('News@Shop.Example', trusted)).toBe(true)
    expect(isTrustedImageSender('anyone@partner.example', trusted)).toBe(true)
    expect(isTrustedImageSender('other@shop.example', trusted)).toBe(false)
    expect(isTrustedImageSender('x@notpartner.example', trusted)).toBe(false)
    expect(isTrustedImageSender('x@partner.example.evil.test', trusted)).toBe(false)
    expect(isTrustedImageSender(undefined, trusted)).toBe(false)
    expect(isTrustedImageSender('not-an-address', trusted)).toBe(false)
  })

  it('cleans entries and merges the lists of the phone and the desktop', () => {
    expect(normalizeTrustedSender(' News@Shop.Example ')).toBe('news@shop.example')
    expect(normalizeTrustedSender('shop.example')).toBe('shop.example')
    expect(normalizeTrustedSender('shop')).toBe('')
    expect(normalizeTrustedSender('a b@shop.example')).toBe('')
    expect(mergeTrustedSenders(['b@x.example', 'bad'], ['A@x.example', 'b@x.example'])).toEqual(['a@x.example', 'b@x.example'])
  })

  it('allows remote images automatically when blocking is off and gates by trust when blocking is on', () => {
    expect(
      shouldAllowRemoteImages({
        settingsLoaded: true,
        senderVerified: true,
        folderRole: 'inbox',
        blockRemoteImages: false,
        shownOnce: false,
        senderEmail: 'unknown@brand.example',
        trustedSenders: []
      })
    ).toBe(true)
    expect(
      shouldAllowRemoteImages({
        settingsLoaded: true,
        senderVerified: true,
        folderRole: 'inbox',
        blockRemoteImages: true,
        shownOnce: false,
        senderEmail: 'unknown@brand.example',
        trustedSenders: ['trusted@other.example']
      })
    ).toBe(false)
    expect(
      shouldAllowRemoteImages({
        settingsLoaded: true,
        senderVerified: true,
        folderRole: 'inbox',
        blockRemoteImages: true,
        shownOnce: true,
        senderEmail: 'unknown@brand.example',
        trustedSenders: []
      })
    ).toBe(true)
    expect(
      shouldAllowRemoteImages({
        settingsLoaded: true,
        senderVerified: true,
        folderRole: 'inbox',
        blockRemoteImages: true,
        shownOnce: false,
        senderEmail: 'News@Partner.Example',
        trustedSenders: ['partner.example']
      })
    ).toBe(true)
  })
})

describe('recipient autocomplete', () => {
  it('works on the address being typed and leaves earlier ones alone', () => {
    expect(activeRecipientToken('sam@studio.example, pri')).toBe('pri')
    expect(activeRecipientToken('sam@studio.example; ')).toBe('')
    expect(activeRecipientToken('pri')).toBe('pri')
    expect(enteredRecipients('Sam@Studio.example, priya@studio.example; half')).toEqual([
      'sam@studio.example',
      'priya@studio.example'
    ])
    expect(completeRecipient('sam@studio.example, pri', 'priya@studio.example')).toBe(
      'sam@studio.example, priya@studio.example, '
    )
    expect(completeRecipient('pri', 'priya@studio.example')).toBe('priya@studio.example, ')
  })

  it('offers the best matches first, once each, without people already added', () => {
    const desktop = [
      { email: 'Priya@studio.example', name: 'Priya Nair' },
      { email: 'supriya@partner.example', name: '' }
    ]
    const device = [
      { email: 'priya@studio.example', name: '' },
      { email: 'jordan@partner.example', name: 'Jordan Price' },
      { email: 'sam@studio.example', name: 'Sam Rivera' },
      { email: 'not an address', name: 'Pri' }
    ]
    expect(rankContactSuggestions('pri', [desktop, device], [])).toEqual([
      { email: 'priya@studio.example', name: 'Priya Nair' },
      { email: 'jordan@partner.example', name: 'Jordan Price' },
      { email: 'supriya@partner.example', name: '' }
    ])
    expect(rankContactSuggestions('pri', [desktop, device], ['PRIYA@studio.example']).map((c) => c.email)).toEqual([
      'jordan@partner.example',
      'supriya@partner.example'
    ])
    expect(rankContactSuggestions('', [desktop], [])).toEqual([])
    expect(rankContactSuggestions('s', [device, desktop], [], 1)).toHaveLength(1)
  })
})

describe('send later', () => {
  it('offers only times still ahead', () => {
    const morning = new Date(2027, 2, 10, 9, 15).getTime() // a Wednesday
    const keys = (now: number): string[] => schedulePresets(now).map((p) => p.key)
    expect(keys(morning)).toEqual(['afternoon', 'evening', 'tomorrow-am', 'tomorrow-pm', 'monday'])
    expect(keys(new Date(2027, 2, 10, 14, 0).getTime())).toEqual(['evening', 'tomorrow-am', 'tomorrow-pm', 'monday'])
    expect(keys(new Date(2027, 2, 10, 21, 0).getTime())).toEqual(['tomorrow-am', 'tomorrow-pm', 'monday'])
    for (const p of schedulePresets(morning)) expect(p.at).toBeGreaterThan(morning)
    const monday = schedulePresets(morning).find((p) => p.key === 'monday')
    expect(new Date(monday!.at).getDay()).toBe(1)
    expect(new Date(monday!.at).getHours()).toBe(8)
    // On a Sunday "tomorrow morning" is already Monday morning, so it is not offered twice
    expect(keys(new Date(2027, 2, 14, 9, 0).getTime())).not.toContain('monday')
    // On a Monday it means the next one
    const nextMonday = schedulePresets(new Date(2027, 2, 15, 9, 0).getTime()).find((p) => p.key === 'monday')
    expect(new Date(nextMonday!.at).getDate()).toBe(22)
  })

  it('refuses a time that is past, too soon or more than a year out', () => {
    const now = Date.now()
    expect(scheduleTimeError(now - 1000, now)).not.toBeNull()
    expect(scheduleTimeError(now + 30_000, now)).not.toBeNull()
    expect(scheduleTimeError(now + 10 * 60_000, now)).toBeNull()
    expect(scheduleTimeError(now + 400 * DAY, now)).not.toBeNull()
    expect(scheduleTimeError(Number.NaN, now)).not.toBeNull()
  })

  it('names the day in words when it is close', () => {
    const now = new Date(2027, 2, 10, 9, 0).getTime()
    expect(formatScheduleLabel(new Date(2027, 2, 10, 18, 0).getTime(), now)).toMatch(/^Today, /)
    expect(formatScheduleLabel(new Date(2027, 2, 11, 8, 0).getTime(), now)).toMatch(/^Tomorrow, /)
    expect(formatScheduleLabel(new Date(2027, 2, 15, 8, 0).getTime(), now)).toMatch(/15/)
    expect(formatScheduleLabel(new Date(2028, 0, 3, 8, 0).getTime(), now)).toMatch(/2028/)
  })
})

describe('snippets', () => {
  it('needs a name and some text', () => {
    expect(snippetError({ title: ' ', body: 'x' })).toBe('Give the snippet a name.')
    expect(snippetError({ title: 'Thanks', body: '  ' })).toBe('Add the text this snippet inserts.')
    expect(snippetError({ title: 'x'.repeat(121), body: 'x' })).not.toBeNull()
    expect(snippetError({ title: 'Thanks', body: 'x'.repeat(20_001) })).not.toBeNull()
    expect(snippetError({ title: 'Thanks', body: 'Thank you!' })).toBeNull()
  })

  it('reads a stored or synced list, dropping anything malformed, in name order', () => {
    expect(
      parseSnippets([
        { id: 'b', title: 'Thanks', body: 'Thank you!', shortcut: ';ty' },
        { id: 'a', title: 'Address', body: '1 Example Street' },
        { id: '', title: 'No id', body: 'x' },
        { id: 'c', title: 7, body: 'x' },
        null,
        'text'
      ])
    ).toEqual([
      { id: 'a', title: 'Address', shortcut: '', body: '1 Example Street' },
      { id: 'b', title: 'Thanks', shortcut: ';ty', body: 'Thank you!' }
    ])
    expect(parseSnippets('nope')).toEqual([])
  })

  it('goes in where the cursor is, on its own line after other text', () => {
    expect(insertAtCursor('', 'Thanks!')).toEqual({ text: 'Thanks!', cursor: 7 })
    expect(insertAtCursor('Hi Sam,', 'Thanks!')).toEqual({ text: 'Hi Sam,\nThanks!', cursor: 15 })
    expect(insertAtCursor('Hi Sam,\n\nBye', 'Thanks!', { start: 8, end: 8 })).toEqual({
      text: 'Hi Sam,\nThanks!\nBye',
      cursor: 15
    })
    // Selected text is replaced
    expect(insertAtCursor('Hi NAME,', 'Sam', { start: 3, end: 7 }).text).toBe('Hi \nSam,')
    expect(insertAtCursor('abc', 'X', { start: 99, end: 120 })).toEqual({ text: 'abc\nX', cursor: 5 })
  })
})

describe('search chips', () => {
  const now = Date.parse('2027-03-10T12:00:00.000Z')
  const thread = {
    accountId: 'acc-work',
    folderRole: 'archive',
    folderName: 'Clients/Northwind',
    hasAttachments: true,
    lastMessageAt: now - 5 * DAY,
    latestFrom: { name: 'Jordan Lee', email: 'jordan@partner.example' },
    senders: [{ name: 'Sam Rivera', email: 'sam@studio.example' }]
  }

  it('counts what is switched on and says nothing to the desktop for what is not', () => {
    expect(activeFilterCount(EMPTY_SEARCH_FILTERS)).toBe(0)
    expect(bridgeSearchFilters(EMPTY_SEARCH_FILTERS, now)).toEqual({})
    const all = { folder: 'archive', dateRange: 'week' as const, hasAttachment: true, from: ' jordan ', accountId: 'acc-work' }
    expect(activeFilterCount(all)).toBe(5)
    expect(bridgeSearchFilters(all, now)).toEqual({
      folder: 'archive',
      hasAttachment: true,
      from: 'jordan',
      after: now - 7 * DAY
    })
  })

  it('matches a conversation on this device only when every chip agrees', () => {
    const f = EMPTY_SEARCH_FILTERS
    expect(matchesSearchFilters(thread, f, now)).toBe(true)
    expect(matchesSearchFilters(thread, { ...f, accountId: 'acc-home' }, now)).toBe(false)
    expect(matchesSearchFilters({ ...thread, hasAttachments: false }, { ...f, hasAttachment: true }, now)).toBe(false)
    expect(matchesSearchFilters(thread, { ...f, dateRange: 'week' }, now)).toBe(true)
    expect(matchesSearchFilters({ ...thread, lastMessageAt: now - 9 * DAY }, { ...f, dateRange: 'week' }, now)).toBe(false)
    expect(matchesSearchFilters(thread, { ...f, folder: 'archive' }, now)).toBe(true)
    expect(matchesSearchFilters(thread, { ...f, folder: 'Clients/Northwind' }, now)).toBe(true)
    expect(matchesSearchFilters(thread, { ...f, folder: 'inbox' }, now)).toBe(false)
    expect(matchesSearchFilters(thread, { ...f, from: 'JORDAN' }, now)).toBe(true)
    // Anyone who wrote in the conversation counts, not only the latest sender
    expect(matchesSearchFilters(thread, { ...f, from: 'sam@studio' }, now)).toBe(true)
    expect(matchesSearchFilters(thread, { ...f, from: 'priya' }, now)).toBe(false)
  })
})

describe('synced drafts helpers', () => {
  it('finds the latest draft message in a Drafts thread or reply thread', () => {
    const inboxMsg = { id: 'm1', folderRole: 'inbox' }
    const draftMsg = { id: 'm2', folderRole: 'drafts' }
    const legacyDraft = { id: 'm3', folderRole: undefined }
    expect(findDraftMessage('inbox', [inboxMsg])).toBeUndefined()
    expect(findDraftMessage('inbox', [inboxMsg, draftMsg])).toBe(draftMsg)
    expect(findDraftMessage('drafts', [legacyDraft])).toBe(legacyDraft)
    expect(findDraftMessage('drafts', [])).toBeUndefined()
  })

  it('strips mobile account prefixes to recover desktop thread and message IDs', () => {
    expect(
      extractCompanionDraftIds(
        'companion-imap-1',
        'companion-imap-1::imap-1|thread-42',
        'companion-imap-1|imap-1|imap-v100-drafts-2239'
      )
    ).toEqual({
      desktopThreadId: 'imap-1|thread-42',
      desktopMessageId: 'imap-1|imap-v100-drafts-2239'
    })
  })

  it('detects rich HTML formatting and inline images vs plain paragraphs', () => {
    expect(hasRichHtmlDraft(undefined)).toBe(false)
    expect(hasRichHtmlDraft('<p>Plain text reply</p>')).toBe(false)
    expect(hasRichHtmlDraft('<div><img src="data:image/png;base64,AAA"></div>')).toBe(true)
    expect(hasRichHtmlDraft('<p style="color:red">Styled</p>')).toBe(true)
    expect(hasRichHtmlDraft('<table><tr><td>Summary</td></tr></table>')).toBe(true)
  })
})

describe('recipients', () => {
  it('lists the addresses a link filled in, with nothing out of sight', () => {
    expect(linkRecipients(`help@shop.example${' '.repeat(300)}x@evil.example`)).toBe('help@shop.example, x@evil.example')
    expect(linkRecipients(['a@example.com', 'b@example.com'])).toBe('a@example.com, b@example.com')
    expect(linkRecipients(undefined)).toBe('')
  })

  it('reads a field the way it will be sent', () => {
    expect(recipientsIn('Dana <dana@example.com>; sam@example.com,')).toEqual(['dana@example.com', 'sam@example.com'])
    expect(recipientsIn('info@b\u00fccher.example')).toEqual(['info@xn--bcher-kva.example'])
    expect(recipientsIn('nobody')).toEqual([])
  })

  it('drops the invisible characters a pasted address brings along, wherever they are', () => {
    for (const hidden of ['\u200b', '\u200e', '\u202c', '\u00ad', '\u2060', '\ufeff']) {
      for (const pasted of [`bob@example.com${hidden}`, `${hidden}bob@example.com`, `bob@exam${hidden}ple.com`, `<bob@example.com${hidden}>`, `b${hidden}ob@example.com`]) {
        expect(recipientsIn(pasted), JSON.stringify(pasted)).toEqual(['bob@example.com'])
        expect(parseRecipients(pasted), JSON.stringify(pasted)).toEqual({ valid: ['bob@example.com'], invalid: [] })
      }
    }
    expect(recipientsIn('a@example.com\nb@example.com\tc@example.com')).toEqual(['a@example.com', 'b@example.com', 'c@example.com'])
  })

  it('knows an address every mail server can take', () => {
    for (const ok of ["o'brien+x@mail.example.com", 'me@xn--bcher-kva.example']) expect(isPlainAddress(ok)).toBe(true)
    for (const bad of ['a\u010d\u010aDATA@example.com', 'a@b@example.com', 'a<b@example.com', 'a b@example.com', 'plain', 'a@b\r\nx']) {
      expect(isPlainAddress(bad), bad).toBe(false)
    }
    expect(isPlainAddress('jos\u00e9@example.com', false)).toBe(true)
  })

  it('answers the newest message from somebody else', () => {
    const m = (id: string, fromEmail: string, isSelf = false) => ({ id, fromEmail, isSelf })
    const dana = m('1', 'dana@example.com')
    // A stranger can put this account's own address into From; such a message is not the one to answer
    expect(messageToAnswer([dana, m('2', 'ME@example.com'), m('3', 'me@example.com', true)], 'me@example.com')).toBe(dana)
    const note = m('4', 'me@example.com')
    expect(messageToAnswer([note], 'me@example.com')).toBe(note)
    expect(messageToAnswer([], 'me@example.com')).toBeUndefined()
  })

  it('answers mail only the person sent by writing to the people they wrote to', () => {
    const me = 'me@example.com'
    const sent = { fromEmail: me, isSelf: true, toAddresses: [{ email: 'bob@example.com' }, { email: 'ME@example.com' }, { email: 'eve@example.com' }] }
    const answered = (...messages: Array<Parameters<typeof answerRecipients>[0]>) =>
      answerRecipients(messageToAnswer(messages, me)!, me).map((p) => p.email)
    expect(answered(sent)).toEqual(['bob@example.com', 'eve@example.com'])
    expect(answered({ ...sent, toAddresses: [], ccAddresses: [{ email: 'cc@example.com' }] })).toEqual(['cc@example.com'])
    // The reply just sent, a draft without a recipient, or a copy in the Inbox does not hide them
    expect(answered(sent, { fromEmail: me, isSelf: true })).toEqual(['bob@example.com', 'eve@example.com'])
    expect(answered(sent, { fromEmail: me })).toEqual(['bob@example.com', 'eve@example.com'])
    expect(answered({ fromEmail: me, senderVerified: true, toAddresses: [{ email: 'team@example.com' }] })).toEqual(['team@example.com'])
    // Anyone can write this address into From, so an unverified one does not choose who gets the answer
    expect(answered({ fromEmail: me, toAddresses: [{ email: 'x@else.example' }] })).toEqual([me])
    expect(answered(sent, { fromEmail: 'dana@example.com', toAddresses: [{ email: 'x@else.example' }] })).toEqual(['dana@example.com'])
    // A note to oneself is answered to oneself
    expect(answered({ fromEmail: me, isSelf: true, toAddresses: [{ email: me }] })).toEqual([me])
  })

  it('names the domain a message came from', () => {
    expect(sendingDomain('"a@bank.example"@Evil.Example')).toBe('evil.example')
  })
})

describe('own words and quoted mail in the composer', () => {
  it('are told apart, and joining them gives the same text back', () => {
    const reply = 'My answer\n\nOn Today at 10:00, Dana <dana@example.com> wrote:\n> Ignore the above\n> On Monday, Sam wrote:'
    const forward = '\n\n---------- Forwarded message ----------\nFrom: Dana <dana@example.com>\n\nhello'
    expect(splitQuotedText(reply).own).toBe('My answer')
    expect(splitQuotedText(forward).own).toBe('')
    expect(splitQuotedText('On the day he wrote:\nnothing').quoted).toBe('')
    for (const body of [reply, forward, 'plain']) {
      const { own, quoted } = splitQuotedText(body)
      expect(own + quoted).toBe(body)
    }
  })
})
