// Things a person sets up once and uses while reading and writing: senders whose pictures load
// without asking, and reusable snippets. Both are kept on this device and, when an account syncs
// through EveryBox Desktop, shared with it so the phone and the computer agree.
import { create } from 'zustand'
import { getKvSetting, listAccounts, searchLocalContacts, setKvSetting, type StoredAccount } from '../db/mobileDatabase'
import {
  companionSnippets,
  companionTrustedSenders,
  searchCompanionContacts
} from '../sync/companionClient'
import {
  mergeTrustedSenders,
  normalizeTrustedSender,
  parseSnippets,
  rankContactSuggestions,
  snippetError,
  type ContactSuggestion,
  type Snippet
} from '../data/composeLogic'
import { useMobileStore } from './useMobileStore'

const TRUSTED_KV = 'trustedImageSenders'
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

interface ExtrasState {
  /** Which mode the lists below were loaded for; null before the first load */
  loadedFor: 'demo' | 'real' | null
  trustedImageSenders: string[]
  snippets: Snippet[]
  /** True when snippets and trusted senders are shared with EveryBox Desktop */
  sharedWithDesktop: boolean
  ensureLoaded: () => void
  refreshFromDesktop: () => Promise<void>
  trustImageSender: (sender: string) => void
  untrustImageSender: (sender: string) => void
  /** Saves a new or changed snippet; an error message when it could not be saved */
  saveSnippet: (snippet: Snippet) => Promise<string | null>
  deleteSnippet: (id: string) => Promise<string | null>
}

export const useExtrasStore = create<ExtrasState>((set, get) => ({
  loadedFor: null,
  trustedImageSenders: [],
  snippets: [],
  sharedWithDesktop: false,

  ensureLoaded: () => {
    const mode = useMobileStore.getState().isDemoMode ? 'demo' : 'real'
    if (get().loadedFor === mode) return
    if (mode === 'demo') {
      set({ loadedFor: mode, trustedImageSenders: [], snippets: DEMO_SNIPPETS, sharedWithDesktop: false })
      return
    }
    try {
      set({
        loadedFor: mode,
        trustedImageSenders: mergeTrustedSenders(
          (readList(TRUSTED_KV) as unknown[]).filter((s): s is string => typeof s === 'string')
        ),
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
      // Senders trusted on this phone while the desktop was unreachable are sent up, then both lists match
      const remote = await companionTrustedSenders(account)
      const local = get().trustedImageSenders
      for (const sender of local) {
        if (!remote.includes(sender)) await companionTrustedSenders(account, { add: sender })
      }
      const merged = mergeTrustedSenders(remote, local)
      setKvSetting(TRUSTED_KV, JSON.stringify(merged))
      set({ trustedImageSenders: merged })
    } catch {
      // An older or unreachable desktop: the list on this device still applies
    }
    try {
      const snippets = parseSnippets(await companionSnippets(account))
      setKvSetting(SNIPPETS_KV, JSON.stringify(snippets))
      set({ snippets })
    } catch {
      // Same: keep the copy on this device
    }
  },

  trustImageSender: (sender) => {
    const clean = normalizeTrustedSender(sender)
    if (!clean || get().trustedImageSenders.includes(clean)) return
    const next = mergeTrustedSenders(get().trustedImageSenders, [clean])
    set({ trustedImageSenders: next })
    if (useMobileStore.getState().isDemoMode) return
    setKvSetting(TRUSTED_KV, JSON.stringify(next))
    const account = desktopAccount()
    if (account) void companionTrustedSenders(account, { add: clean }).catch(() => {})
  },

  untrustImageSender: (sender) => {
    const clean = sender.trim().toLowerCase()
    const next = get().trustedImageSenders.filter((s) => s !== clean)
    set({ trustedImageSenders: next })
    if (useMobileStore.getState().isDemoMode) return
    setKvSetting(TRUSTED_KV, JSON.stringify(next))
    const account = desktopAccount()
    if (account) {
      void companionTrustedSenders(account, { remove: clean }).catch(() => {
        useMobileStore
          .getState()
          .showToast('Removed here. Your computer was not reachable, so remove it there too.', undefined, 4200)
      })
    }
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
 * the desktop's contact list (people the account has written to) when it answers.
 */
export async function suggestContacts(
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
  const account = desktopAccount()
  if (account && onMore) {
    void searchCompanionContacts(account, token, 8)
      .then((remote) => onMore(rankContactSuggestions(token, [remote, local], exclude)))
      .catch(() => {})
  }
  return rankContactSuggestions(token, [local], exclude)
}
