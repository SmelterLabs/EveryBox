import { beforeEach, describe, expect, it, vi } from 'vitest'

// The phone's settings table, the paired desktop's settings, and whether it can be reached
const kv = new Map<string, string>()
const desktop = { senders: [] as string[], block: false, reachable: true }
let accounts: Array<Record<string, unknown>> = []
const toasts: string[] = []
const asked: Array<{ account: string; query: string }> = []

vi.mock('../apps/mobile/src/db/mobileDatabase', () => ({
  getKvSetting: (key: string) => kv.get(key) ?? null,
  setKvSetting: (key: string, value: string) => void kv.set(key, value),
  listAccounts: () => accounts,
  searchLocalContacts: () => [{ email: 'dana@example.com', name: 'Dana Local' }]
}))
vi.mock('../apps/mobile/src/store/useMobileStore', () => ({
  useMobileStore: { getState: () => ({ isDemoMode: false, threads: [], showToast: (text: string) => void toasts.push(text) }) }
}))
vi.mock('../apps/mobile/src/sync/companionClient', () => {
  const settings = async (_account: unknown, change?: Record<string, unknown>) => {
    if (!desktop.reachable) throw new Error('unreachable')
    if (change && 'add' in change) desktop.senders = [...new Set([...desktop.senders, String(change.add)])]
    if (change && 'remove' in change) desktop.senders = desktop.senders.filter((s) => s !== change.remove)
    if (change && 'blockRemoteImages' in change) desktop.block = change.blockRemoteImages === true
    return { senders: [...desktop.senders], blockRemoteImages: desktop.block }
  }
  return {
    companionImageSettings: settings,
    companionTrustedSenders: async (account: unknown, change?: Record<string, unknown>) => (await settings(account, change)).senders,
    companionSnippets: async () => [],
    searchCompanionContacts: async (account: { id: string }, query: string) => {
      asked.push({ account: account.id, query })
      return [{ email: 'danger@desktop.example', name: 'Dana' }]
    }
  }
})

const { suggestContacts, useExtrasStore } = await import('../apps/mobile/src/store/useExtrasStore')
const { shouldAllowRemoteImages } = await import('../apps/mobile/src/data/composeLogic')
const paired = { id: 'paired', provider: 'companion', isEnabled: true, imapHost: 'http://192.168.1.5:47832', username: 'desk' }
const store = () => useExtrasStore.getState()
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  kv.clear()
  Object.assign(desktop, { senders: [], block: false, reachable: true })
  accounts = [paired]
  toasts.length = 0
  asked.length = 0
  useExtrasStore.setState({ loadedFor: null, blockRemoteImages: false, trustedImageSenders: [] })
})

describe('image settings shared with the desktop', () => {
  it('lets a sender removed on the desktop stay removed', async () => {
    desktop.senders = ['news@example.com']
    store().ensureLoaded()
    await settle()
    expect(store().trustedImageSenders).toEqual(['news@example.com'])
    desktop.senders = []
    await store().refreshFromDesktop()
    expect(store().trustedImageSenders).toEqual([])
    expect(desktop.senders).toEqual([])
  })

  it('tells the desktop later what was chosen while it was away', async () => {
    desktop.senders = ['old@example.com']
    store().ensureLoaded()
    await settle()
    desktop.reachable = false
    store().setBlockRemoteImages(true)
    store().trustImageSender('new@example.com')
    store().untrustImageSender('old@example.com')
    await settle()
    expect(toasts.length).toBeGreaterThan(0)
    await store().refreshFromDesktop()
    expect(store()).toMatchObject({ blockRemoteImages: true, trustedImageSenders: ['new@example.com'] })

    desktop.reachable = true
    await store().refreshFromDesktop()
    expect(desktop).toMatchObject({ block: true, senders: ['new@example.com'] })
    expect(store()).toMatchObject({ blockRemoteImages: true, trustedImageSenders: ['new@example.com'] })

    // Told once: from now on the desktop's own changes count again
    Object.assign(desktop, { block: false, senders: [] })
    await store().refreshFromDesktop()
    expect(store()).toMatchObject({ blockRemoteImages: false, trustedImageSenders: [] })
  })

  it('takes senders trusted before any desktop was paired along to the first one', async () => {
    accounts = []
    kv.set('trustedImageSenders', JSON.stringify(['shop@example.com']))
    store().ensureLoaded()
    accounts = [paired]
    desktop.senders = ['news@example.com']
    await store().refreshFromDesktop()
    expect(desktop.senders).toEqual(['news@example.com', 'shop@example.com'])
    expect(store().trustedImageSenders).toEqual(['news@example.com', 'shop@example.com'])
  })
})

describe('which messages load pictures by themselves', () => {
  const base = {
    settingsLoaded: true,
    blockRemoteImages: true,
    shownOnce: false,
    senderEmail: 'news@shop.example',
    senderVerified: true,
    folderRole: 'inbox',
    trustedSenders: ['shop.example']
  }

  it('trusts a sender only when the mail server vouched for it, and never in Junk or Trash', () => {
    expect(shouldAllowRemoteImages(base)).toBe(true)
    expect(shouldAllowRemoteImages({ ...base, senderVerified: false })).toBe(false)
    expect(shouldAllowRemoteImages({ ...base, senderVerified: undefined })).toBe(false)
    expect(shouldAllowRemoteImages({ ...base, folderRole: 'junk' })).toBe(false)
    expect(shouldAllowRemoteImages({ ...base, folderRole: 'trash' })).toBe(false)
    expect(shouldAllowRemoteImages({ ...base, trustedSenders: [] })).toBe(false)
  })

  it('loads nothing by itself before the saved setting is known, and anything once asked', () => {
    expect(shouldAllowRemoteImages({ ...base, blockRemoteImages: false, settingsLoaded: false })).toBe(false)
    expect(shouldAllowRemoteImages({ ...base, blockRemoteImages: false, senderVerified: false })).toBe(true)
    expect(shouldAllowRemoteImages({ ...base, senderVerified: false, settingsLoaded: false, shownOnce: true })).toBe(true)
  })
})

describe('people offered while a recipient is typed', () => {
  it('asks only the desktop the sending account syncs through, and lists this device first', async () => {
    accounts = [paired, { id: 'direct', provider: 'gmail', isEnabled: true }]
    const answers: unknown[] = []
    await suggestContacts('direct', 'dan', [], (list) => answers.push(list))
    await settle()
    expect(asked).toEqual([])
    await suggestContacts('paired', 'dan', [], (list) => answers.push(list))
    await settle()
    expect(asked).toEqual([{ account: 'paired', query: 'dan' }])
    expect(answers).toEqual([[{ email: 'dana@example.com', name: 'Dana Local' }, { email: 'danger@desktop.example', name: 'Dana' }]])
  })
})
