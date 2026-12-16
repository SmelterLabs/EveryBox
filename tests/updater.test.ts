import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import {
  applyAppUpdate,
  checkForAppUpdates,
  compareSemver,
  formatRunningVersionDisplay,
  isAllowedAssetDownloadUrl,
  isAllowedReleaseUrl,
  isNewerVersion,
  normalizeVersion,
  parseGitDescribe,
  resolveRunningBuildIdentity,
  selectWindowsInstallerAsset,
  type ExecCommandResult,
  type UpdaterDeps
} from '../src/main/updater'
import type { UpdateProgressEvent } from '../src/shared/types'

function mockResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: new Headers()
  } as unknown as Response
}

function okExec(stdout: string): ExecCommandResult {
  return { ok: true, stdout, stderr: '', code: 0 }
}

function failExec(stderr: string, code = 1): ExecCommandResult {
  return { ok: false, stdout: '', stderr, code }
}

describe('version formatting & semver comparisons', () => {
  it('formats tagged releases and commits-ahead builds per doctrine', () => {
    expect(formatRunningVersionDisplay('v0.2.1', 0, '469290a')).toBe('EveryBox v0.2.1')
    expect(formatRunningVersionDisplay('0.2.1', 0)).toBe('EveryBox v0.2.1')
    expect(formatRunningVersionDisplay('v0.2.1', 5, 'be1bd1a')).toBe('EveryBox v0.2.1+5 · be1bd1a')
    expect(formatRunningVersionDisplay('v0.2.1', 2)).toBe('EveryBox v0.2.1+2')
  })

  it('parses git describe output including prerelease tags', () => {
    expect(parseGitDescribe('v0.2.1-0-g469290a\n')).toEqual({
      baseTag: 'v0.2.1',
      commitsAhead: 0,
      shortSha: '469290a'
    })
    expect(parseGitDescribe('v0.2.1-95-gABCDEF1')).toEqual({
      baseTag: 'v0.2.1',
      commitsAhead: 95,
      shortSha: 'abcdef1'
    })
    expect(parseGitDescribe('v1.0.0-rc.1-3-g1234567')).toEqual({
      baseTag: 'v1.0.0-rc.1',
      commitsAhead: 3,
      shortSha: '1234567'
    })
    expect(parseGitDescribe('not-a-tag')).toBeNull()
  })

  it('compares semver versions accurately', () => {
    expect(normalizeVersion(' v0.2.1 ')).toBe('0.2.1')
    expect(compareSemver('0.3.0', '0.2.9')).toBeGreaterThan(0)
    expect(compareSemver('v0.2.2', 'v0.2.1')).toBeGreaterThan(0)
    expect(compareSemver('0.2.1', '0.2.1')).toBe(0)
    expect(compareSemver('0.2.1', '0.2.2')).toBeLessThan(0)
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0)
    expect(isNewerVersion('v0.3.0', '0.2.1')).toBe(true)
    expect(isNewerVersion('0.2.1', '0.2.1')).toBe(false)
  })
})

describe('running build identity', () => {
  it('detects git checkout on a tagged release', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-0-g469290a\n')
      if (args[0] === 'rev-parse' && args[1] === '--short') return okExec('469290a\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      return failExec('unexpected')
    })

    const info = await resolveRunningBuildIdentity(
      { appVersion: '0.2.1', isPackaged: false, repoDir: '/repo', companionBridgeActive: true },
      { execGit }
    )

    expect(info.isGitCheckout).toBe(true)
    expect(info.baseTag).toBe('v0.2.1')
    expect(info.commitsAhead).toBe(0)
    expect(info.shortSha).toBe('469290a')
    expect(info.gitBranch).toBe('main')
    expect(info.runningVersionDisplay).toBe('EveryBox v0.2.1')
    expect(info.companionBridgeActive).toBe(true)
  })

  it('formats git checkout ahead of tag with +N · sha', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-12-g9f8e7d6\n')
      if (args[0] === 'rev-parse' && args[1] === '--short') return okExec('9f8e7d6\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      return failExec('unexpected')
    })

    const info = await resolveRunningBuildIdentity(
      { appVersion: '0.2.1', isPackaged: false, repoDir: '/repo' },
      { execGit }
    )

    expect(info.runningVersionDisplay).toBe('EveryBox v0.2.1+12 · 9f8e7d6')
    expect(info.commitsAhead).toBe(12)
  })

  it('uses embedded build metadata or package version for packaged builds', async () => {
    const withMeta = await resolveRunningBuildIdentity(
      { appVersion: '0.2.1', isPackaged: true, appPath: '/app' },
      {
        readBuildMetadata: async () => ({ baseTag: 'v0.2.1', commitsAhead: 3, shortSha: 'abc1234' })
      }
    )
    expect(withMeta.isGitCheckout).toBe(false)
    expect(withMeta.runningVersionDisplay).toBe('EveryBox v0.2.1+3 · abc1234')

    const fallback = await resolveRunningBuildIdentity(
      { appVersion: '0.2.1', isPackaged: true, appPath: '/app' },
      { readBuildMetadata: async () => null }
    )
    expect(fallback.isGitCheckout).toBe(false)
    expect(fallback.runningVersionDisplay).toBe('EveryBox v0.2.1')
    expect(fallback.commitsAhead).toBe(0)
  })
})

describe('URL validation & installer asset selection', () => {
  it('accepts only SmelterLabs/EveryBox GitHub URLs and trusted asset hosts', () => {
    expect(isAllowedReleaseUrl('https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0')).toBe(
      'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0'
    )
    expect(isAllowedReleaseUrl('https://evil.example.com/SmelterLabs/EveryBox/releases/tag/v0.3.0')).toBeUndefined()
    expect(isAllowedReleaseUrl('http://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0')).toBeUndefined()

    expect(
      isAllowedAssetDownloadUrl('https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-Setup-0.3.0.exe')
    ).toBeDefined()
    expect(
      isAllowedAssetDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123')
    ).toBeDefined()
    expect(
      isAllowedAssetDownloadUrl('https://github.com/OtherOrg/OtherRepo/releases/download/v1.0.0/app.exe')
    ).toBeUndefined()
  })

  it('prefers NSIS setup .exe over portable .exe', () => {
    const picked = selectWindowsInstallerAsset([
      {
        name: 'EveryBox-0.3.0-portable.exe',
        browser_download_url: 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-0.3.0-portable.exe'
      },
      {
        name: 'EveryBox-Setup-0.3.0.exe',
        browser_download_url: 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-Setup-0.3.0.exe'
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/SHA256SUMS.txt'
      }
    ])
    expect(picked?.name).toBe('EveryBox-Setup-0.3.0.exe')
  })
})

describe('Stable channel update checks', () => {
  it('detects newer stable release with Windows installer asset', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        name: 'EveryBox v0.3.0 — Calendar Polish',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        published_at: '2026-12-01T00:00:00Z',
        assets: [
          {
            name: 'EveryBox-0.3.0-setup.exe',
            browser_download_url:
              'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-0.3.0-setup.exe'
          }
        ]
      })
    )

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true, companionBridgeActive: true },
      { fetchFn: fetchFn as unknown as typeof fetch, platform: 'win32', now: () => 1000 }
    )

    expect(status.channel).toBe('stable')
    expect(status.updateAvailable).toBe(true)
    expect(status.latestVersion).toBe('0.3.0')
    expect(status.targetVersion).toBe('v0.3.0')
    expect(status.targetSummary).toBe('EveryBox v0.3.0 — Calendar Polish')
    expect(status.applyMode).toBe('installer')
    expect(status.canAutoApply).toBe(true)
    expect(status.installerAssetName).toBe('EveryBox-0.3.0-setup.exe')
    expect(status.companionBridgeActive).toBe(true)
  })

  it('falls back to external release URL when no installer asset is attached', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        name: 'EveryBox v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: []
      })
    )

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch, platform: 'win32' }
    )

    expect(status.updateAvailable).toBe(true)
    expect(status.applyMode).toBe('external')
    expect(status.canAutoApply).toBe(true)
    expect(status.releaseUrl).toBe('https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0')
  })

  it('treats 404 (no published releases) cleanly as up to date', async () => {
    const fetchFn = vi.fn(async () => mockResponse(404))
    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch }
    )
    expect(status.updateAvailable).toBe(false)
    expect(status.error).toBeUndefined()
  })

  it('reports HTTP errors without throwing', async () => {
    const fetchFn = vi.fn(async () => mockResponse(503))
    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch }
    )
    expect(status.updateAvailable).toBe(false)
    expect(status.error).toContain('HTTP 503')
  })
})

describe('Main channel update checks', () => {
  it('reports commits behind and allows git-rebuild on clean main checkout', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-4-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list') return okExec('3\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') return okExec('')
      if (args[0] === 'log') {
        return okExec('f9e8d7c\tFix calendar recurrence\n1112223\tAdd updater progress\n4445556\tPolish theme\n')
      }
      return failExec('unexpected')
    })

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'main', isPackaged: false, repoDir: '/repo' },
      { execGit }
    )

    expect(status.channel).toBe('main')
    expect(status.runningVersionDisplay).toBe('EveryBox v0.2.1+4 · a1b2c3d')
    expect(status.updateAvailable).toBe(true)
    expect(status.commitsBehind).toBe(3)
    expect(status.targetSha).toBe('f9e8d7c')
    expect(status.targetSummary).toContain('Fix calendar recurrence')
    expect(status.recentCommits).toHaveLength(3)
    expect(status.applyMode).toBe('git-rebuild')
    expect(status.canAutoApply).toBe(true)
    expect(status.applyBlockedReason).toBeUndefined()
  })

  it('blocks auto-apply with actionable reason when working tree is dirty', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-1-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list') return okExec('2\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') return okExec(' M src/main/updater.ts\n')
      if (args[0] === 'log') return okExec('f9e8d7c\tFix bug\n')
      return failExec('unexpected')
    })

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'main', isPackaged: false, repoDir: '/repo' },
      { execGit }
    )

    expect(status.updateAvailable).toBe(true)
    expect(status.canAutoApply).toBe(false)
    expect(status.applyBlockedReason).toMatch(/uncommitted changes/i)
    expect(status.applyBlockedReason).toContain('src/main/updater.ts')
  })

  it('allows Main auto-apply when only untracked files exist in the working tree', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-1-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list') return okExec('2\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') {
        expect(args).toContain('--untracked-files=no')
        return okExec('?? marketing/brand-film/demo.mp4\n')
      }
      if (args[0] === 'log') return okExec('f9e8d7c\tFix bug\n')
      return failExec('unexpected')
    })

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'main', isPackaged: false, repoDir: '/repo' },
      { execGit }
    )

    expect(status.updateAvailable).toBe(true)
    expect(status.canAutoApply).toBe(true)
    expect(status.applyBlockedReason).toBeUndefined()
  })

  it('queries GitHub compare API for non-git packaged builds on Main channel', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        ahead_by: 4,
        commits: [
          { sha: '1111111aaaa', commit: { message: 'Older fix\n\nDetails' } },
          { sha: '2222222bbbb', commit: { message: 'Newest main commit' } }
        ]
      })
    )

    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'main', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch }
    )

    expect(status.isGitCheckout).toBe(false)
    expect(status.updateAvailable).toBe(true)
    expect(status.commitsBehind).toBe(4)
    expect(status.targetSha).toBe('2222222')
    expect(status.targetSummary).toContain('Newest main commit')
    expect(status.applyMode).toBe('external')
    expect(status.canAutoApply).toBe(false)
    expect(status.applyBlockedReason).toMatch(/git checkout/i)
  })
})

describe('applyAppUpdate & progress events', () => {
  it('refuses Main apply on a dirty git checkout without pulling or building', async () => {
    const progress: UpdateProgressEvent[] = []
    const runBuild = vi.fn(async () => okExec('built'))
    const relaunchAndExit = vi.fn()
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-1-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list') return okExec('2\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') return okExec(' M src/main/updater.ts\n')
      if (args[0] === 'log') return okExec('f9e8d7c\tUpdate\n')
      return failExec('unexpected')
    })

    const result = await applyAppUpdate(
      {
        appVersion: '0.2.1',
        channel: 'main',
        isPackaged: false,
        repoDir: '/repo',
        onProgress: (e) => progress.push(e)
      },
      { execGit, runBuild, relaunchAndExit }
    )

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/uncommitted changes/i)
    expect(runBuild).not.toHaveBeenCalled()
    expect(relaunchAndExit).not.toHaveBeenCalled()
    expect(execGit).not.toHaveBeenCalledWith(['pull', '--ff-only', 'origin', 'main'], expect.anything(), expect.anything())
    expect(progress.map((p) => p.stage)).toEqual(['checking', 'error'])
  })

  it('pulls, rebuilds, and relaunches in order on a clean Main checkout', async () => {
    const steps: string[] = []
    const progress: UpdateProgressEvent[] = []
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-1-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') {
        steps.push('fetch')
        return okExec('')
      }
      if (args[0] === 'rev-list') return okExec('2\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') return okExec('')
      if (args[0] === 'log') return okExec('f9e8d7c\tImprove updater\n')
      if (args[0] === 'pull') {
        steps.push('pull')
        return okExec('Updating a1b2c3d..f9e8d7c\nFast-forward\n')
      }
      return failExec('unexpected')
    })

    const deps: UpdaterDeps = {
      execGit,
      runBuild: vi.fn(async () => {
        steps.push('build')
        return okExec('built ok')
      }),
      relaunchAndExit: vi.fn(() => {
        steps.push('relaunch')
      })
    }

    const result = await applyAppUpdate(
      {
        appVersion: '0.2.1',
        channel: 'main',
        isPackaged: false,
        repoDir: '/repo',
        onProgress: (e) => progress.push(e)
      },
      deps
    )

    expect(result).toEqual({ ok: true, applyMode: 'git-rebuild', relaunching: true })
    expect(steps).toEqual(['fetch', 'pull', 'build', 'relaunch'])
    expect(progress.map((p) => p.stage)).toEqual(['checking', 'pulling', 'building', 'restarting'])
  })

  it('aborts safely when git pull --ff-only fails', async () => {
    const runBuild = vi.fn(async () => okExec('ok'))
    const relaunchAndExit = vi.fn()
    const progress: UpdateProgressEvent[] = []
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return okExec('true\n')
      if (args[0] === 'describe') return okExec('v0.2.1-1-ga1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--short' && args[2] === 'HEAD') return okExec('a1b2c3d\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list') return okExec('1\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'status') return okExec('')
      if (args[0] === 'log') return okExec('f9e8d7c\tUpdate\n')
      if (args[0] === 'pull') return failExec('fatal: Not possible to fast-forward, aborting.')
      return failExec('unexpected')
    })

    const result = await applyAppUpdate(
      {
        appVersion: '0.2.1',
        channel: 'main',
        isPackaged: false,
        repoDir: '/repo',
        onProgress: (e) => progress.push(e)
      },
      { execGit, runBuild, relaunchAndExit }
    )

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/fast-forward/i)
    expect(runBuild).not.toHaveBeenCalled()
    expect(relaunchAndExit).not.toHaveBeenCalled()
    expect(progress[progress.length - 1]?.stage).toBe('error')
  })

  it('downloads and launches Windows installer on Stable channel', async () => {
    const progress: UpdateProgressEvent[] = []
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        name: 'EveryBox v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: [
          {
            name: 'EveryBox-Setup-0.3.0.exe',
            browser_download_url:
              'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-Setup-0.3.0.exe'
          }
        ]
      })
    )
    const downloadInstaller = vi.fn(async (_url: string, _name: string, onPct: (p?: number) => void) => {
      onPct(50)
      onPct(100)
      return '/tmp/EveryBox-Setup-0.3.0.exe'
    })
    const launchInstaller = vi.fn(async () => undefined)
    const quitApp = vi.fn()

    const result = await applyAppUpdate(
      {
        appVersion: '0.2.1',
        channel: 'stable',
        isPackaged: true,
        onProgress: (e) => progress.push(e)
      },
      {
        fetchFn: fetchFn as unknown as typeof fetch,
        downloadInstaller,
        launchInstaller,
        quitApp,
        platform: 'win32'
      }
    )

    expect(result).toEqual({
      ok: true,
      applyMode: 'installer',
      relaunching: true,
      installerPath: '/tmp/EveryBox-Setup-0.3.0.exe'
    })
    expect(launchInstaller).toHaveBeenCalledWith('/tmp/EveryBox-Setup-0.3.0.exe')
    expect(quitApp).toHaveBeenCalledTimes(1)
    expect(progress.map((p) => p.stage)).toContain('downloading')
    expect(progress[progress.length - 1]?.stage).toBe('restarting')
  })

  it('opens external release URL when Stable release has no installer asset', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        name: 'EveryBox v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: []
      })
    )
    const openExternal = vi.fn(async () => undefined)

    const result = await applyAppUpdate(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch, openExternal, platform: 'win32' }
    )

    expect(result).toEqual({
      ok: true,
      applyMode: 'external',
      openedUrl: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0'
    })
    expect(openExternal).toHaveBeenCalledWith('https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0')
  })
})

describe('checkout moved underneath the running app', () => {
  // The app started on c0326e7 (v0.2.1+109). While it ran, the checkout was pulled to the
  // v0.3.0 release commit a8495e1, which is also origin/main. The disk is "up to date";
  // the running build is not.
  const RUNNING_SHA = 'c0326e7' + '0'.repeat(33)
  const bootIdentity = {
    appVersion: '0.2.1',
    baseTag: 'v0.2.1',
    commitsAhead: 109,
    shortSha: 'c0326e7',
    runningVersionDisplay: 'EveryBox v0.2.1+109 · c0326e7',
    isGitCheckout: true,
    isPackaged: false,
    gitBranch: 'main',
    runningSha: RUNNING_SHA,
    companionBridgeActive: false
  }

  function pulledCheckoutGit(steps: string[] = []) {
    return vi.fn(async (args: string[]) => {
      // Disk identity would now say v0.3.0; it must never be used for the running build
      if (args[0] === 'describe') return okExec('v0.3.0-0-ga8495e1\n')
      if (args[0] === 'fetch') {
        steps.push('fetch')
        return okExec('')
      }
      if (args[0] === 'rev-list' && args[2] === 'HEAD..origin/main') return okExec('0\n')
      if (args[0] === 'rev-list' && args[2] === `${RUNNING_SHA}..HEAD`) return okExec('1\n')
      if (args[0] === 'rev-list' && args.includes(`^${RUNNING_SHA}`)) return okExec('1\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('a8495e1\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'status') return okExec('?? marketing/brand-film/\n')
      if (args[0] === 'log') return okExec('a8495e1\tchore(release): prepare EveryBox v0.3.0 (#215)\n')
      if (args[0] === 'pull') {
        steps.push('pull')
        return okExec('')
      }
      return failExec('unexpected')
    })
  }

  it('keeps reporting the build that is running, not the moved checkout', async () => {
    const execGit = pulledCheckoutGit()
    const info = await resolveRunningBuildIdentity(
      { appVersion: '0.3.0', isPackaged: false, repoDir: '/repo', bootIdentity, companionBridgeActive: true },
      { execGit }
    )
    expect(info.runningVersionDisplay).toBe('EveryBox v0.2.1+109 · c0326e7')
    expect(info.companionBridgeActive).toBe(true)
    expect(execGit).not.toHaveBeenCalled()
  })

  it('shows Update available on Main with a restart-only apply', async () => {
    const status = await checkForAppUpdates(
      { appVersion: '0.3.0', channel: 'main', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit: pulledCheckoutGit() }
    )
    expect(status.updateAvailable).toBe(true)
    expect(status.restartRequired).toBe(true)
    expect(status.commitsBehind).toBe(1)
    expect(status.canAutoApply).toBe(true)
    expect(status.applyMode).toBe('git-rebuild')
    expect(status.runningVersionDisplay).toBe('EveryBox v0.2.1+109 · c0326e7')
    expect(status.targetSummary).toContain('v0.3.0')
  })

  it('applies by rebuilding and relaunching without pulling again', async () => {
    const steps: string[] = []
    const progress: UpdateProgressEvent[] = []
    const result = await applyAppUpdate(
      {
        appVersion: '0.3.0',
        channel: 'main',
        isPackaged: false,
        repoDir: '/repo',
        bootIdentity,
        onProgress: (e) => progress.push(e)
      },
      {
        execGit: pulledCheckoutGit(steps),
        runBuild: vi.fn(async () => {
          steps.push('build')
          return okExec('ok')
        }),
        relaunchAndExit: vi.fn(() => {
          steps.push('relaunch')
        })
      }
    )
    expect(result).toEqual({ ok: true, applyMode: 'git-rebuild', relaunching: true })
    expect(steps).toEqual(['fetch', 'build', 'relaunch'])
    expect(progress.map((p) => p.stage)).toEqual(['checking', 'building', 'restarting'])
  })

  it('counts commits the running build lacks on Main when the checkout is also behind', async () => {
    const execGit = vi.fn(async (args: string[]) => {
      if (args[0] === 'fetch') return okExec('')
      if (args[0] === 'rev-list' && args[2] === 'HEAD..origin/main') return okExec('2\n')
      if (args[0] === 'rev-list' && args[2] === `${RUNNING_SHA}..HEAD`) return okExec('1\n')
      if (args[0] === 'rev-list' && args.includes(`^${RUNNING_SHA}`)) return okExec('3\n')
      if (args[0] === 'rev-parse' && args[2] === 'origin/main') return okExec('f9e8d7c\n')
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return okExec('main\n')
      if (args[0] === 'status') return okExec('')
      if (args[0] === 'log') return okExec('f9e8d7c\tNewest\n')
      return failExec('unexpected')
    })
    const status = await checkForAppUpdates(
      { appVersion: '0.3.0', channel: 'main', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit }
    )
    expect(status.commitsBehind).toBe(3)
    expect(status.restartRequired).toBeUndefined()
    expect(status.canAutoApply).toBe(true)
  })

  it('compares Stable releases against the running build, not the moved checkout', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: []
      })
    )
    const status = await checkForAppUpdates(
      { appVersion: '0.3.0', channel: 'stable', isPackaged: false, repoDir: '/repo', bootIdentity },
      { execGit: pulledCheckoutGit(), fetchFn: fetchFn as unknown as typeof fetch, platform: 'win32' }
    )
    expect(status.updateAvailable).toBe(true)
    expect(status.targetVersion).toBe('v0.3.0')
  })
})

describe('settings persistence for updateChannel', () => {
  it('defaults updateChannel to stable and persists main/stable cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'everybox-updater-db-'))
    const db = new GlassmailDB(dir)
    try {
      const initial = db.getSettings()
      expect(initial.updateChannel).toBe('stable')

      db.saveSettings({ ...initial, updateChannel: 'main' })
      expect(db.getSettings().updateChannel).toBe('main')

      db.saveSettings({ ...initial, updateChannel: 'stable' })
      expect(db.getSettings().updateChannel).toBe('stable')

      // Invalid stored value falls back cleanly to stable
      db.setRawKv('app_settings', JSON.stringify({ ...initial, updateChannel: 'nightly' }))
      expect(db.getSettings().updateChannel).toBe('stable')
    } finally {
      db.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
