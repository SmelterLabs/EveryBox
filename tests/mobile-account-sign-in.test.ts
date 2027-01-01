import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'os'

// expo-sqlite's sync API over Node's built-in node:sqlite
let raw: DatabaseSync
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(0xab) }))
vi.mock('expo-sqlite', () => ({
  defaultDatabaseDirectory: tmpdir(),
  openDatabaseSync: () => {
    raw = new DatabaseSync(':memory:')
    const all = (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[]))
    return {
      execSync: (sql: string) => raw.exec(sql),
      runSync: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as never[])),
      getAllSync: all,
      getFirstSync: (sql: string, params?: unknown[]) => all(sql, params)[0] ?? null,
      withTransactionSync: (fn: () => void) => {
        raw.exec('BEGIN;')
        fn()
        raw.exec('COMMIT;')
      }
    }
  },
  deleteDatabaseSync: () => undefined
}))
vi.mock('react-native', () => ({ PermissionsAndroid: { PERMISSIONS: {}, request: async () => 'granted' } }))
vi.mock('../apps/mobile/src/data/attachmentFiles', () => ({ discardPickedFiles: vi.fn() }))
vi.mock('../apps/mobile/src/sync/companionClient', () => ({}))
vi.mock('../apps/mobile/src/sync/syncCoordinator', () => ({
  secretKeyForAccount: (id: string) => `pw:${id}`,
  syncSingleAccount: vi.fn(async () => 0)
}))
const calendar = vi.hoisted(() => ({ createRemoteOrLocalEvent: vi.fn(), syncAllCalendars: async () => ({ errors: [] }) }))
vi.mock('../apps/mobile/src/sync/calendarSync', () => calendar)

const secrets = vi.hoisted(() => new Map<string, string>())
const native = vi.hoisted(() => ({
  getSecret: async (key: string) => secrets.get(key) ?? 'ab'.repeat(32),
  setSecret: async (key: string, value: string) => void secrets.set(key, value),
  testImapConnection: vi.fn(async (_config: { password: string }) => ({ ok: true, specialFolders: { inbox: 'INBOX' } })),
  configureBackgroundSync: vi.fn(async () => true)
}))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => native)
const google = vi.hoisted(() => ({ email: 'pat@gmail.com', saved: [] as string[] }))
vi.mock('../apps/mobile/src/sync/oauthClients', () => ({
  DEFAULT_GOOGLE_ANDROID_CLIENT_ID: 'built-in',
  signInWithGooglePkce: async () => ({ email: google.email, displayName: 'Pat' }),
  saveOAuthTokens: async (id: string) => void google.saved.push(id)
}))

const db = await import('../apps/mobile/src/db/mobileDatabase')
const { useMobileStore } = await import('../apps/mobile/src/store/useMobileStore')
const store = () => useMobileStore.getState()

const servers = { imapHost: 'imap.example.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.example.com', smtpPort: 465, smtpSecure: true }
const connect = (email = 'pat@example.com') =>
  store().connectImapAccount({ ...servers, name: 'Home', email, password: 'first', color: '#000000', icon: 'home' })

beforeEach(async () => {
  await db.openMobileDb()
  raw.exec('DELETE FROM accounts;')
  secrets.clear()
  google.email = 'pat@gmail.com'
  google.saved.length = 0
  vi.clearAllMocks()
})

describe('the sign-in of a connected account', () => {
  it('is replaced in place, and an empty password keeps the saved one', async () => {
    await connect()
    const [{ id }] = db.listAccounts()
    await store().updateImapAccount(id, { ...servers, smtpHost: 'mail.example.com', password: '' })
    expect(native.testImapConnection.mock.lastCall![0].password).toBe('first')
    await store().updateImapAccount(id, { ...servers, password: 'second' })
    expect(secrets.get(`pw:${id}`)).toBe('second')
    expect(db.listAccounts()).toMatchObject([{ id, name: 'Home', smtpHost: 'smtp.example.com' }])
  })

  it('stays as it was when the new one does not work, and the reason names the server', async () => {
    await connect()
    const [{ id }] = db.listAccounts()
    native.testImapConnection.mockRejectedValueOnce(
      new Error("Couldn't connect to host, port: smtp.exmaple.com, 465; timeout 25000; nested exception is: java.net.UnknownHostException: smtp.exmaple.com")
    )
    await expect(store().updateImapAccount(id, { ...servers, smtpHost: 'smtp.exmaple.com', password: 'bad' })).rejects.toThrow(
      'The server smtp.exmaple.com could not be found.'
    )
    expect(secrets.get(`pw:${id}`)).toBe('first')
    expect(db.listAccounts()[0].smtpHost).toBe('smtp.example.com')
  })

  it('is not added a second time', async () => {
    await connect()
    await expect(connect('PAT@example.com')).rejects.toThrow('already connected, as "Home"')
    expect(db.listAccounts()).toHaveLength(1)
  })
})

describe('signing in to Google again', () => {
  const signIn = () => store().connectOAuthAccount({ provider: 'gmail', clientId: 'built-in', color: '#000000', icon: 'home' })

  it('reconnects the account instead of adding a copy', async () => {
    await signIn()
    await signIn()
    const [{ id }] = db.listAccounts()
    await store().reconnectOAuthAccount(id)
    expect(db.listAccounts()).toHaveLength(1)
    expect(google.saved).toEqual([id, id, id])
  })

  it('refuses the sign-in of somebody else', async () => {
    await signIn()
    google.email = 'other@gmail.com'
    await expect(store().reconnectOAuthAccount(db.listAccounts()[0].id)).rejects.toThrow('Sign in as pat@gmail.com')
    expect(google.saved).toHaveLength(1)
  })
})

it('says so when an event was not saved', async () => {
  await connect()
  calendar.createRemoteOrLocalEvent.mockRejectedValueOnce(new Error('Google did not save the event (error 403).'))
  expect(await store().createCalendarEvent({ title: 'Lunch', startAt: 1, endAt: 2, allDay: false })).toBe(false)
  expect(store().toast?.message).toBe('The event was not saved. Google did not save the event (error 403).')
})
