// Things a person sets up once and uses while reading and writing: senders whose pictures load
// without asking, and reusable snippets. Both are kept on this device and, when an account syncs
// through EveryBox Desktop, shared with it so the phone and the computer agree.
import { create } from 'zustand'
import { getKvSetting, listAccounts, searchLocalContacts, setKvSetting, type StoredAccount } from '../db/mobileDatabase'
import {
  companionImageSettings,
  companionSnippets,
  companionTrustedSenders,
  searchCompanionContacts
} from '../sync/companionClient'
import {
  mergeTrustedSenders,
  normalizeTrustedSender,
  parseSnippets,
  parseTrustedSenderChanges,
  rankContactSuggestions,
  snippetError,
  type ContactSuggestion,
  type Snippet,
  type TrustedSenderChanges
} from '../data/composeLogic'
import { useMobileStore } from './useMobileStore'

const TRUSTED_KV = 'trustedImageSenders'
const BLOCK_REMOTE_IMAGES_KV = 'blockRemoteImages'
// Choices made here that the desktop has not been told yet. Without this list, a sender removed on the desktop
// could not be told from one trusted here while it was away, and each would undo the other.
const TRUSTED_CHANGES_KV = 'trustedImageSenderChanges'
// '1' while the desktop has not been told what this device's image setting was changed to
const BLOCK_CHANGED_KV = 'blockRemoteImagesChanged'
const SNIPPETS_KV = 'snippets'

const DEMO_SNIPPETS: Snippet[] = [
  {
    id: 'demo-snippet-thanks',
    title: 'Thanks, will review',
    shortcut: '',
    body: 'Thanks for sending this over. I will review it and get back to you by the end of the week.'
  },
  {
    id: 'demo-snippet-meeting',
    title: 'Suggest a call',
    shortcut: '',
    body: 'Would a short call be easier? I am free most afternoons this week — pick any time that suits you.'
  }
]

function desktopAccount(): StoredAccount | undefined {
  return listAccounts().find((a) => a.isEnabled && a.provider === 'companion' && a.imapHost && a.username)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function readList(key: string): unknown {
  try {
    return JSON.parse(getKvSetting(key) || '[]')
  } catch {
    return []
  }
}

const senderChanges = (): TrustedSenderChanges => parseTrustedSenderChanges(readList(TRUSTED_CHANGES_KV))
const saveSenderChanges = (changes: TrustedSenderChanges): void =>
  setKvSetting(TRUSTED_CHANGES_KV, JSON.stringify(changes))

/** Tells the desktop what was chosen here since it last answered; each choice is forgotten once it is told. */
async function sendImageChoices(account: StoredAccount): Promise<void> {
  if (getKvSetting(BLOCK_CHANGED_KV) === '1') {
    const block = getKvSetting(BLOCK_REMOTE_IMAGES_KV) !== '0'
    await companionImageSettings(account, { blockRemoteImages: block })
    // Unless it was changed again meanwhile
    if ((getKvSetting(BLOCK_REMOTE_IMAGES_KV) !== '0') === block) setKvSetting(BLOCK_CHANGED_KV, '0')
  }
  for (const [sender, change] of Object.entries(senderChanges())) {
    await companionTrustedSenders(account, change === 'add' ? { add: sender } : { remove: sender })
    const { [sender]: told, ...rest } = senderChanges()
    if (told === change) saveSenderChanges(rest)
  }
}

interface ExtrasState {
  /** Which mode the lists below were loaded for; null before the first load */
  loadedFor: 'demo' | 'real' | null
  /** Whether remote images in emails are hidden until requested. Defaults to true (images blocked until requested). */
  blockRemoteImages: boolean
  trustedImageSenders: string[]
  snippets: Snippet[]
  /** True when snippets and trusted senders are shared with EveryBox Desktop */
  sharedWithDesktop: boolean
  ensureLoaded: () => void
  refreshFromDesktop: () => Promise<void>
  setBlockRemoteImages: (block: boolean) => void
  trustImageSender: (sender: string) => void
  untrustImageSender: (sender: string) => void
  /** Saves a new or changed snippet; an error message when it could not be saved */
  saveSnippet: (snippet: Snippet) => Promise<string | null>
  deleteSnippet: (id: string) => Promise<string | null>
}

function tellLater(): void {
  useMobileStore
    .getState()
    .showToast('Saved on this device. Your computer was not reachable; it is told at the next sync.', undefined, 4200)
}

export const useExtrasStore = create<ExtrasState>((set, get) => ({
  loadedFor: null,
  blockRemoteImages: true,
  trustedImageSenders: [],
  snippets: [],
  sharedWithDesktop: false,

  ensureLoaded: () => {
    const mode = useMobileStore.getState().isDemoMode ? 'demo' : 'real'
    if (get().loadedFor === mode) return
    if (mode === 'demo') {
      set({
        loadedFor: mode,
        blockRemoteImages: true,
        trustedImageSenders: [],
        snippets: DEMO_SNIPPETS,
        sharedWithDesktop: false
      })
      return
    }
    try {
      const trusted = mergeTrustedSenders(
        (readList(TRUSTED_KV) as unknown[]).filter((s): s is string => typeof s === 'string')
      )
      // Senders trusted before changes were kept track of are told to the first desktop this device pairs with
      if (getKvSetting(TRUSTED_CHANGES_KV) === null && !desktopAccount()) {
        saveSenderChanges(Object.fromEntries(trusted.map((sender) => [sender, 'add' as const])))
      }
      set({
        loadedFor: mode,
        blockRemoteImages: getKvSetting(BLOCK_REMOTE_IMAGES_KV) !== '0',
        trustedImageSenders: trusted,
        snippets: parseSnippets(readList(SNIPPETS_KV)),
        sharedWithDesktop: Boolean(desktopAccount())
      })
    } catch {
      // Storage is not open yet; the next caller tries again
      return
    }
    void get().refreshFromDesktop()
  },

  refreshFromDesktop: async () => {
    if (useMobileStore.getState().isDemoMode) return
    const account = desktopAccount()
    set({ sharedWithDesktop: Boolean(account) })
    if (!account) return
    try {
      // What was chosen here goes up first; after that the desktop's settings are the ones that count
      await sendImageChoices(account)
      const remote = await companionImageSettings(account)
      // A choice made while the answer was on its way still stands, and goes up next time
      const waiting = senderChanges()
      const senders = mergeTrustedSenders(
        remote.senders.filter((sender) => waiting[sender] !== 'remove'),
        Object.keys(waiting).filter((sender) => waiting[sender] === 'add')
      )
      setKvSetting(TRUSTED_KV, JSON.stringify(senders))
      set({ trustedImageSenders: senders })
      if (typeof remote.blockRemoteImages === 'boolean' && getKvSetting(BLOCK_CHANGED_KV) !== '1') {
        setKvSetting(BLOCK_REMOTE_IMAGES_KV, remote.blockRemoteImages ? '1' : '0')
        set({ blockRemoteImages: remote.blockRemoteImages })
      }
    } catch {
      // An older or unreachable desktop: the settings on this device still apply
    }
    try {
      const snippets = parseSnippets(await companionSnippets(account))
      setKvSetting(SNIPPETS_KV, JSON.stringify(snippets))
      set({ snippets })
    } catch {
      // Same: keep the copy on this device
    }
  },

  setBlockRemoteImages: (block) => {
    set({ blockRemoteImages: block })
    if (useMobileStore.getState().isDemoMode) return
    setKvSetting(BLOCK_REMOTE_IMAGES_KV, block ? '1' : '0')
    const account = desktopAccount()
    if (!account) return
    setKvSetting(BLOCK_CHANGED_KV, '1')
    void sendImageChoices(account).catch(() => tellLater())
  },

  trustImageSender: (sender) => {
    const clean = normalizeTrustedSender(sender)
    if (!clean || get().trustedImageSenders.includes(clean)) return
    const next = mergeTrustedSenders(get().trustedImageSenders, [clean])
    set({ trustedImageSenders: next })
    if (useMobileStore.getState().isDemoMode) return
    setKvSetting(TRUSTED_KV, JSON.stringify(next))
    saveSenderChanges({ ...senderChanges(), [clean]: 'add' })
    const account = desktopAccount()
    if (account) void sendImageChoices(account).catch(() => tellLater())
  },

  untrustImageSender: (sender) => {
    const clean = sender.trim().toLowerCase()
    const next = get().trustedImageSenders.filter((s) => s !== clean)
    set({ trustedImageSenders: next })
    if (useMobileStore.getState().isDemoMode) return
    setKvSetting(TRUSTED_KV, JSON.stringify(next))
    saveSenderChanges({ ...senderChanges(), [clean]: 'remove' })
    const account = desktopAccount()
    if (account) void sendImageChoices(account).catch(() => tellLater())
  },

  saveSnippet: async (snippet) => {
    const problem = snippetError(snippet)
    if (problem) return problem
    const clean: Snippet = { ...snippet, title: snippet.title.trim(), shortcut: (snippet.shortcut || '').trim() }
    const withLocal = (): Snippet[] =>
      parseSnippets([...get().snippets.filter((s) => s.id !== clean.id), clean])
    if (useMobileStore.getState().isDemoMode) {
      set({ snippets: withLocal() })
      return null
    }
    const account = desktopAccount()
    try {
      const next = account ? parseSnippets(await companionSnippets(account, { save: clean })) : withLocal()
      setKvSetting(SNIPPETS_KV, JSON.stringify(next))
      set({ snippets: next })
      return null
    } catch (err) {
      return `Could not save the snippet: ${errorText(err)}`
    }
  },

  deleteSnippet: async (id) => {
    const withoutLocal = (): Snippet[] => get().snippets.filter((s) => s.id !== id)
    if (useMobileStore.getState().isDemoMode) {
      set({ snippets: withoutLocal() })
      return null
    }
    const account = desktopAccount()
    try {
      const next = account ? parseSnippets(await companionSnippets(account, { deleteId: id })) : withoutLocal()
      setKvSetting(SNIPPETS_KV, JSON.stringify(next))
      set({ snippets: next })
      return null
    } catch (err) {
      return `Could not delete the snippet: ${errorText(err)}`
    }
  }
}))

export function newSnippetId(): string {
  return `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * People to offer while a recipient is typed: senders in the mail on this device at once, joined by
 * the contact list of the desktop the sending account syncs through (people it has written to) when it
 * answers. No other computer is told what is typed, and its suggestions come after this device's own.
 */
export async function suggestContacts(
  sendingAccountId: string,
  token: string,
  exclude: string[],
  onMore?: (list: ContactSuggestion[]) => void
): Promise<ContactSuggestion[]> {
  const state = useMobileStore.getState()
  if (token.trim().length < 1) return []
  if (state.isDemoMode) {
    const people: ContactSuggestion[] = []
    for (const t of state.threads) {
      people.push({ email: t.latestFrom.email, name: t.latestFrom.name })
      for (const m of t.messages) people.push({ email: m.fromEmail, name: m.fromName })
    }
    return rankContactSuggestions(token, [people], exclude)
  }
  let local: ContactSuggestion[] = []
  try {
    local = searchLocalContacts(token, 8)
  } catch {
    local = []
  }
  const account = listAccounts().find((a) => a.id === sendingAccountId && a.isEnabled && a.provider === 'companion')
  if (account && onMore) {
    void searchCompanionContacts(account, token, 8)
      .then((remote) => onMore(rankContactSuggestions(token, [local, remote], exclude)))
      .catch(() => {})
  }
  return rankContactSuggestions(token, [local], exclude)
}
