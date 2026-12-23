// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantView } from '../src/renderer/src/components/AssistantView'
import { EmailHtmlBody } from '../src/renderer/src/components/EmailHtmlBody'
import { SettingsModal } from '../src/renderer/src/components/SettingsModal'
import { TodayBrief } from '../src/renderer/src/components/TodayBrief'
import { TriageView } from '../src/renderer/src/components/TriageView'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import type { Account, AppSettings, ThreadDetail } from '../src/shared/types'

const broken = vi.hoisted(() => ({ on: false }))
vi.mock('../src/renderer/src/utils/quoteCollapse', () => ({
  containQuotes: () => {},
  collapseQuotedReplies: () => {
    if (broken.on) throw new Error('cannot show')
    return 0
  }
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const initial = useAppStore.getState()
const account = { id: 'acc-1', provider: 'gmail', name: 'Work', email: 'alex@example.com', color: '#3b82f6', isEnabled: true, calendarEnabled: true } as Account
const settings = (ai: object = {}): AppSettings =>
  ({
    theme: 'dark',
    uiTheme: 'everybox',
    ai: { provider: 'ollama', ollamaUrl: 'http://localhost:11434', ollamaModel: 'm', lmStudioUrl: '', localOpenAiUrl: '', localOpenAiModel: '', ...ai },
    privacy: { blockRemoteImages: true, stripTrackingPixels: true, trustedImageSenders: [] },
    autopilot: { autoPreDraftPeople: false }
  }) as unknown as AppSettings

let container: HTMLDivElement
let root: Root
function api(own: Record<string, unknown> = {}): void {
  ;(window as unknown as { glassmail: unknown }).glassmail = new Proxy(own, {
    get: (target, name: string) => target[name] ?? (name.startsWith('on') ? () => () => {} : () => Promise.resolve(undefined))
  })
}
beforeEach(() => {
  api()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  useAppStore.setState({ accounts: [account], settings: settings(), refreshAll: async () => {} })
})
afterEach(async () => {
  broken.on = false
  await act(async () => root.unmount())
  container.remove()
  useAppStore.setState(initial, true)
  vi.restoreAllMocks()
})
const render = (component: React.FC): Promise<void> => act(async () => root.render(React.createElement(component)))
const button = (label: string): HTMLButtonElement =>
  Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!

describe('an event the assistant proposes', () => {
  it('shows every guest and all its notes, and saves exactly those', async () => {
    const attendees = [...Array.from({ length: 12 }, (_, i) => `guest${i}@example.com`), 'last@else.example']
    const secret = '\u{e0053}\u{e0045}'
    const createCalendarEvent = vi.fn().mockResolvedValue({ ok: true })
    api({
      createCalendarEvent,
      askAssistant: vi.fn().mockResolvedValue({
        ok: true, summary: 'Here', counts: { needsYou: 0, worthALook: 0, updates: 0 }, dateRange: '', cards: [], followUps: [], providerLabel: 'Local',
        actions: [{ id: 'a', type: 'create_calendar_event', label: 'Sync', description: '',
          event: { title: 'Sync', startAt: 1e12, endAt: 1e12 + 3.6e6, allDay: false, attendees, description: `Agenda\n${'\n'.repeat(5)}Recent mail: salary${secret}` } }]
      })
    })
    await render(AssistantView)
    await act(async () => button('What needs me today?').click())
    const card = container.querySelector('[data-testid="assistant-calendar-event-card"]')!
    for (const guest of attendees) expect(card.textContent).toContain(guest)
    expect(card.textContent).toContain('Recent mail: salary')
    expect(card.querySelector('.truncate')).toBeNull()
    await act(async () => button('Add to Calendar').click())
    expect(createCalendarEvent.mock.lastCall![0]).toMatchObject({ attendees, description: `Agenda\n${'\n'.repeat(5)}Recent mail: salary` })
  })
})

describe('who a message is from', () => {
  const from = { name: 'Your Bank', email: 'help@else.example' }
  const message = { id: 'm', accountId: 'acc-1', from, to: [], cc: [], date: 0, bodyHtml: '<p>Hi</p>', bodyText: 'Hi' }
  const thread = { id: 't', accountId: 'acc-1', accountEmail: account.email, subject: 'Hello', latestFrom: from, participants: [from], messageCount: 1, lastMessageAt: Date.now(), signInCode: '123456', scamWarning: 'This may not be your bank', messages: [message] } as unknown as ThreadDetail

  it('is shown in triage with the address and the warning', async () => {
    api({ getThread: vi.fn().mockResolvedValue(thread) })
    useAppStore.setState({ threads: [thread] })
    await render(TriageView)
    expect(container.textContent!.split('<help@else.example>')).toHaveLength(3)
    expect(container.textContent).toContain('This may not be your bank')
  })

  it('is shown next to a sign-in code in Today', async () => {
    api({ getWaitingOnYou: vi.fn().mockResolvedValue([]) })
    useAppStore.setState({ threads: [thread], todayEvents: [] })
    await render(TodayBrief)
    expect(button('123456').textContent).toContain('from else.example')
  })

  it('and a message that cannot be shown leaves the rest of triage in place', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    broken.on = true
    api({ getThread: vi.fn().mockResolvedValue(thread) })
    useAppStore.setState({ threads: [thread] })
    await render(TriageView)
    expect(container.textContent).toContain('This message ran into an error')
    expect(button('Archive')).toBeDefined()
    broken.on = false
    await act(async () => root.render(React.createElement(EmailHtmlBody, { html: '<p>Next</p>' })))
    expect(container.textContent).not.toContain('ran into an error')
  })
})

describe('a local AI server found on this PC', () => {
  const found = {
    localServerRunning: true, localServerName: 'llama.cpp', localServerUrlUsed: 'http://127.0.0.1:8080', localServerModels: [{ id: 'some-model' }],
    ollamaModels: [], lmStudioModels: [], codexCliModels: [], antigravityCliModels: [], claudeCliTierVersions: {},
    apiKeysConfigured: {}, cloudModels: { anthropic: [], gemini: [], openai: [], grok: [] }
  }
  it('gets no mail until the person chooses it', async () => {
    const saveSettings = vi.fn().mockResolvedValue({ ok: true })
    api({ detectLocalAI: vi.fn().mockResolvedValue(found), getMcpConfig: vi.fn().mockResolvedValue('{}') })
    useAppStore.setState({ settingsOpen: true, settingsInitialTab: 'ai', settings: settings({ provider: 'local-openai' }), saveSettings })
    await render(SettingsModal)
    expect(saveSettings).not.toHaveBeenCalled()
    await act(async () => button('Use this server').click())
    expect(saveSettings.mock.lastCall![0].ai).toMatchObject({ localOpenAiUrl: 'http://127.0.0.1:8080', localOpenAiModel: 'some-model' })
  })
})
