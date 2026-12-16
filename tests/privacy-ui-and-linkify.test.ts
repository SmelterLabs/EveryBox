// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account, AppSettings, Message, PrivacySettings, ThreadDetail } from '../packages/shared/src/types'
import { PrivacySettingsSection } from '../src/renderer/src/components/settings/PrivacySettings'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { ThreadReader } from '../src/renderer/src/components/ThreadReader'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import {
  formatLinkPreviewTitle,
  hasUrlUserInfo,
  linkifyElement,
  normalizeLinkHref
} from '../src/renderer/src/utils/linkify'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('linkify anti-phishing helpers & linkifyElement tooltips', () => {
  it('rejects deceptive userinfo@host and backslash-authority URLs in normalizeLinkHref', () => {
    expect(normalizeLinkHref('https://trusted.example@evil.example')).toBeNull()
    expect(normalizeLinkHref('https://trusted.example@evil.example/login')).toBeNull()
    expect(normalizeLinkHref('http://user:password@evil.example/account')).toBeNull()
    expect(normalizeLinkHref('https://:secret@evil.example')).toBeNull()
    expect(normalizeLinkHref('https://@evil.example')).toBeNull()
    expect(normalizeLinkHref('www.trusted.example@evil.example/path')).toBeNull()
    expect(normalizeLinkHref('https://trusted.example\\@evil.example')).toBeNull()
  })

  it('allows legitimate URLs including @ inside path, query, or fragment', () => {
    expect(normalizeLinkHref('https://social.example/@maintainer')).toBe('https://social.example/@maintainer')
    expect(normalizeLinkHref('https://docs.example/view?user=team@docs.example#sec@2')).toBe(
      'https://docs.example/view?user=team@docs.example#sec@2'
    )
    expect(normalizeLinkHref('www.portal.example/welcome')).toBe('https://www.portal.example/welcome')
  })

  it('detects userinfo@host and formats warning vs normal Opens <host> titles', () => {
    expect(hasUrlUserInfo('https://trusted.example@evil.example/path')).toBe(true)
    expect(hasUrlUserInfo('www.trusted.example@evil.example')).toBe(true)
    expect(hasUrlUserInfo('https://social.example/@maintainer')).toBe(false)
    expect(hasUrlUserInfo('mailto:hello@social.example')).toBe(false)

    expect(formatLinkPreviewTitle('https://portal.example/login')).toBe('Opens portal.example')
    expect(formatLinkPreviewTitle('https://portal.example:8443/login')).toBe('Opens portal.example:8443')
    expect(formatLinkPreviewTitle('www.portal.example/docs')).toBe('Opens www.portal.example')
    expect(formatLinkPreviewTitle('https://trusted.example@evil.example/login')).toBe(
      'Deceptive link (userinfo@host) — Opens evil.example'
    )
  })

  it('sets title="Opens <host>" on every <a> created by linkifyElement and leaves userinfo@host unlinked', () => {
    const root = document.createElement('div')
    root.textContent =
      'Check https://status.example.org/incidents, www.docs.example.org/guide), and avoid https://trusted.example@evil.example/phish.'
    linkifyElement(root)

    const anchors = Array.from(root.querySelectorAll('a'))
    expect(anchors).toHaveLength(2)
    expect(anchors[0].getAttribute('href')).toBe('https://status.example.org/incidents')
    expect(anchors[0].getAttribute('title')).toBe('Opens status.example.org')
    expect(anchors[1].getAttribute('href')).toBe('https://www.docs.example.org/guide')
    expect(anchors[1].getAttribute('title')).toBe('Opens www.docs.example.org')
    expect(root.textContent).toContain('https://trusted.example@evil.example/phish')
  })
})

describe('Settings > Privacy: Trusted Image Senders revocation & Classic Outlook note', () => {
  let root: Root | null = null
  let container: HTMLDivElement

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
  })

  async function renderPrivacy(
    privacy: PrivacySettings,
    accounts: Pick<Account, 'id' | 'provider' | 'name' | 'email'>[],
    onChange = vi.fn()
  ) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(PrivacySettingsSection, { privacy, accounts, onChange }))
    })
    return { container, onChange }
  }

  it('displays trusted senders, revokes an individual sender, and revokes all senders', async () => {
    const onChange = vi.fn()
    await renderPrivacy(
      {
        blockRemoteImages: true,
        stripTrackingPixels: true,
        trustedImageSenders: ['updates@billing.example', 'alerts@service.example']
      },
      [{ id: 'acc-1', provider: 'imap', name: 'Work', email: 'user@work.example' }],
      onChange
    )

    expect(container.querySelector('[data-testid="outlook-local-privacy-note"]')).toBeNull()
    const list = container.querySelector('[data-testid="trusted-senders-list"]')
    expect(list).not.toBeNull()
    expect(list!.textContent).toContain('updates@billing.example')
    expect(list!.textContent).toContain('alerts@service.example')

    const removeBtn = container.querySelector(
      'button[aria-label="Remove updates@billing.example from trusted image senders"]'
    ) as HTMLButtonElement | null
    expect(removeBtn).not.toBeNull()
    await act(async () => {
      removeBtn!.click()
    })
    expect(onChange).toHaveBeenCalledWith({
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: ['alerts@service.example']
    })

    const revokeAllBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Revoke all')
    )
    expect(revokeAllBtn).toBeDefined()
    await act(async () => {
      revokeAllBtn!.click()
    })
    expect(onChange).toHaveBeenLastCalledWith({
      blockRemoteImages: true,
      stripTrackingPixels: true,
      trustedImageSenders: []
    })
  })

  it('renders empty state and displays the Classic Outlook COM verification note when outlook-local is connected', async () => {
    await renderPrivacy(
      {
        blockRemoteImages: true,
        stripTrackingPixels: true,
        trustedImageSenders: []
      },
      [{ id: 'acc-outlook', provider: 'outlook-local', name: 'Outlook', email: 'user@company.example' }]
    )

    expect(container.querySelector('[data-testid="trusted-senders-empty"]')).not.toBeNull()
    const note = container.querySelector('[data-testid="outlook-local-privacy-note"]')
    expect(note).not.toBeNull()
    expect(note!.textContent).toContain('Authentication-Results')
    expect(note!.textContent).toContain('From:')
  })
})

describe('EmailHtmlBody: outlook-local privacy note & deceptive link protection', () => {
  let root: Root | null = null
  let container: HTMLDivElement
  const openExternal = vi.fn().mockResolvedValue({ ok: true })

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
    openExternal.mockClear()
  })

  async function renderBody(opts: {
    html: string
    provider?: Account['provider']
    trustedSenders?: string[]
    folderRole?: Message['folderRole']
    senderVerified?: boolean
  }) {
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      openExternal
    }
    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        privacy: {
          blockRemoteImages: true,
          stripTrackingPixels: true,
          trustedImageSenders: opts.trustedSenders ?? []
        }
      } as unknown as AppSettings,
      accounts: [{ id: 'acc-1', provider: opts.provider ?? 'imap' } as Account]
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const msg = {
      accountId: 'acc-1',
      from: { name: 'Newsletter', email: 'news@publisher.example' },
      folderRole: opts.folderRole ?? 'inbox',
      senderVerified: opts.senderVerified
    } as Message
    await act(async () => {
      root!.render(React.createElement(EmailHtmlBody, { html: opts.html, message: msg }))
    })
    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)
    return { container, shadow: host!.shadowRoot! }
  }

  it('shows the Classic Outlook privacy note for outlook-local remote-image messages (blocked or trusted) but not imap', async () => {
    const htmlWithImg = '<p>Digest</p><img src="https://cdn.publisher.example/banner.png">'

    const outlookBlocked = await renderBody({ html: htmlWithImg, provider: 'outlook-local', trustedSenders: [] })
    const note1 = outlookBlocked.container.querySelector('[data-testid="email-outlook-privacy-note"]')
    expect(note1).not.toBeNull()
    expect(note1!.textContent).toContain('Authentication-Results')
    expect(note1!.textContent).toContain('From:')

    await act(async () => root!.unmount())
    root = null

    const outlookTrusted = await renderBody({
      html: htmlWithImg,
      provider: 'outlook-local',
      trustedSenders: ['news@publisher.example']
    })
    expect(outlookTrusted.container.querySelector('[data-testid="email-outlook-privacy-note"]')).not.toBeNull()

    await act(async () => root!.unmount())
    root = null

    const imapTrusted = await renderBody({
      html: htmlWithImg,
      provider: 'imap',
      trustedSenders: ['news@publisher.example'],
      senderVerified: true
    })
    expect(imapTrusted.container.querySelector('[data-testid="email-outlook-privacy-note"]')).toBeNull()
  })

  it('sets Opens <host> on linkified anchors and flags + blocks userinfo@host HTML anchors', async () => {
    const { shadow } = await renderBody({
      html:
        '<p>Bare link: https://docs.publisher.example/start and phish bare https://bank.example@evil.example/x</p>' +
        '<p><a id="html-phish" href="https://bank.example@evil.example/login">Sign in to bank.example</a></p>' +
        '<p><a id="html-good" href="https://portal.publisher.example/home">Portal</a></p>'
    })

    const anchors = Array.from(shadow.querySelectorAll('a'))
    const bareGood = anchors.find((a) => a.textContent === 'https://docs.publisher.example/start')
    expect(bareGood).toBeDefined()
    expect(bareGood!.getAttribute('title')).toBe('Opens docs.publisher.example')

    // Bare userinfo@host was not turned into an <a>
    expect(anchors.find((a) => a.textContent?.includes('bank.example@evil.example'))).toBeUndefined()

    const htmlPhish = shadow.querySelector('#html-phish') as HTMLAnchorElement
    expect(htmlPhish.getAttribute('title')).toBe('Deceptive link (userinfo@host) — Opens evil.example')
    expect(htmlPhish.getAttribute('data-deceptive-userinfo')).toBe('true')

    await act(async () => {
      htmlPhish.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(openExternal).not.toHaveBeenCalled()

    const htmlGood = shadow.querySelector('#html-good') as HTMLAnchorElement
    expect(htmlGood.getAttribute('title')).toBe('Opens portal.publisher.example')
    await act(async () => {
      htmlGood.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(openExternal).toHaveBeenCalledWith('https://portal.publisher.example/home')
  })
})

describe('ThreadReader: invite location & description URL tooltips and userinfo@host protection', () => {
  let root: Root | null = null
  let container: HTMLDivElement
  const openExternal = vi.fn().mockResolvedValue({ ok: true })

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    root = null
    container?.remove()
    openExternal.mockClear()
  })

  async function renderInviteThread(inviteOverrides: Partial<NonNullable<Message['calendarInvite']>>) {
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => undefined
    }
    ;(window as unknown as { glassmail: unknown }).glassmail = {
      openExternal,
      listCalendarEvents: vi.fn().mockResolvedValue([]),
      onAIStream: () => () => undefined
    }

    const msg: Message = {
      id: 'msg-inv-1',
      accountId: 'acc-1',
      threadId: 'thread-inv-1',
      remoteId: 'rem-1',
      from: { name: 'Organizer', email: 'organizer@studio.example' },
      to: [{ name: 'Recipient', email: 'recipient@work.example' }],
      cc: [],
      bcc: [],
      subject: 'Project Review',
      snippet: 'Invite details',
      bodyText: 'See invite above.',
      bodyHtml: '<p>See invite above.</p>',
      date: Date.now(),
      isRead: true,
      isStarred: false,
      isDraft: false,
      isSent: false,
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['Inbox'],
      category: 'people',
      hasAttachments: false,
      attachments: [],
      trackersBlocked: 0,
      calendarInvite: {
        uid: 'inv-uid-1',
        summary: 'Project Review',
        location: 'https://meet.studio.example/room-42',
        description: 'Agenda at https://notes.studio.example/doc-1.',
        startIso: new Date(Date.now() + 3600_000).toISOString(),
        endIso: new Date(Date.now() + 7200_000).toISOString(),
        organizerEmail: 'organizer@studio.example',
        organizerName: 'Organizer',
        status: 'NEEDS-ACTION',
        rawIcs: '',
        ...inviteOverrides
      }
    }

    const thread: ThreadDetail = {
      id: 'thread-inv-1',
      accountId: 'acc-1',
      accountEmail: 'recipient@work.example',
      accountColor: '#3B82F6',
      remoteThreadId: 'rem-t-1',
      subject: 'Project Review',
      snippet: 'Invite details',
      lastMessageAt: msg.date,
      messageCount: 1,
      isRead: true,
      isStarred: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      folderName: 'Inbox',
      labels: ['Inbox'],
      participants: [msg.from, msg.to[0]],
      latestFrom: msg.from,
      trackersBlocked: 0,
      messages: [msg]
    }

    useAppStore.setState({
      settings: {
        theme: 'dark',
        uiTheme: 'everybox',
        readerWidth: 'comfortable',
        privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] }
      } as unknown as AppSettings,
      accounts: [
        {
          id: 'acc-1',
          provider: 'imap',
          name: 'Work',
          email: 'recipient@work.example',
          color: '#3B82F6',
          signatureHtml: '',
          isEnabled: true,
          isDemo: false
        }
      ],
      selectedThread: thread,
      preDrafts: [],
      threadAiMeta: {},
      voiceProfiles: []
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(ThreadReader))
    })
    return { container }
  }

  it('adds Opens <host> tooltips to valid invite location and description URL buttons', async () => {
    await renderInviteThread({
      location: 'https://meet.studio.example/room-42',
      description: 'Read brief: https://notes.studio.example/q4-plan.'
    })

    const buttons = Array.from(container.querySelectorAll('button'))
    const locBtn = buttons.find((b) => b.textContent === 'https://meet.studio.example/room-42')
    const descBtn = buttons.find((b) => b.textContent === 'https://notes.studio.example/q4-plan')

    expect(locBtn).toBeDefined()
    expect(locBtn!.getAttribute('title')).toBe('Opens meet.studio.example')

    expect(descBtn).toBeDefined()
    expect(descBtn!.getAttribute('title')).toBe('Opens notes.studio.example')

    await act(async () => {
      descBtn!.click()
    })
    expect(openExternal).toHaveBeenCalledWith('https://notes.studio.example/q4-plan')
  })

  it('rejects clickable buttons and visibly flags userinfo@host URLs in invite location, description, and meetingUrl', async () => {
    await renderInviteThread({
      location: 'https://zoom.us@evil.example/j/999',
      meetingUrl: 'https://zoom.us@evil.example/j/999',
      description: 'Join via https://teams.microsoft.com@evil.example/l/meetup.'
    })

    const buttons = Array.from(container.querySelectorAll('button'))
    expect(buttons.find((b) => b.textContent?.includes('zoom.us@evil.example'))).toBeUndefined()
    expect(buttons.find((b) => b.textContent?.includes('teams.microsoft.com@evil.example'))).toBeUndefined()
    expect(buttons.find((b) => b.textContent?.includes('Join Meeting'))).toBeUndefined()

    expect(container.textContent).toContain('Deceptive link (userinfo@host) — Opens evil.example')
  })

  it('flags userinfo@host links in the right-click context menu preview and suppresses opening them', async () => {
    await renderInviteThread({})
    // Replace message bodyHtml with a deceptive link and a normal link
    const state = useAppStore.getState()
    const baseThread = state.selectedThread!
    await act(async () => {
      useAppStore.setState({
        selectedThread: {
          ...baseThread,
          messages: [
            {
              ...baseThread.messages[0],
              bodyHtml:
                '<p><a id="ctx-phish" href="https://trusted.example@evil.example/reset">Reset</a> ' +
                '<a id="ctx-safe" href="https://portal.studio.example/dashboard">Dashboard</a></p>'
            }
          ]
        }
      })
    })

    const host = Array.from(container.querySelectorAll('div')).find((el) => el.shadowRoot)
    const phishLink = host!.shadowRoot!.querySelector('#ctx-phish') as HTMLAnchorElement
    await act(async () => {
      phishLink.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })
      )
    })

    expect(document.body.textContent).toContain('Deceptive link (userinfo@host) — Opens evil.example')
    expect(document.body.textContent).not.toContain('Open link in browser')

    const safeLink = host!.shadowRoot!.querySelector('#ctx-safe') as HTMLAnchorElement
    await act(async () => {
      safeLink.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 })
      )
    })
    expect(document.body.textContent).toContain('Opens portal.studio.example')
    expect(document.body.textContent).toContain('Open link in browser')
  })
})
