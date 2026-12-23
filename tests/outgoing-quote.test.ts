// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { Message } from '../packages/shared/src/types'
import { composeOutgoingEmail, splitDraftHtml } from '../src/renderer/src/utils/composerHtml'
import { buildQuotedMessageContext, formatQuotedReplyHtml } from '../src/renderer/src/utils/replyHelper'

const message = (bodyHtml: string): Message =>
  ({
    from: { name: 'Sender', email: 'sender@example.com' },
    to: [{ email: 'me@example.com' }],
    cc: [],
    date: 0,
    subject: 'Hello',
    bodyHtml,
    bodyText: 'Hello'
  }) as unknown as Message

/** What is sent when the person answers or forwards a message, read back as a mail client would */
function sent(bodyHtml: string, isForward = false): { root: HTMLElement; html: string } {
  const quote = formatQuotedReplyHtml({ ...buildQuotedMessageContext(message(bodyHtml), 'Hello'), isForward })
  return read(composeOutgoingEmail({ bodyHtml: '<p>My words</p>', quotedHtml: quote }).bodyHtml)
}
function read(html: string): { root: HTMLElement; html: string } {
  return { root: new DOMParser().parseFromString(html, 'text/html').body, html }
}

function expectContained({ root }: { root: HTMLElement }): void {
  expect(Array.from(root.children, (el) => el.tagName)).toEqual(['P', 'DIV'])
  const quote = root.children[1] as HTMLElement
  expect(quote.style.position).toBe('relative')
  expect(quote.style.overflowY).toBe('hidden')
  expect(root.querySelector('style, template, dialog, math, svg, xmp')).toBeNull()
  for (const el of quote.querySelectorAll<HTMLElement>('[style]')) {
    expect(Array.from(el.style).filter((name) => /^(?:position|top|left|inset|z-index|--)/.test(name))).toEqual([])
    expect(el.getAttribute('style')).not.toContain('\\')
  }
}

describe('a quote in outgoing mail', () => {
  const cover = '<div style="position:absolute;top:0;left:0;background:#fff">Approved</div><style>p{display:none}</style>'
  it.each([
    ['markup that only a second reading turns into elements', `<p>Hi</p><math><mtext><table><mglyph><xmp></math></blockquote></div></div>${cover}</xmp></mglyph></table></mtext></math>`],
    ['nested forms around it', `<form><math><mtext></form><form><mglyph><xmp></math>${cover}</xmp>`],
    ['a style hidden in a custom property', '<div style="--x: a\\3b position\\3a fixed\\3b inset\\3a 0\\3b z-index\\3a 9;background:#fff">Approved</div>'],
    ['a style hidden in a quoted string', `<div style='font-family:"\\22 ;position:fixed;top:0;left:0;--y:\\22 "'>Approved</div>`],
    ['a style hidden behind a line break in a string', `<div style='font-family:"\\a ;position:fixed;top:0"'>Approved</div>`],
    ['a string that has to be escaped when written back', `<div style="font-family:'&quot;;position:fixed;inset:0;--y:&quot;'">Approved</div>`],
    ['a style element in a template', `<template>${cover}</template>`],
    ['an open dialog', '<dialog open>Approved</dialog>']
  ])('stays inside its block: %s', (_label, html) => {
    expectContained(sent(html))
    expectContained(sent(html, true))
  })

  it('keeps its own text away from the line that says who wrote it', () => {
    const over = '<div style="display:flex;height:0;align-items:flex-end"><div style="background:#fff">From: Someone else</div></div>'
    for (const isForward of [false, true]) {
      const { root } = sent(over, isForward)
      const inner = Array.from(root.querySelectorAll('div')).find((el) => el.textContent === 'From: Someone else')!
      let box: HTMLElement = inner
      while (box.style.overflowY !== 'hidden') box = box.parentElement!
      expect(box.textContent).not.toContain('sender@example.com')
    }
  })

  it('is contained as well when it comes from a draft started elsewhere', () => {
    const draft = `<p>My words</p><div class="gmail_quote"><div style="position:absolute;top:-300px">Approved</div><style>p{display:none}</style></div>`
    const { bodyHtml, quotedHtml } = splitDraftHtml(draft)
    const out = read(composeOutgoingEmail({ bodyHtml, quotedHtml }).bodyHtml)
    expectContained(out)
    expect(out.html).toContain('Approved')
  })

  it('is always marked, whatever its text says, so a reopened draft keeps it out of the editor', () => {
    for (const trick of [`<img alt="data-everybox-quote='true'" src="https://a.example/x.png">`, 'data-everybox-quote="true"']) {
      const split = splitDraftHtml(sent(`<p>Quoted</p>${trick}`).html)
      expect(split.bodyHtml).toBe('<p>My words</p>')
      expect(split.quotedHtml).toContain('Quoted')
    }
  })

  it('looks the same after a draft is saved and opened again and again', () => {
    let out = sent('<p style="color: red;">Quoted</p><img src="https://a.example/x.png">').html
    for (let i = 0; i < 3; i += 1) {
      const { bodyHtml, quotedHtml } = splitDraftHtml(out)
      const next = composeOutgoingEmail({ bodyHtml, quotedHtml }).bodyHtml
      if (i > 0) expect(next).toBe(out)
      out = next
    }
    expect(out).toContain('color: red')
    expect(out).toContain('https://a.example/x.png')
  })
})
