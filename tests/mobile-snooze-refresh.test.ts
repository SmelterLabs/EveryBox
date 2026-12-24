import { beforeEach, describe, expect, it, vi } from 'vitest'

const kv = new Map<string, string>()
const account = (id: string, provider: string, extra = {}) => ({ id, provider, isEnabled: true, imapHost: 'http://192.0.2.5:47832', username: `desk-${id}`, ...extra })
let accounts: ReturnType<typeof account>[] = []
vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getKvSetting: (key: string) => kv.get(key) ?? null,
  setKvSetting: (key: string, value: string) => void kv.set(key, value),
  listAccounts: () => accounts
}))
vi.mock('../apps/mobile/src/store/useMobileStore', () => ({
  useMobileStore: { getState: () => ({ isDemoMode: false, showToast: vi.fn() }) }
}))
const desktopState = vi.fn()
vi.mock('../apps/mobile/src/sync/companionClient', () => ({
  companionDesktopAccountId: (a: { username: string }) => a.username,
  companionWorkflowState: () => desktopState(),
  companionWorkspaces: async () => []
}))

const { useWorkflowStore } = await import('../apps/mobile/src/store/useWorkflowStore')
const HOUR = 3_600_000

describe('snoozes on a phone that is also paired with a computer', () => {
  beforeEach(() => kv.clear())

  it('keeps those the computer does not own, and takes its answer for those it does', async () => {
    accounts = [
      account('paired', 'companion'),
      account('direct', 'gmail', { imapHost: undefined }),
      account('elsewhere', 'companion', { imapHost: 'http://192.0.2.9:47832' })
    ]
    const later = Date.now() + HOUR
    useWorkflowStore.setState({
      snoozed: { 'direct::t1': later, 'elsewhere::t1': later, 'direct::past': Date.now() - HOUR, 'paired::woken': later, 'paired::moved': later }
    })
    desktopState.mockResolvedValue({
      snoozed: [
        { accountId: 'desk-paired', threadId: 'moved', until: later + HOUR },
        { accountId: 'desk-paired', threadId: 'new', until: later }
      ],
      reminders: []
    })
    await useWorkflowStore.getState().refreshFromDesktop()
    const expected = { 'direct::t1': later, 'elsewhere::t1': later, 'paired::moved': later + HOUR, 'paired::new': later }
    expect(useWorkflowStore.getState().snoozed).toEqual(expected)
    // Also after the app is closed and opened
    expect(JSON.parse(kv.get('snoozedThreads')!)).toEqual(expected)
  })
})
