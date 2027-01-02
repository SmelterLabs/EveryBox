import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { realpath } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { ForwardedFiles } from '../src/main/mail/forwarded-files'
import { getImapServerEpoch, prepareImapServerChange } from '../src/main/mail/imap-sync'
import { SyncManager } from '../src/main/mail/sync-manager'
import { extractGoogleRefreshToken } from '../src/main/security/guards'
import { SecretStore } from '../src/main/security/secrets'
import { applyAppUpdate, checkForAppUpdates, type ExecCommandResult } from '../src/main/updater'
import type { Account, AppVersionInfo, Message } from '../src/shared/types'

const okExec = (stdout: string): ExecCommandResult => ({ ok: true, code: 0, stdout, stderr: '' })
const failExec = (stderr = 'err'): ExecCommandResult => ({ ok: false, code: 1, stdout: '', stderr })

describe('Desktop main-process, sync, and updater fixes', () => {
  let dir: string
  let db: GlassmailDB

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'everybox-step3-'))
    db = new GlassmailDB(dir)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('clears draft_authorized_attachments and removes orphaned forwarded-files copies on SyncManager.discardDraft', async () => {
    const account: Account = {
      id: 'acc-demo',
      provider: 'imap',
      name: 'Demo',
      email: 'demo@example.com',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      isDemo: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    // Seed original message with attachment + forwarded-files dir
    const forwardedDir = join(dir, 'forwarded-files')
    const orphanHashDir = join(forwardedDir, 'aaaa1111bbbb2222')
    const sharedHashDir = join(forwardedDir, 'cccc3333dddd4444')
    const userPickedFile = join(dir, 'user-doc.pdf')
    mkdirSync(orphanHashDir, { recursive: true })
    mkdirSync(sharedHashDir, { recursive: true })
    const orphanFile = join(orphanHashDir, 'orphan.pdf')
    const sharedFile = join(sharedHashDir, 'shared.pdf')
    writeFileSync(orphanFile, 'orphan-bytes')
    writeFileSync(sharedFile, 'shared-bytes')
    writeFileSync(userPickedFile, 'user-bytes')

    const realOrphan = await realpath(orphanFile)
    const realShared = await realpath(sharedFile)
    const realUser = await realpath(userPickedFile)

    const draftThreadId = `${account.id}|draft-thread-1`
    const draftMsg: Message = {
      id: `${account.id}|local-draft-1`,
      accountId: account.id,
      threadId: draftThreadId,
      remoteId: 'local-draft-1',
      from: { name: 'Demo', email: 'demo@example.com' },
      to: [{ name: 'Peer', email: 'peer@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Fwd: Files',
      snippet: 'Draft body',
      bodyText: 'Draft body',
      bodyHtml: '<p>Draft body</p>',
      date: Date.now(),
      isRead: true,
      isStarred: false,
      isDraft: true,
      isSent: false,
      folderRole: 'drafts',
      folderName: 'Drafts',
      labels: ['DRAFT'],
      category: 'people',
      hasAttachments: true,
      attachments: [],
      trackersBlocked: 0
    }
    db.upsertMessageAndThread(draftMsg, 'draft-thread-1')
    db.authorizeDraftAttachmentPaths(`draft:${draftThreadId}`, account.id, [realOrphan, realShared, realUser])
    // Another draft still holds sharedFile -> must NOT be deleted when draft-thread-1 is discarded
    db.authorizeDraftAttachmentPaths(`draft:${account.id}|other-draft`, account.id, [realShared])

    const forwardedFiles = new ForwardedFiles(db, forwardedDir, async () => ({ ok: false, error: 'unused' }))
    const secrets = new SecretStore(dir)
    const onSyncUpdate = vi.fn()
    const syncManager = new SyncManager(db, secrets, onSyncUpdate)
    syncManager.setOnDraftAttachmentPathsCleared((paths) => forwardedFiles.releaseOrphaned(paths))

    const res = await syncManager.discardDraft(account.id, 'local-draft-1')
    expect(res).toEqual({ ok: true })

    // Authorized attachment rows for discarded draft are cleared
    expect(db.listDraftAttachmentPaths(`draft:${draftThreadId}`, account.id)).toEqual([])
    expect(db.isDraftAttachmentPathAuthorized(realOrphan)).toBe(false)
    expect(db.isDraftAttachmentPathAuthorized(realShared)).toBe(true)

    // Orphaned forwarded-file folder is deleted immediately; shared forwarded file and user-picked file stay intact
    expect(existsSync(orphanHashDir)).toBe(false)
    expect(existsSync(sharedFile)).toBe(true)
    expect(existsSync(userPickedFile)).toBe(true)
  })

  it('delays forwarded-file removal across the Undo window and preserves files re-authorized on Undo', async () => {
    db.upsertAccount({
      id: 'acc-demo',
      provider: 'imap',
      name: 'Demo',
      email: 'demo@example.com',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      isDemo: true,
      syncStatus: 'idle'
    })
    const forwardedDir = join(dir, 'forwarded-files')
    const restoredDir = join(forwardedDir, 'eeee5555ffff6666')
    const abandonedDir = join(forwardedDir, '1111222233334444')
    mkdirSync(restoredDir, { recursive: true })
    mkdirSync(abandonedDir, { recursive: true })
    const restoredFile = join(restoredDir, 'restored.pdf')
    const abandonedFile = join(abandonedDir, 'abandoned.pdf')
    writeFileSync(restoredFile, 'restored-bytes')
    writeFileSync(abandonedFile, 'abandoned-bytes')
    const realRestored = await realpath(restoredFile)
    const realAbandoned = await realpath(abandonedFile)

    const forwardedFiles = new ForwardedFiles(db, forwardedDir, async () => ({ ok: false, error: 'unused' }))
    forwardedFiles.scheduleReleaseOrphaned([realRestored, realAbandoned], 40)

    // Still present immediately so clicking Undo can restore/send right away
    expect(existsSync(restoredFile)).toBe(true)
    expect(existsSync(abandonedFile)).toBe(true)

    // User clicks Undo and autosave re-authorizes restoredFile before the grace period ends
    db.authorizeDraftAttachmentPaths('autosave:restored', 'acc-demo', [realRestored])

    await new Promise((r) => setTimeout(r, 120))
    expect(existsSync(restoredFile)).toBe(true)
    expect(existsSync(abandonedDir)).toBe(false)
    forwardedFiles.cancelPendingReleases()

    // Main process keeps cleared draft attachment paths authorized in session memory and uses delayed release
    const indexSrc = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(indexSrc).toContain('authorizedLocalAttachmentPaths.add(resolved)')
    expect(indexSrc).toContain('forwardedFiles.scheduleReleaseOrphaned(paths)')
  })

  it('safely ignores corrupt Google token JSON so account deletion is never blocked', () => {
    expect(extractGoogleRefreshToken('{"refresh_token":"rt-valid-123"}')).toBe('rt-valid-123')
    expect(extractGoogleRefreshToken('{corrupt-json')).toBeUndefined()
    expect(extractGoogleRefreshToken('null')).toBeUndefined()
    expect(extractGoogleRefreshToken('{"refresh_token":42}')).toBeUndefined()
    expect(extractGoogleRefreshToken('')).toBeUndefined()
    expect(extractGoogleRefreshToken(null)).toBeUndefined()

    const indexSrc = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(indexSrc).toContain("extractGoogleRefreshToken(secrets.get(`google_tokens:${id}`))")
    expect(indexSrc).not.toContain("JSON.parse(secrets.get(`google_tokens:${id}`)")
  })

  it('blocks Main auto-apply when restartRequired is true on a dirty or non-main checkout', async () => {
    const RUNNING_SHA = 'c0326e71234567890abcdef1234567890abcdef1'
    const bootIdentity: AppVersionInfo = {
      appVersion: '0.8.0',
      baseTag: 'v0.8.0',
      commitsAhead: 1,
      shortSha: 'c0326e7',
      runningSha: RUNNING_SHA,
      gitBranch: 'main',
      isGitCheckout: true,
      isPackaged: false,
      runningVersionDisplay: 'EveryBox v0.8.0+1 · c0326e7',
      companionBridgeActive: false
    }

    const makeRestartRequiredGit = (opts: { statusOut: string; branchOut: string }) =>
      vi.fn(async (args: string[]) => {
        if (args[0] === 'fetch') return okExec('')
        if (args[0] === 'rev-list' && args[2] === 'HEAD..origin/main') return okExec('0\n')
        if (args[0] === 'rev-list' && args[2] === `${RUNNING_SHA}..HEAD`) return okExec('1\n')
        if (args[0] === 'rev-list' && args.includes(`^${RUNNING_SHA}`)) return okExec('1\n')
        if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('a8495e1\n')
        if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec(`${opts.branchOut}\n`)
        if (args[0] === 'status') return okExec(opts.statusOut)
        if (args[0] === 'log') return okExec('a8495e1\tLatest commit\n')
        return failExec('unexpected')
      })

    // 1. Dirty tracked working tree with restartRequired -> must NOT allow auto-apply
    const dirtyGit = makeRestartRequiredGit({ statusOut: ' M src/main/updater.ts\n', branchOut: 'main' })
    const dirtyStatus = await checkForAppUpdates(
      { appVersion: '0.8.0', channel: 'main', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit: dirtyGit }
    )
    expect(dirtyStatus.restartRequired).toBe(true)
    expect(dirtyStatus.canAutoApply).toBe(false)
    expect(dirtyStatus.applyBlockedReason).toContain('uncommitted changes')
    expect(dirtyStatus.applyBlockedReason).toContain('src/main/updater.ts')

    const runBuild = vi.fn(async () => okExec('ok'))
    const dirtyApply = await applyAppUpdate(
      { appVersion: '0.8.0', channel: 'main', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit: dirtyGit, runBuild }
    )
    expect(dirtyApply.ok).toBe(false)
    expect(runBuild).not.toHaveBeenCalled()

    // 2. Non-main branch with restartRequired -> must NOT allow auto-apply
    const branchGit = makeRestartRequiredGit({ statusOut: '', branchOut: 'feat/wip-branch' })
    const branchStatus = await checkForAppUpdates(
      { appVersion: '0.8.0', channel: 'main', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit: branchGit }
    )
    expect(branchStatus.restartRequired).toBe(true)
    expect(branchStatus.canAutoApply).toBe(false)
    expect(branchStatus.applyBlockedReason).toContain('feat/wip-branch')
  })

  it('removes imap_server_epoch kv_settings row when deleting an edited IMAP account', async () => {
    const account: Account = {
      id: 'acc-imap-edit',
      provider: 'imap',
      name: 'IMAP',
      email: 'imap@example.com',
      color: '#3b82f6',
      signatureHtml: '',
      isEnabled: true,
      syncStatus: 'idle'
    }
    db.upsertAccount(account)

    expect(prepareImapServerChange(db, account.id)).toBe(1)
    expect(getImapServerEpoch(db, account.id)).toBe(1)
    expect(db.getRawKv(`imap_server_epoch:${account.id}`)).toBe('1')

    await db.deleteAccountChunked(account.id)
    expect(db.getRawKv(`imap_server_epoch:${account.id}`)).toBeNull()
    expect(getImapServerEpoch(db, account.id)).toBe(0)
  })

  it('makes GlassmailDB.close idempotent and cleans up loggers, broadcaster, and db before relaunchAndExit', () => {
    // Idempotent close (safe when called in both relaunchAndExit and quit hooks)
    db.close()
    expect(() => db.close()).not.toThrow()

    const indexSrc = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    const relaunchStart = indexSrc.indexOf('relaunchAndExit: () => {')
    const quitStart = indexSrc.indexOf('quitApp: () => {', relaunchStart)
    expect(relaunchStart).toBeGreaterThan(-1)
    expect(quitStart).toBeGreaterThan(relaunchStart)

    const relaunchBlock = indexSrc.slice(relaunchStart, quitStart)
    expect(relaunchBlock).toContain('stallLogger?.stop()')
    expect(relaunchBlock).toContain('dataUpdateBroadcaster.stop()')
    expect(relaunchBlock).toContain('db?.close()')
    expect(relaunchBlock.indexOf('db?.close()')).toBeLessThan(relaunchBlock.indexOf('app.exit(0)'))
    expect(relaunchBlock.indexOf('stallLogger?.stop()')).toBeLessThan(relaunchBlock.indexOf('app.exit(0)'))
    expect(relaunchBlock.indexOf('dataUpdateBroadcaster.stop()')).toBeLessThan(relaunchBlock.indexOf('app.exit(0)'))
  })
})
