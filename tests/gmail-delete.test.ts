// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { planPermanentDelete } from '../src/main/mail/threading'
import { useAppStore } from '../src/renderer/src/store/useAppStore'
import { canEmptyFolder, deleteActionFor, GMAIL_TRASH_NOTE } from '../src/renderer/src/utils/gmailDelete'

const accounts = [
  { id: 'g', provider: 'gmail' },
  { id: 'i', provider: 'imap' },
  { id: 'm', provider: 'microsoft' },
  { id: 'o', provider: 'outlook-local' }
] as never[]
const thread = (id: string, folderRole = 'inbox', isDraft = false) => ({
  id,
  accountId: id.split('|')[0],
  folderRole,
  subject: id,
  isRead: true,
  messages: [{ isDraft }]
})
const ALL = [thread('g|in'), thread('g|bin', 'trash'), thread('g|draft', 'drafts', true), thread('i|in'), thread('i|bin', 'trash')]

describe('what "delete permanently" may do', () => {
  const plan = (threads: ReturnType<typeof thread>[]) =>
    Object.fromEntries(
      Object.entries(planPermanentDelete(threads, (id) => id === 'g')).map(([k, v]) => [k, v.map((t) => t.id)])
    )

  it('never deletes Gmail mail for good, still discards a Gmail draft, and leaves other accounts as they were', () => {
    expect(plan(ALL)).toEqual({ forGood: ['i|in', 'i|bin'], gmailDrafts: ['g|draft'], gmailToTrash: ['g|in'], gmailInTrash: ['g|bin'] })
    expect(plan([thread('g|binned', 'trash', true)]).gmailInTrash).toEqual(['g|binned'])
    expect(plan([thread('m|a'), thread('o|a', 'trash')]).forGood).toEqual(['m|a', 'o|a'])
  })
})

describe('the delete button', () => {
  it('says what it does for Gmail, and is not there for Gmail mail in Trash', () => {
    const [gmail, binned, , imap, imapBinned] = ALL as never[]
    expect(deleteActionFor([gmail], accounts)).toBe('trash')
    expect(deleteActionFor([binned], accounts)).toBe('none')
    expect(deleteActionFor([gmail], accounts, 'trash')).toBe('none')
    expect(deleteActionFor([gmail, binned], accounts)).toBe('trash')
    for (const other of [[imap], [imapBinned], [binned, imapBinned], []]) expect(deleteActionFor(other, accounts)).toBe('delete')
  })

  it('offers to empty Trash only where something may be deleted', () => {
    expect(canEmptyFolder('trash', ['g'], accounts)).toBe(false)
    expect(canEmptyFolder('trash', undefined, accounts)).toBe(true)
    expect(canEmptyFolder('trash', ['i'], accounts)).toBe(true)
    expect(canEmptyFolder('junk', ['g'], accounts)).toBe(true)
  })
})

describe('deleting on the computer', () => {
  const initial = useAppStore.getState()
  let api: Record<string, ReturnType<typeof vi.fn>>
  const answer = (threadIds: string[]) => {
    const plan = planPermanentDelete(ALL.filter((t) => threadIds.includes(t.id)), (id) => id === 'g')
    return { ok: true, gmailToTrash: plan.gmailToTrash.map((t) => t.id), gmailInTrash: plan.gmailInTrash.map((t) => t.id), gmailDrafts: plan.gmailDrafts.map((t) => t.id) }
  }
  const store = () => useAppStore.getState()
  const listed = () => store().threads.map((t) => t.id)

  beforeEach(() => {
    api = {
      deleteThreadsPermanently: vi.fn(async (ids: string[]) => answer(ids)),
      moveThreads: vi.fn(async () => ({ ok: true })),
      closeThreadWindowAfterDelete: vi.fn(async () => ({ ok: true }))
    }
    ;(window as unknown as { glassmail: unknown }).glassmail = api
    useAppStore.setState({
      accounts,
      threads: ALL as never,
      visibleThreadIds: ALL.map((t) => t.id),
      activeMailbox: 'inbox',
      selectThread: vi.fn(async () => undefined)
    })
  })
  afterEach(() => {
    store().clearToast()
    useAppStore.setState(initial, true)
  })

  it('gives each email of a mixed selection what its account allows, and says so', async () => {
    await store().deleteThreadsPermanently(['g|in', 'g|bin', 'i|in', 'i|bin'])
    expect(api.moveThreads).toHaveBeenCalledExactlyOnceWith(['g|in'], 'trash', 'Trash')
    expect(listed()).toEqual(['g|bin', 'g|draft'])
    expect(store().toast?.message).toBe(`Permanently deleted 2 emails. Moved Gmail email to Trash. ${GMAIL_TRASH_NOTE}`)
    expect(store().toast?.undo).toBeDefined()
  })

  it('moves Gmail mail to Trash for the permanent delete shortcut, with Undo', async () => {
    await store().deleteThreadsPermanently(['g|in'])
    expect(api.moveThreads).toHaveBeenCalledExactlyOnceWith(['g|in'], 'trash', 'Trash')
    expect(store().toast?.message).toBe('Moved Gmail email to Trash')
    expect(store().toast?.undo).toBeDefined()
  })

  it('leaves Gmail mail in Trash where it is, also for the ordinary delete key there', async () => {
    useAppStore.setState({ activeMailbox: 'trash' })
    // The second is a conversation of which only some mail is in Trash
    await store().trashThreads(['g|bin', 'g|in'])
    expect(api.moveThreads).not.toHaveBeenCalled()
    expect(listed()).toEqual(ALL.map((t) => t.id))
    expect(store().toast?.message).toBe(GMAIL_TRASH_NOTE)
  })

  it('calls a Gmail draft discarded, and changes nothing for other accounts or when declined', async () => {
    await store().deleteThreadsPermanently(['g|draft'])
    expect(store().toast?.message).toBe('Discarded draft')
    expect(listed()).not.toContain('g|draft')
    await store().deleteThreadsPermanently(['i|bin'])
    expect(store().toast?.message).toBe('Permanently deleted email')
    api.deleteThreadsPermanently.mockResolvedValue({ ok: false })
    await store().deleteThreadsPermanently(['g|in', 'i|in'])
    expect(listed()).toEqual(['g|in', 'g|bin', 'i|in'])
    expect(api.moveThreads).not.toHaveBeenCalled()
  })

  it('does the same in an email\'s own window', async () => {
    useAppStore.setState({ selectedThread: thread('g|in') as never })
    await store().deletePopoutThread({ permanent: true })
    expect(api.deleteThreadsPermanently).not.toHaveBeenCalled()
    expect(api.moveThreads).toHaveBeenCalledExactlyOnceWith(['g|in'], 'trash', 'Trash')
    useAppStore.setState({ selectedThread: thread('g|bin', 'trash') as never })
    await store().deletePopoutThread()
    expect(api.moveThreads).toHaveBeenCalledTimes(1)
    expect(api.deleteThreadsPermanently).not.toHaveBeenCalled()
    expect(store().toast?.message).toBe(GMAIL_TRASH_NOTE)
  })
})
