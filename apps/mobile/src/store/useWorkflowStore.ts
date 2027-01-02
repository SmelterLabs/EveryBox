// Snoozed conversations, follow-up reminders and saved workspaces. All three are kept on this
// device; for accounts synced through EveryBox Desktop they are also kept there, so the phone
// and the computer agree.
import { useMemo } from 'react'
import { create } from 'zustand'
import {
  buildConfirmedHoldTitle,
  getLocalTimeZone,
  isHoldTitle,
  isValidTimeZone,
  MAX_SCHEDULING_HOLD_SLOTS,
  parseSchedulingHoldBatches,
  type ConfirmSchedulingHoldPayload,
  type ConfirmSchedulingHoldResult,
  type CreateSchedulingHoldBatchPayload,
  type CreateSchedulingHoldsResult,
  type FinalizeSchedulingHoldsOnSendPayload,
  type ReleaseSchedulingHoldsResult,
  type Reminder,
  type SchedulingHoldBatch,
  type SchedulingHoldSlot,
  type Workspace
} from '@everybox/shared'
import { getKvSetting, listAccounts, setKvSetting, type StoredAccount } from '../db/mobileDatabase'
import {
  changeCompanionReminder,
  companionDesktopAccountId,
  companionWorkflowState,
  companionWorkspaces,
  confirmCompanionSchedulingHold,
  createCompanionReminder,
  createCompanionSchedulingHolds,
  releaseCompanionSchedulingHolds,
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
const SCHEDULING_HOLDS_KV = 'schedulingHolds'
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

function companionPhoneEventId(phoneAccountId: string, desktopEventId: string): string {
  return `comp|${phoneAccountId}|${desktopEventId}`
}

function desktopEventIdFromPhone(phoneAccountId: string, phoneEventId: string): string {
  const prefix = `comp|${phoneAccountId}|`
  return phoneEventId.startsWith(prefix) ? phoneEventId.slice(prefix.length) : phoneEventId
}

function holdBatchFromDesktop(
  b: SchedulingHoldBatch,
  phoneIdByDesktopId: Map<string, string>
): SchedulingHoldBatch | null {
  const phoneAccountId = phoneIdByDesktopId.get(b.accountId)
  if (!phoneAccountId) return null
  return {
    ...b,
    id: `${DESKTOP_PREFIX}${b.id}`,
    accountId: phoneAccountId,
    threadId: b.threadId ? phoneThreadId(phoneAccountId, b.threadId) : null,
    confirmedEventId: b.confirmedEventId ? companionPhoneEventId(phoneAccountId, b.confirmedEventId) : null,
    slots: b.slots.map((s) => ({
      ...s,
      eventId: companionPhoneEventId(phoneAccountId, s.eventId)
    })),
    origin: 'desktop'
  }
}

function mergeDesktopSchedulingHolds(
  existing: SchedulingHoldBatch[],
  desktopBatches: SchedulingHoldBatch[] | undefined,
  phoneIdByDesktopId: Map<string, string>,
  extraDesktopBatch?: SchedulingHoldBatch | null,
  removedDesktopBatchId?: string
): SchedulingHoldBatch[] {
  const mappedFromDesktop = (Array.isArray(desktopBatches) ? desktopBatches : [])
    .map((b) => holdBatchFromDesktop(b, phoneIdByDesktopId))
    .filter((b): b is SchedulingHoldBatch => b !== null)
  const byId = new Map<string, SchedulingHoldBatch>()
  for (const b of existing) {
    if (b.origin !== 'desktop') {
      byId.set(b.id, b)
    } else if (b.draftKey && !b.sentAt && b.status === 'active' && b.id !== removedDesktopBatchId) {
      // Keep active unsent draft holds created via companion until sent or released
      byId.set(b.id, b)
    }
  }
  for (const b of mappedFromDesktop) {
    byId.set(b.id, b)
  }
  if (extraDesktopBatch) {
    byId.set(extraDesktopBatch.id, extraDesktopBatch)
  }
  if (removedDesktopBatchId) {
    byId.delete(removedDesktopBatchId)
  }
  return Array.from(byId.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 60)
}

export type WorkflowPanel = 'workspaces' | 'new-workspace' | 'snoozed'

interface WorkflowState {
  loadedFor: 'demo' | 'real' | null
  snoozed: SnoozeMap
  reminders: MobileReminder[]
  workspaces: MobileWorkspace[]
  schedulingHolds: SchedulingHoldBatch[]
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
  createSchedulingHolds: (payload: CreateSchedulingHoldBatchPayload) => Promise<CreateSchedulingHoldsResult>
  confirmSchedulingHold: (payload: ConfirmSchedulingHoldPayload) => Promise<ConfirmSchedulingHoldResult>
  releaseSchedulingHolds: (batchId: string) => Promise<ReleaseSchedulingHoldsResult>
  listDraftSchedulingHolds: (draftKey: string, accountId?: string) => SchedulingHoldBatch[]
  rebindDraftSchedulingHolds: (
    batchIds: string[],
    accountId: string,
    nextDraftKey: string,
    subject?: string,
    recipients?: string[]
  ) => number
  finalizeSchedulingHoldsOnSend: (payload: FinalizeSchedulingHoldsOnSendPayload) => number
  dropPendingDesktopSchedulingHolds: (batchIds: string[]) => void
  removeAccountData: (accountId: string) => void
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
      setKvSetting(SCHEDULING_HOLDS_KV, JSON.stringify(s.schedulingHolds))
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
    schedulingHolds: [],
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
          schedulingHolds: [],
          activeWorkspaceId: null,
          sharedWithDesktop: false
        })
        return
      }
      try {
        const workspaces = parseWorkspaces(readJson(WORKSPACES_KV, []))
        const schedulingHolds = parseSchedulingHoldBatches(readJson(SCHEDULING_HOLDS_KV, []))
        const active = getKvSetting(ACTIVE_WORKSPACE_KV) || null
        set({
          loadedFor: mode,
          snoozed: parseSnoozeMap(readJson(SNOOZE_KV, {}), now),
          reminders: parseReminders(readJson(REMINDERS_KV, [])),
          workspaces,
          schedulingHolds,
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
        const schedulingHolds = mergeDesktopSchedulingHolds(
          get().schedulingHolds,
          state.schedulingHolds,
          link.phoneIdByDesktopId
        )
        const active = get().activeWorkspaceId
        set({
          snoozed,
          reminders,
          workspaces,
          schedulingHolds,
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
    },

    createSchedulingHolds: async (payload) => {
      get().ensureLoaded()
      const validSlots = payload.slots
        .filter((s) => Number.isFinite(s.startAt) && Number.isFinite(s.endAt) && s.endAt > s.startAt)
        .slice(0, MAX_SCHEDULING_HOLD_SLOTS)
      if (validSlots.length === 0) {
        return { ok: false, created: 0, failed: 0, error: 'No valid time slots provided.' }
      }
      const title = (payload.title || '').trim() || '[Hold] Proposed meeting'
      const timeZone = isValidTimeZone(payload.timeZone) ? payload.timeZone!.trim() : getLocalTimeZone()
      const secondaryTimeZone =
        isValidTimeZone(payload.secondaryTimeZone || undefined) && payload.secondaryTimeZone!.trim() !== timeZone
          ? payload.secondaryTimeZone!.trim()
          : null
      const recipients = Array.from(
        new Set((payload.recipients || []).map((r) => r.trim().toLowerCase()).filter(Boolean))
      )
      const draftKey = typeof payload.draftKey === 'string' && payload.draftKey.trim() ? payload.draftKey.trim() : null
      const sentAt =
        typeof payload.sentAt === 'number' && Number.isFinite(payload.sentAt)
          ? payload.sentAt
          : draftKey
            ? null
            : Date.now()

      // Companion accounts delegate hold creation to EveryBox Desktop so both devices share the batch
      if (!isDemo()) {
        const link = desktopLink()
        const companionAccount = link?.accounts.find((a) => a.id === payload.accountId)
        if (link && companionAccount) {
          try {
            const remote = await createCompanionSchedulingHolds(companionAccount, {
              ...payload,
              draftKey,
              sentAt,
              recipients,
              title,
              timeZone,
              secondaryTimeZone,
              slots: validSlots
            })
            const mappedBatch = remote.batch ? holdBatchFromDesktop(remote.batch, link.phoneIdByDesktopId) : undefined
            if (remote.schedulingHolds || mappedBatch) {
              const nextHolds = mergeDesktopSchedulingHolds(
                get().schedulingHolds,
                remote.schedulingHolds || [],
                link.phoneIdByDesktopId,
                mappedBatch ?? null
              )
              set({ schedulingHolds: nextHolds })
              persist()
            }
            if (remote.created > 0) {
              void useMobileStore.getState().triggerCalendarSync()
            }
            return {
              ok: remote.ok,
              batch: mappedBatch ?? undefined,
              created: remote.created,
              failed: remote.failed,
              error: remote.error
            }
          } catch (err) {
            return {
              ok: false,
              created: 0,
              failed: validSlots.length,
              error: `EveryBox on your computer could not create calendar holds: ${errorText(err)}`
            }
          }
        }
      }

      const res = await useMobileStore.getState().createCalendarEventBatch(
        validSlots.map((s) => ({
          accountId: payload.accountId,
          title,
          description: 'Tentative hold created while sharing availability in EveryBox.',
          startAt: s.startAt,
          endAt: s.endAt,
          allDay: false,
          showAs: 'tentative' as const
        }))
      )
      if (res.created.length === 0) {
        return { ok: false, created: 0, failed: res.failed, error: 'Calendar holds could not be created.' }
      }
      const now = Date.now()
      const batch: SchedulingHoldBatch = {
        id: newId('hold'),
        accountId: payload.accountId,
        threadId: payload.threadId || null,
        draftKey,
        sentAt,
        subject: (payload.subject || '').trim(),
        recipients,
        title,
        timeZone,
        secondaryTimeZone,
        status: 'active',
        confirmedEventId: null,
        slots: res.created.map((c) => ({
          eventId: c.eventId,
          startAt: c.startAt,
          endAt: c.endAt,
          status: 'held' as const
        })),
        createdAt: now,
        updatedAt: now,
        origin: 'device'
      }
      set((state) => ({ schedulingHolds: [batch, ...state.schedulingHolds].slice(0, 60) }))
      persist()
      return { ok: true, batch, created: res.created.length, failed: res.failed }
    },

    confirmSchedulingHold: async (payload) => {
      get().ensureLoaded()
      const batch = get().schedulingHolds.find((b) => b.id === payload.batchId)
      if (!batch || batch.status !== 'active') {
        return { ok: false, error: 'These calendar holds are no longer active.' }
      }
      if (batch.confirmedEventId || batch.slots.some((s) => s.status === 'confirmed')) {
        return {
          ok: false,
          error: 'A meeting from these holds is already booked. Release the remaining unused holds.'
        }
      }
      const chosen = batch.slots.find((s) => s.eventId === payload.eventId && s.status === 'held')
      if (!chosen) {
        return { ok: false, error: 'That held slot is no longer active.' }
      }
      const confirmedTitle = (payload.title || '').trim() || buildConfirmedHoldTitle(batch, batch.subject)
      let attendees: string[]
      if (Array.isArray(payload.attendees)) {
        if (payload.attendees.length > 50) {
          return { ok: false, error: 'Too many attendees (maximum 50).' }
        }
        const seen = new Set<string>()
        attendees = []
        for (const raw of payload.attendees) {
          if (typeof raw !== 'string') continue
          const trimmed = raw.trim().slice(0, 320)
          if (!trimmed) continue
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
            return { ok: false, error: `Invalid attendee email: ${trimmed}` }
          }
          const key = trimmed.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          attendees.push(trimmed)
        }
      } else {
        const seen = new Set<string>()
        attendees = []
        for (const raw of batch.recipients) {
          const trimmed = raw.trim().slice(0, 320)
          if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) continue
          const key = trimmed.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          attendees.push(trimmed)
          if (attendees.length >= 50) break
        }
      }
      const description =
        payload.description !== undefined
          ? payload.description
          : batch.subject
            ? `Confirmed from email thread: ${batch.subject}`
            : 'Confirmed in EveryBox.'

      if (batch.origin === 'desktop' || batch.id.startsWith(DESKTOP_PREFIX)) {
        const link = desktopLink()
        const channel = link?.accounts.find((a) => a.id === batch.accountId) ?? link?.channel
        if (!link || !channel) {
          return { ok: false, error: 'EveryBox on your computer is not connected.' }
        }
        try {
          const desktopBatchId = batch.id.startsWith(DESKTOP_PREFIX)
            ? batch.id.slice(DESKTOP_PREFIX.length)
            : batch.id
          const desktopEventId = desktopEventIdFromPhone(batch.accountId, chosen.eventId)
          const remote = await confirmCompanionSchedulingHold(channel, {
            batchId: desktopBatchId,
            eventId: desktopEventId,
            title: confirmedTitle,
            attendees,
            description,
            sendUpdates: payload.sendUpdates ?? 'all'
          })
          const mappedBatch = remote.batch ? holdBatchFromDesktop(remote.batch, link.phoneIdByDesktopId) : undefined
          const stillActiveOnDesktop =
            remote.batch?.status === 'active' || (remote.failedReleaseCount ?? 0) > 0
          if (remote.schedulingHolds) {
            set({
              schedulingHolds: mergeDesktopSchedulingHolds(
                get().schedulingHolds,
                remote.schedulingHolds,
                link.phoneIdByDesktopId,
                stillActiveOnDesktop ? mappedBatch : null,
                remote.ok && !stillActiveOnDesktop ? batch.id : undefined
              )
            })
            persist()
          }
          if (remote.ok) {
            void useMobileStore.getState().triggerCalendarSync()
          }
          return {
            ok: remote.ok,
            confirmedEventId: remote.confirmedEventId
              ? companionPhoneEventId(batch.accountId, remote.confirmedEventId)
              : undefined,
            releasedCount: remote.releasedCount,
            failedReleaseCount: remote.failedReleaseCount,
            batch: mappedBatch ?? undefined,
            error: remote.error
          }
        } catch (err) {
          return {
            ok: false,
            error: `EveryBox on your computer could not confirm the hold: ${errorText(err)}`
          }
        }
      }

      const mobile = useMobileStore.getState()
      const existingEvent = mobile.calendarEvents.find((e) => e.id === chosen.eventId)
      if (!existingEvent) {
        return { ok: false, error: 'That calendar hold was already removed from your calendar.' }
      }

      const updated = await mobile.updateCalendarEventSilent(existingEvent.id, {
        title: confirmedTitle,
        startAt: existingEvent.startAt,
        endAt: existingEvent.endAt,
        allDay: false,
        location: existingEvent.location || '',
        description,
        attendees,
        sendUpdates: payload.sendUpdates ?? 'all',
        showAs: 'busy'
      })
      if (!updated.ok) {
        return { ok: false, error: updated.error || 'Could not confirm the selected hold.' }
      }

      let releasedCount = 0
      let failedReleaseCount = 0
      const nextSlots: SchedulingHoldSlot[] = []
      for (const slot of batch.slots) {
        if (slot.eventId === chosen.eventId) {
          nextSlots.push({ ...slot, status: 'confirmed' })
          continue
        }
        if (slot.status !== 'held') {
          nextSlots.push(slot)
          continue
        }
        const otherEv = useMobileStore.getState().calendarEvents.find((e) => e.id === slot.eventId)
        if (!otherEv) {
          // Already absent from calendar — mark released without inflating releasedCount
          nextSlots.push({ ...slot, status: 'released' })
          continue
        }
        if (otherEv.title !== batch.title && !isHoldTitle(otherEv.title)) {
          nextSlots.push({ ...slot, status: 'confirmed' })
          continue
        }
        const ok = await useMobileStore.getState().deleteCalendarEventSilent(slot.eventId)
        if (ok) {
          releasedCount += 1
          nextSlots.push({ ...slot, status: 'released' })
        } else {
          failedReleaseCount += 1
          nextSlots.push(slot)
        }
      }
      // Keep batch active if any unused sibling hold failed to delete so the user can retry release
      const nextBatch: SchedulingHoldBatch = {
        ...batch,
        status: failedReleaseCount === 0 ? 'confirmed' : 'active',
        confirmedEventId: chosen.eventId,
        slots: nextSlots,
        updatedAt: Date.now()
      }
      set((state) => ({
        schedulingHolds: state.schedulingHolds.map((b) => (b.id === batch.id ? nextBatch : b))
      }))
      persist()
      return {
        ok: true,
        confirmedEventId: chosen.eventId,
        releasedCount,
        failedReleaseCount,
        batch: nextBatch
      }
    },

    releaseSchedulingHolds: async (batchId) => {
      get().ensureLoaded()
      const batch = get().schedulingHolds.find((b) => b.id === batchId)
      if (!batch) {
        return { ok: false, releasedCount: 0, failedCount: 0, error: 'Hold batch not found.' }
      }
      if (batch.origin === 'desktop' || batch.id.startsWith(DESKTOP_PREFIX)) {
        const link = desktopLink()
        const channel = link?.accounts.find((a) => a.id === batch.accountId) ?? link?.channel
        if (!link || !channel) {
          return { ok: false, releasedCount: 0, failedCount: 0, error: 'EveryBox on your computer is not connected.' }
        }
        try {
          const desktopBatchId = batch.id.startsWith(DESKTOP_PREFIX)
            ? batch.id.slice(DESKTOP_PREFIX.length)
            : batch.id
          const remote = await releaseCompanionSchedulingHolds(channel, desktopBatchId)
          if (remote.schedulingHolds) {
            set({
              schedulingHolds: mergeDesktopSchedulingHolds(
                get().schedulingHolds,
                remote.schedulingHolds,
                link.phoneIdByDesktopId,
                null,
                remote.ok ? batch.id : undefined
              )
            })
            persist()
          }
          if (remote.releasedCount > 0 || remote.ok) {
            void useMobileStore.getState().triggerCalendarSync()
          }
          return {
            ok: remote.ok,
            releasedCount: remote.releasedCount,
            failedCount: remote.failedCount,
            error: remote.error
          }
        } catch (err) {
          return {
            ok: false,
            releasedCount: 0,
            failedCount: batch.slots.filter((s) => s.status === 'held').length,
            error: `EveryBox on your computer could not release the holds: ${errorText(err)}`
          }
        }
      }
      let releasedCount = 0
      let failedCount = 0
      const nextSlots: SchedulingHoldSlot[] = []
      for (const slot of batch.slots) {
        if (slot.status !== 'held') {
          nextSlots.push(slot)
          continue
        }
        const otherEv = useMobileStore.getState().calendarEvents.find((e) => e.id === slot.eventId)
        if (!otherEv) {
          // Already absent from calendar — mark released without inflating releasedCount
          nextSlots.push({ ...slot, status: 'released' })
          continue
        }
        if (otherEv.title !== batch.title && !isHoldTitle(otherEv.title)) {
          nextSlots.push({ ...slot, status: 'confirmed' })
          continue
        }
        const ok = await useMobileStore.getState().deleteCalendarEventSilent(slot.eventId)
        if (ok) {
          releasedCount += 1
          nextSlots.push({ ...slot, status: 'released' })
        } else {
          failedCount += 1
          nextSlots.push(slot)
        }
      }
      const nextBatch: SchedulingHoldBatch = {
        ...batch,
        status: failedCount > 0 ? 'active' : batch.confirmedEventId ? 'confirmed' : 'released',
        slots: nextSlots,
        updatedAt: Date.now()
      }
      set((state) => ({
        schedulingHolds: state.schedulingHolds.map((b) => (b.id === batch.id ? nextBatch : b))
      }))
      persist()
      return {
        ok: failedCount === 0,
        releasedCount,
        failedCount,
        ...(failedCount > 0 ? { error: `Could not release ${failedCount} calendar hold(s).` } : {})
      }
    },

    listDraftSchedulingHolds: (draftKey, accountId) => {
      get().ensureLoaded()
      const cleanKey = draftKey.trim()
      if (!cleanKey) return []
      return get().schedulingHolds.filter(
        (b) =>
          b.status === 'active' &&
          b.draftKey === cleanKey &&
          !b.sentAt &&
          (!accountId || b.accountId === accountId)
      )
    },

    rebindDraftSchedulingHolds: (batchIds, accountId, nextDraftKey, subject, recipients) => {
      get().ensureLoaded()
      const cleanKey = nextDraftKey.trim()
      if (!cleanKey || !Array.isArray(batchIds) || batchIds.length === 0) return 0
      const idSet = new Set(batchIds.map((id) => id.trim()).filter(Boolean))
      if (idSet.size === 0) return 0
      const nextSubject = typeof subject === 'string' && subject.trim() ? subject.trim() : undefined
      const nextRecipients = Array.isArray(recipients)
        ? Array.from(new Set(recipients.map((r) => r.trim().toLowerCase()).filter(Boolean)))
        : undefined
      const now = Date.now()
      let updated = 0
      set((state) => ({
        schedulingHolds: state.schedulingHolds.map((batch) => {
          if (!idSet.has(batch.id) || batch.status !== 'active' || batch.sentAt) return batch
          if (accountId && batch.accountId !== accountId) return batch
          updated += 1
          return {
            ...batch,
            draftKey: cleanKey,
            subject: nextSubject ?? batch.subject,
            recipients: nextRecipients && nextRecipients.length > 0 ? nextRecipients : batch.recipients,
            updatedAt: now
          }
        })
      }))
      if (updated > 0) persist()
      return updated
    },

    finalizeSchedulingHoldsOnSend: (payload) => {
      get().ensureLoaded()
      if (!Array.isArray(payload.batchIds) || payload.batchIds.length === 0) return 0
      const idSet = new Set(payload.batchIds.map((id) => id.trim()).filter(Boolean))
      if (idSet.size === 0) return 0
      const sentAt = typeof payload.sentAt === 'number' && Number.isFinite(payload.sentAt) ? payload.sentAt : Date.now()
      const nextSubject = typeof payload.subject === 'string' && payload.subject.trim() ? payload.subject.trim() : undefined
      const nextRecipients = Array.isArray(payload.recipients)
        ? Array.from(new Set(payload.recipients.map((r) => r.trim().toLowerCase()).filter(Boolean)))
        : undefined
      let updated = 0
      set((state) => ({
        schedulingHolds: state.schedulingHolds.map((batch) => {
          if (!idSet.has(batch.id) || batch.status !== 'active' || batch.sentAt) return batch
          if (payload.accountId && batch.accountId !== payload.accountId) return batch
          updated += 1
          return {
            ...batch,
            draftKey: null,
            sentAt,
            threadId: batch.threadId || payload.threadId || null,
            subject: nextSubject ?? batch.subject,
            recipients: nextRecipients && nextRecipients.length > 0 ? nextRecipients : batch.recipients,
            updatedAt: sentAt
          }
        })
      }))
      if (updated > 0) persist()
      return updated
    },

    dropPendingDesktopSchedulingHolds: (batchIds) => {
      get().ensureLoaded()
      if (!Array.isArray(batchIds) || batchIds.length === 0) return
      const idSet = new Set(batchIds.map((id) => id.trim()).filter(Boolean))
      if (idSet.size === 0) return
      const before = get().schedulingHolds
      const next = before.filter((b) => !(idSet.has(b.id) && b.origin === 'desktop' && !b.sentAt))
      if (next.length !== before.length) {
        set({ schedulingHolds: next })
        persist()
      }
    },

    removeAccountData: (accountId) => {
      const trimmed = accountId.trim()
      if (!trimmed) return
      get().ensureLoaded()
      // If real storage could not be hydrated yet, do not overwrite persisted KV rows with empty defaults
      // (deleteAccountById has already pruned the SQLite kv_settings rows directly).
      if (!isDemo() && get().loadedFor !== 'real') return
      const prefix = `${trimmed}::`
      const nextSnoozed: SnoozeMap = {}
      for (const [key, until] of Object.entries(get().snoozed)) {
        if (!key.startsWith(prefix)) nextSnoozed[key] = until
      }
      const nextReminders = get().reminders.filter((r) => r.accountId !== trimmed)
      const nextHolds = get().schedulingHolds.filter((b) => b.accountId !== trimmed)
      const nextWorkspaces: MobileWorkspace[] = []
      for (const w of get().workspaces) {
        if (!w.accountIds.includes(trimmed)) {
          nextWorkspaces.push(w)
          continue
        }
        const kept = w.accountIds.filter((id) => id !== trimmed)
        if (kept.length > 0) {
          nextWorkspaces.push({ ...w, accountIds: kept })
        }
      }
      const active = get().activeWorkspaceId
      set({
        snoozed: nextSnoozed,
        reminders: nextReminders,
        schedulingHolds: nextHolds,
        workspaces: nextWorkspaces,
        activeWorkspaceId: active && nextWorkspaces.some((w) => w.id === active) ? active : null
      })
      persist()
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
