// Snoozed conversations, follow-up reminders and saved workspaces. All three are kept on this
// device; for accounts synced through EveryBox Desktop they are also kept there, so the phone
// and the computer agree.
import { useMemo } from 'react'
import { create } from 'zustand'
import type { Reminder, Workspace } from '@everybox/shared'
import { getKvSetting, listAccounts, setKvSetting, type StoredAccount } from '../db/mobileDatabase'
import {
  changeCompanionReminder,
  companionDesktopAccountId,
  companionWorkflowState,
  companionWorkspaces,
  createCompanionReminder,
  snoozeCompanionThreads
} from '../sync/companionClient'
import { formatScheduleLabel } from '../data/composeLogic'
import {
  desktopThreadIdOf,
  parseReminders,
  parseSnoozeMap,
  parseWorkspaces,
  phoneThreadId,
  workspaceError,
  workspaceScope,
  type MobileReminder,
  type MobileWorkspace,
  type SnoozeMap
} from '../data/workflowLogic'
import { useMobileStore } from './useMobileStore'

const SNOOZE_KV = 'snoozedThreads'
const REMINDERS_KV = 'followUpReminders'
const WORKSPACES_KV = 'savedWorkspaces'
const ACTIVE_WORKSPACE_KV = 'activeWorkspaceId'
const DESKTOP_PREFIX = 'desktop:'

const HOUR = 3_600_000

function demoWorkspaces(): MobileWorkspace[] {
  return [
    { id: 'demo-ws-work', name: 'Work day', accountIds: ['acc-work', 'acc-studio'], color: '#3b82f6', origin: 'device' },
    { id: 'demo-ws-home', name: 'Home', accountIds: ['acc-personal'], color: '#f59e0b', origin: 'device' }
  ]
}

function demoReminders(now: number): MobileReminder[] {
  return [
    {
      id: 'demo-reminder-brand',
      threadId: 't-brand',
      accountId: 'acc-studio',
      title: 'Follow up: Brand guidelines PDF & Android icon grid',
      subject: 'Brand guidelines PDF & Android icon grid',
      sender: 'Devon Park',
      dueAt: now - HOUR,
      onlyIfNoReply: false,
      origin: 'device'
    }
  ]
}

/** The paired accounts, grouped behind the one that is used to reach the desktop. */
export function desktopLink(): { channel: StoredAccount; phoneIdByDesktopId: Map<string, string>; accounts: StoredAccount[] } | null {
  const paired = listAccounts().filter((a) => a.isEnabled && a.provider === 'companion' && a.imapHost && a.username)
  const channel = paired[0]
  if (!channel) return null
  const accounts = paired.filter((a) => a.imapHost === channel.imapHost)
  return {
    channel,
    accounts,
    phoneIdByDesktopId: new Map(accounts.map((a) => [companionDesktopAccountId(a), a.id]))
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function readJson(key: string, fallback: unknown): unknown {
  try {
    return JSON.parse(getKvSetting(key) || 'null') ?? fallback
  } catch {
    return fallback
  }
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function reminderFromDesktop(r: Reminder, phoneIdByDesktopId: Map<string, string>): MobileReminder {
  const phoneAccountId = r.accountId ? phoneIdByDesktopId.get(r.accountId) : undefined
  return {
    id: `${DESKTOP_PREFIX}${r.id}`,
    threadId: phoneAccountId && r.threadId ? phoneThreadId(phoneAccountId, r.threadId) : undefined,
    accountId: phoneAccountId,
    title: r.title,
    subject: r.threadSubject,
    sender: r.threadSender,
    dueAt: r.dueAt,
    onlyIfNoReply: Boolean(r.onlyIfNoReply),
    origin: 'desktop'
  }
}

function workspaceFromDesktop(w: Workspace, phoneIdByDesktopId: Map<string, string>): MobileWorkspace | null {
  const accountIds = w.accountIds.map((id) => phoneIdByDesktopId.get(id)).filter((id): id is string => Boolean(id))
  // A workspace made only of accounts this device has not added has nothing to show here
  if (w.accountIds.length > 0 && accountIds.length === 0) return null
  return { id: `${DESKTOP_PREFIX}${w.id}`, name: w.name, accountIds, color: w.color, origin: 'desktop' }
}

export type WorkflowPanel = 'workspaces' | 'new-workspace' | 'snoozed'

interface WorkflowState {
  loadedFor: 'demo' | 'real' | null
  snoozed: SnoozeMap
  reminders: MobileReminder[]
  workspaces: MobileWorkspace[]
  activeWorkspaceId: string | null
  /** True when an account syncs through EveryBox Desktop, which then keeps these too */
  sharedWithDesktop: boolean
  /** The panel the mail screen is showing; kept here so the folder pane and the header can both open it */
  openPanel: WorkflowPanel | null
  setOpenPanel: (panel: WorkflowPanel | null) => void
  ensureLoaded: () => void
  refreshFromDesktop: () => Promise<void>
  /** Hides conversations until a time; null brings them back now. */
  snoozeThreads: (threadIds: string[], until: number | null) => void
  addReminder: (input: {
    threadId?: string
    accountId?: string
    subject?: string
    sender?: string
    title: string
    dueAt: number
    onlyIfNoReply?: boolean
  }) => Promise<string | null>
  completeReminder: (id: string) => Promise<void>
  moveReminder: (id: string, dueAt: number) => Promise<void>
  /** Saves a new or changed workspace; an error message when it could not be saved. */
  saveWorkspace: (draft: { id?: string; name: string; accountIds: string[]; color: string }) => Promise<string | null>
  deleteWorkspace: (id: string) => Promise<string | null>
  setActiveWorkspace: (id: string | null) => void
}

export const useWorkflowStore = create<WorkflowState>((set, get) => {
  const isDemo = (): boolean => useMobileStore.getState().isDemoMode
  const toast = (message: string, onUndo?: () => void): void =>
    useMobileStore.getState().showToast(message, onUndo, onUndo ? 5000 : 3200)

  const persist = (): void => {
    if (isDemo()) return
    const s = get()
    try {
      setKvSetting(SNOOZE_KV, JSON.stringify(s.snoozed))
      setKvSetting(REMINDERS_KV, JSON.stringify(s.reminders))
      setKvSetting(WORKSPACES_KV, JSON.stringify(s.workspaces))
      setKvSetting(ACTIVE_WORKSPACE_KV, s.activeWorkspaceId ?? '')
    } catch {
      // Kept for this session; the next change tries to store it again
    }
  }

  const setReminders = (reminders: MobileReminder[]): void => {
    set({ reminders: [...reminders].sort((a, b) => a.dueAt - b.dueAt) })
    persist()
  }

  return {
    loadedFor: null,
    snoozed: {},
    reminders: [],
    workspaces: [],
    activeWorkspaceId: null,
    sharedWithDesktop: false,
    openPanel: null,
    setOpenPanel: (openPanel) => set({ openPanel }),

    ensureLoaded: () => {
      const mode = isDemo() ? 'demo' : 'real'
      if (get().loadedFor === mode) return
      const now = Date.now()
      if (mode === 'demo') {
        set({
          loadedFor: mode,
          snoozed: {},
          reminders: demoReminders(now),
          workspaces: demoWorkspaces(),
          activeWorkspaceId: null,
          sharedWithDesktop: false
        })
        return
      }
      try {
        const workspaces = parseWorkspaces(readJson(WORKSPACES_KV, []))
        const active = getKvSetting(ACTIVE_WORKSPACE_KV) || null
        set({
          loadedFor: mode,
          snoozed: parseSnoozeMap(readJson(SNOOZE_KV, {}), now),
          reminders: parseReminders(readJson(REMINDERS_KV, [])),
          workspaces,
          activeWorkspaceId: active && workspaces.some((w) => w.id === active) ? active : null,
          sharedWithDesktop: Boolean(desktopLink())
        })
      } catch {
        // Storage is not open yet; the next caller tries again
        return
      }
      void get().refreshFromDesktop()
    },

    refreshFromDesktop: async () => {
      if (isDemo()) return
      const link = desktopLink()
      set({ sharedWithDesktop: Boolean(link) })
      if (!link) return
      try {
        const [state, desktopWorkspaces] = await Promise.all([
          companionWorkflowState(link.channel),
          companionWorkspaces(link.channel)
        ])
        const now = Date.now()
        // What this device keeps by itself stays; what the desktop keeps is replaced by its answer
        const ownedByDesktop = new Set(link.accounts.map((a) => a.id))
        const snoozed: SnoozeMap = {}
        for (const [id, until] of Object.entries(get().snoozed)) {
          if (!ownedByDesktop.has(id.split('::')[0]) && until > now) snoozed[id] = until
        }
        for (const s of state.snoozed) {
          const phoneAccountId = link.phoneIdByDesktopId.get(s.accountId)
          if (phoneAccountId && s.until > now) snoozed[phoneThreadId(phoneAccountId, s.threadId)] = s.until
        }
        const reminders = [
          ...get().reminders.filter((r) => r.origin === 'device'),
          ...state.reminders.map((r) => reminderFromDesktop(r, link.phoneIdByDesktopId))
        ].sort((a, b) => a.dueAt - b.dueAt)
        const workspaces = [
          ...get().workspaces.filter((w) => w.origin === 'device'),
          ...desktopWorkspaces
            .map((w) => workspaceFromDesktop(w, link.phoneIdByDesktopId))
            .filter((w): w is MobileWorkspace => w !== null)
        ]
        const active = get().activeWorkspaceId
        set({
          snoozed,
          reminders,
          workspaces,
          activeWorkspaceId: active && workspaces.some((w) => w.id === active) ? active : null
        })
        persist()
      } catch {
        // The desktop is out of reach; what is stored here keeps working until it is back
      }
    },

    snoozeThreads: (threadIds, until) => {
      if (threadIds.length === 0) return
      const before = get().snoozed
      const next: SnoozeMap = { ...before }
      for (const id of threadIds) {
        if (until === null) delete next[id]
        else next[id] = until
      }
      set({ snoozed: next })
      persist()

      const pushToDesktop = (ids: string[], time: number | null): void => {
        if (isDemo()) return
        const link = desktopLink()
        if (!link) return
        const pairedIds = new Set(link.accounts.map((a) => a.id))
        const desktopIds = ids
          .filter((id) => pairedIds.has(id.slice(0, Math.max(0, id.indexOf('::')))))
          .map((id) => desktopThreadIdOf(id))
          .filter((id): id is string => id !== null)
        if (desktopIds.length === 0) return
        void snoozeCompanionThreads(link.channel, desktopIds, time).catch(() => {
          toast('EveryBox on your computer could not be reached, so this is snoozed on this device only.')
        })
      }
      pushToDesktop(threadIds, until)

      const count = threadIds.length === 1 ? 'Conversation' : `${threadIds.length} conversations`
      if (until === null) {
        toast(`${count} back in the Inbox`)
        return
      }
      toast(`${count} snoozed until ${formatScheduleLabel(until, Date.now())}`, () => {
        const restored: SnoozeMap = { ...get().snoozed }
        for (const id of threadIds) {
          if (before[id]) restored[id] = before[id]
          else delete restored[id]
        }
        set({ snoozed: restored })
        persist()
        pushToDesktop(threadIds, null)
      })
    },

    addReminder: async (input) => {
      const title = input.title.trim() || (input.subject ? `Follow up: ${input.subject}` : '')
      if (!title) return 'Give the reminder a title.'
      if (input.dueAt <= Date.now()) return 'Pick a time in the future.'
      const link = isDemo() ? null : desktopLink()
      const desktopId = input.threadId ? desktopThreadIdOf(input.threadId) : null
      const onDesktop = Boolean(link && desktopId && link.accounts.some((a) => a.id === input.accountId))
      if (link && onDesktop && desktopId) {
        try {
          const made = await createCompanionReminder(link.channel, {
            desktopThreadId: desktopId,
            title,
            dueAt: input.dueAt,
            onlyIfNoReply: input.onlyIfNoReply
          })
          setReminders([...get().reminders, reminderFromDesktop(made, link.phoneIdByDesktopId)])
          return null
        } catch (err) {
          return `EveryBox on your computer could not save the reminder: ${errorText(err)}`
        }
      }
      setReminders([
        ...get().reminders,
        {
          id: newId('rem'),
          threadId: input.threadId,
          accountId: input.accountId,
          title: title.slice(0, 200),
          subject: input.subject,
          sender: input.sender,
          dueAt: input.dueAt,
          onlyIfNoReply: false,
          origin: 'device'
        }
      ])
      return null
    },

    completeReminder: async (id) => {
      const reminder = get().reminders.find((r) => r.id === id)
      if (!reminder) return
      setReminders(get().reminders.filter((r) => r.id !== id))
      if (reminder.origin !== 'desktop' || isDemo()) return
      const link = desktopLink()
      if (!link) return
      try {
        await changeCompanionReminder(link.channel, { complete: id.slice(DESKTOP_PREFIX.length) })
      } catch {
        setReminders([...get().reminders, reminder])
        toast('EveryBox on your computer could not be reached, so the reminder is still open.')
      }
    },

    moveReminder: async (id, dueAt) => {
      const reminder = get().reminders.find((r) => r.id === id)
      if (!reminder) return
      setReminders(get().reminders.map((r) => (r.id === id ? { ...r, dueAt } : r)))
      if (reminder.origin !== 'desktop' || isDemo()) return
      const link = desktopLink()
      if (!link) return
      try {
        await changeCompanionReminder(link.channel, { snooze: id.slice(DESKTOP_PREFIX.length), dueAt })
      } catch {
        setReminders(get().reminders.map((r) => (r.id === id ? reminder : r)))
        toast('EveryBox on your computer could not be reached, so the reminder was not moved.')
      }
    },

    saveWorkspace: async (draft) => {
      const existing = draft.id ? get().workspaces.find((w) => w.id === draft.id) : undefined
      const problem = workspaceError(draft, get().workspaces)
      if (problem) return problem
      const name = draft.name.trim()
      const link = isDemo() ? null : desktopLink()
      const pairedIds = new Set(link?.accounts.map((a) => a.id) ?? [])
      // A workspace of only paired accounts is kept by the desktop, so it shows there as well
      const onDesktop = existing
        ? existing.origin === 'desktop'
        : Boolean(link) && draft.accountIds.every((id) => pairedIds.has(id))
      if (existing?.origin === 'desktop' && draft.accountIds.some((id) => !pairedIds.has(id))) {
        return 'This workspace is shared with your computer, so it can only hold accounts synced through it.'
      }
      if (link && onDesktop) {
        const desktopIdByPhoneId = new Map(link.accounts.map((a) => [a.id, companionDesktopAccountId(a)]))
        try {
          const all = await companionWorkspaces(link.channel, {
            save: {
              id: existing ? existing.id.slice(DESKTOP_PREFIX.length) : undefined,
              name,
              accountIds: draft.accountIds.map((id) => desktopIdByPhoneId.get(id)).filter((id): id is string => Boolean(id)),
              color: draft.color
            }
          })
          set({
            workspaces: [
              ...get().workspaces.filter((w) => w.origin === 'device'),
              ...all.map((w) => workspaceFromDesktop(w, link.phoneIdByDesktopId)).filter((w): w is MobileWorkspace => w !== null)
            ]
          })
          persist()
          return null
        } catch (err) {
          return `EveryBox on your computer could not save the workspace: ${errorText(err)}`
        }
      }
      const saved: MobileWorkspace = {
        id: existing?.id ?? newId('ws'),
        name,
        accountIds: draft.accountIds,
        color: draft.color,
        origin: 'device'
      }
      set({
        workspaces: existing
          ? get().workspaces.map((w) => (w.id === saved.id ? saved : w))
          : [...get().workspaces, saved]
      })
      persist()
      return null
    },

    deleteWorkspace: async (id) => {
      const target = get().workspaces.find((w) => w.id === id)
      if (!target) return null
      if (target.origin === 'desktop' && !isDemo()) {
        const link = desktopLink()
        if (!link) return 'Pair this device with EveryBox on your computer again to delete this workspace.'
        try {
          await companionWorkspaces(link.channel, { deleteId: id.slice(DESKTOP_PREFIX.length) })
        } catch (err) {
          return `EveryBox on your computer could not delete the workspace: ${errorText(err)}`
        }
      }
      set({
        workspaces: get().workspaces.filter((w) => w.id !== id),
        activeWorkspaceId: get().activeWorkspaceId === id ? null : get().activeWorkspaceId
      })
      persist()
      return null
    },

    setActiveWorkspace: (id) => {
      set({ activeWorkspaceId: id && get().workspaces.some((w) => w.id === id) ? id : null })
      persist()
      // A workspace is a set of accounts, so a single account left in focus would hide the rest of it
      useMobileStore.getState().setFocusAccount('all')
    }
  }
})

/** The workspace in use, or null when every account shows. */
export function useActiveWorkspace(): MobileWorkspace | null {
  const workspaces = useWorkflowStore((s) => s.workspaces)
  const activeId = useWorkflowStore((s) => s.activeWorkspaceId)
  return useMemo(() => workspaces.find((w) => w.id === activeId) ?? null, [workspaces, activeId])
}

/** The accounts whose mail shows because of the workspace in use; null means every account. */
export function useAccountScope(): string[] | null {
  const workspace = useActiveWorkspace()
  const accounts = useMobileStore((s) => s.accounts)
  return useMemo(
    () =>
      workspaceScope(
        workspace,
        accounts.filter((a) => a.isEnabled).map((a) => a.id)
      ),
    [workspace, accounts]
  )
}
