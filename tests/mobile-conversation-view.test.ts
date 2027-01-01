// @vitest-environment jsdom
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { isMessageEmpty, messageToAnswer } from '../apps/mobile/src/data/composeLogic'
import { messagePreview } from '../apps/mobile/src/data/messagePreview'
import { buildEmailDocument } from '../apps/mobile/src/components/emailDocument'
import { mixHex, EVERYBOX_THEMES } from '../packages/shared/src/themes'
import { keptMessages } from '../packages/shared/src/message-folder'
import { stripRepeatedSignature } from '../packages/shared/src/quoted-text'

const ME = 'me@example.com'

describe('what a reply on the phone answers', () => {
  const dana = { fromEmail: 'dana@example.com', folderRole: 'inbox' }
  const notice = { fromEmail: 'notify@example.com', folderRole: 'trash' }

  it('is never a message in Trash while another is left', () => {
    expect(messageToAnswer([dana, notice], ME)).toBe(dana)
    expect(messageToAnswer([notice], ME)).toBe(notice)
  })

  it('leaves Trash out of what is answered, quoted and forwarded', () => {
    expect(keptMessages([dana, notice])).toEqual([dana])
    expect(keptMessages([notice])).toEqual([notice])
    // An unsent draft is not something to answer
    const draft = { fromEmail: ME, folderRole: 'drafts' }
    expect(keptMessages([notice, draft])).toEqual([notice, draft])
  })
})

describe('the preview of an earlier message', () => {
  const sig = '<div>Dana Reed</div><div>Senior Manager</div>'
  const quote = '<div class="gmail_quote"><div>On Thu, Dec 31, 2026 at 1:06 PM Me wrote:</div><blockquote>Old text</blockquote></div>'
  const html = (bodyHtml: string) => ({ bodyHtml, body: '', snippet: 'snippet' })

  it('leaves out quoted mail and a signature the previous message has', () => {
    expect(messagePreview(html(`<div>Sounds good!</div>${sig}${quote}`), html(`<div>By card?</div>${sig}`))).toEqual({
      text: 'Sounds good!',
      hasMore: true
    })
  })

  it('leaves out a marked signature the first time too', () => {
    expect(messagePreview({ body: 'Yes, it does.\n\n-- \nMe - Partner\n555 0100', snippet: '' }).text).toBe('Yes, it does.')
  })

  it('offers no more when the text is all there is', () => {
    expect(messagePreview(html('<p>See you at ten.</p>'))).toEqual({ text: 'See you at ten.', hasMore: false })
    expect(messagePreview(html('<p>See <a href="https://example.com">this</a></p>')).hasMore).toBe(true)
    expect(messagePreview(html('<p>Look</p><img src="https://example.com/a.png">')).hasMore).toBe(true)
    expect(messagePreview({ body: 'x\n'.repeat(9), snippet: '' }).hasMore).toBe(true)
  })

  it('never takes the whole text for a signature', () => {
    expect(stripRepeatedSignature('Dana Reed, Manager', 'Dana Reed, Manager')).toBe('Dana Reed, Manager')
    expect(stripRepeatedSignature('New\n\nDana Reed\n\nSenior Manager\n', 'Old\nDana Reed\nSenior Manager')).toBe('New')
    expect(stripRepeatedSignature('New\nThanks!', 'Old\nThanks!')).toBe('New\nThanks!')
  })
})

describe('quoted mail in the phone reader', () => {
  const show = (html: string, hideQuoted = true): { text: string; quoted: boolean } => {
    const { documentHtml } = buildEmailDocument(html, {
      allowRemoteImages: false,
      nonce: 'n',
      theme: EVERYBOX_THEMES.light,
      hideQuoted
    })
    const posted: string[] = []
    const dom = new JSDOM(documentHtml, {
      runScripts: 'dangerously',
      beforeParse: (window) => {
        window.ReactNativeWebView = { postMessage: (m: string) => posted.push(m) }
      }
    })
    return {
      get text() {
        return dom.window.document.getElementById('eb-root')!.textContent!.replace(/\s+/g, ' ').trim()
      },
      get quoted() {
        return posted.some((m) => m.includes('"quoted":true'))
      }
    }
  }
  const settled = async (html: string, hideQuoted?: boolean) => {
    const shown = show(html, hideQuoted)
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { text: shown.text, quoted: shown.quoted }
  }

  it.each([
    ['Gmail', '<div>New<div><br></div></div><div class="gmail_quote"><div>On Mon, Me wrote:</div><blockquote>Old</blockquote></div>'],
    ['Outlook, by its id', '<p>New</p><hr><div id="divRplyFwdMsg"><b>From:</b> Me</div><div>Old</div>'],
    ['Outlook, by its header', '<p>New</p><div><p>From: Me<br>Sent: Monday<br>To: Dana<br>Subject: Hi</p></div><p>Old</p>'],
    ['Apple Mail', '<div>New</div><div><blockquote type="cite"><div>On Monday, Me wrote:</div>Old</blockquote></div>'],
    ['Thunderbird', '<p>New</p><div>On 12/31/26 1:06 PM, Me wrote:</div><blockquote>Old</blockquote>']
  ])('is taken out as %s writes it', async (_app, html) => {
    expect(await settled(html)).toEqual({ text: 'New', quoted: true })
    expect((await settled(html, false)).text).toContain('Old')
  })

  it.each([
    ['a message that begins with its quote', '<blockquote>Old</blockquote>'],
    ['a quote with the answer under it', '<p>You asked:</p><blockquote>When?</blockquote><p>At ten.</p>'],
    ['ordinary mail', '<p>On Monday she wrote: nothing.</p><p>From: here to: there</p>']
  ])('leaves %s whole', async (_label, html) => {
    const whole = await settled(html, false)
    expect(await settled(html)).toEqual({ ...whole, quoted: false })
  })
})

it('counts a message with only quoted mail or invisible characters as empty', () => {
  expect(isMessageEmpty(' \u200b\n\n\nOn Dec 31 at 1:58 PM, Dana <d@example.com> wrote:\n> Hi')).toBe(true)
  expect(isMessageEmpty('Yes\n\nOn Dec 31 at 1:58 PM, Dana <d@example.com> wrote:\n> Hi')).toBe(false)
})

it('mixes two colors', () => {
  expect(mixHex('#ffffff', '#000000', 0.5)).toBe('#808080')
  expect(mixHex('#8b5cf6', '#123456', 1)).toBe('#8b5cf6')
})
