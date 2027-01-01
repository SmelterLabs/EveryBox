import { createHash, createPublicKey } from 'crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassmailDB } from '../src/main/db/database'
import { sweepOrphanedTempDirs, UPDATE_TEMP_DIR_PREFIX } from '../src/main/temp-cleanup'
import {
  applyAppUpdate,
  checkForAppUpdates,
  compareSemver,
  findPublishedSha256,
  formatRunningVersionDisplay,
  isAllowedAssetDownloadUrl,
  isAllowedReleaseUrl,
  isNewerVersion,
  normalizeVersion,
  parseGitDescribe,
  resolveRunningBuildIdentity,
  selectSignatureAssetUrl,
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

  it('opens the release page on Linux instead of offering the Windows installer', async () => {
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        name: 'EveryBox v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: [
          {
            name: 'EveryBox-0.3.0-setup.exe',
            browser_download_url: 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/EveryBox-0.3.0-setup.exe'
          }
        ]
      })
    )
    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch, platform: 'linux' }
    )
    expect(status.updateAvailable).toBe(true)
    expect(status.applyMode).toBe('external')
    expect(status.installerAssetName).toBeUndefined()
  })

  it.each([
    ['installed from the package', true, 'installer', 'everybox_0.3.0_amd64.deb'],
    ['a copy that cannot replace itself', false, 'external', undefined]
  ])('on Linux, for %s, chooses how to update', async (_label, canInstall, applyMode, assetName) => {
    const names = ['EveryBox-0.3.0-setup.exe', 'everybox_0.3.0_arm64.deb', 'everybox_0.3.0_amd64.deb']
    const fetchFn = vi.fn(async () =>
      mockResponse(200, {
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.3.0',
        assets: names.map((name) => ({
          name,
          browser_download_url: `https://github.com/SmelterLabs/EveryBox/releases/download/v0.3.0/${name}`
        }))
      })
    )
    const status = await checkForAppUpdates(
      { appVersion: '0.2.1', channel: 'stable', isPackaged: true },
      { fetchFn: fetchFn as unknown as typeof fetch, platform: 'linux', canInstallPackage: () => canInstall }
    )
    expect(status).toMatchObject({ updateAvailable: true, canAutoApply: true, applyMode })
    expect(status.installerAssetName).toBe(assetName)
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

describe('Stable installer verification', () => {
  const RELEASE = 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.4.0'
  const SETUP_BYTES = Buffer.from('setup installer bytes')
  const PORTABLE_BYTES = Buffer.from('portable app bytes')
  const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')
  const SETUP_HASH = sha256(SETUP_BYTES)
  const PORTABLE_HASH = sha256(PORTABLE_BYTES)
  // The asset names use dots while the checksum file uses spaces, as the v0.4.0 release does
  const SPACED_SUMS = `${PORTABLE_HASH}  EveryBox 0.4.0.exe\r\n${SETUP_HASH}  EveryBox Setup 0.4.0.exe\r\n`
  const downloadDirs = (): string[] =>
    readdirSync(tempRoot).filter((name) => name.startsWith(UPDATE_TEMP_DIR_PREFIX))

  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'everybox-verify-test-'))
    // os.tmpdir() reads these on each call, so downloads land in this test's own folder
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, tempRoot)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  interface Scenario {
    /** Checksum file text, or a function that answers the request. Null leaves the asset out. */
    sums: string | null | ((init?: RequestInit) => Promise<Response>)
    setupBytes?: Buffer
    deps?: UpdaterDeps
  }

  async function applyRelease({ sums, setupBytes = SETUP_BYTES, deps = {} }: Scenario) {
    const progress: UpdateProgressEvent[] = []
    const requested: string[] = []
    const names = ['EveryBox.0.4.0.exe', 'EveryBox.Setup.0.4.0.exe', ...(sums === null ? [] : ['SHA256SUMS.txt'])]
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input)
      requested.push(url)
      if (url.startsWith('https://api.github.com/')) {
        return mockResponse(200, {
          tag_name: 'v0.4.0',
          html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.4.0',
          assets: names.map((name) => ({ name, browser_download_url: `${RELEASE}/${name}` }))
        })
      }
      if (url === `${RELEASE}/SHA256SUMS.txt`) {
        return typeof sums === 'function' ? sums(init) : new Response(sums)
      }
      if (url === `${RELEASE}/EveryBox.Setup.0.4.0.exe`) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/setup' }
        })
      }
      if (url === 'https://release-assets.githubusercontent.com/setup') {
        return new Response(new Uint8Array(setupBytes), {
          headers: { 'content-length': String(setupBytes.length) }
        })
      }
      return new Response(null, { status: 404 })
    })
    const launchInstaller = vi.fn(async (_path: string) => undefined)
    const quitApp = vi.fn()
    const result = await applyAppUpdate(
      { appVersion: '0.3.0', channel: 'stable', isPackaged: true, onProgress: (e) => progress.push(e) },
      { fetchFn: fetchFn as unknown as typeof fetch, launchInstaller, quitApp, platform: 'win32', ...deps }
    )
    return { result, progress, requested, launchInstaller, quitApp }
  }

  function expectRefused(run: Awaited<ReturnType<typeof applyRelease>>, message: RegExp): void {
    expect(run.result.ok).toBe(false)
    expect(run.result.error).toMatch(message)
    expect(run.result.error).toContain('The update was not installed')
    expect(run.progress.at(-1)).toMatchObject({ stage: 'error', error: run.result.error })
    expect(run.progress.map((p) => p.stage)).not.toContain('restarting')
    expect(run.launchInstaller).not.toHaveBeenCalled()
    expect(run.quitApp).not.toHaveBeenCalled()
    expect(downloadDirs()).toEqual([])
  }

  it.each([
    ['spaces, as in v0.4.0', SPACED_SUMS],
    ['the exact asset names', SPACED_SUMS.replace('EveryBox 0', 'EveryBox.0').replace('EveryBox Setup 0', 'EveryBox.Setup.0')]
  ])('launches a matching installer when the checksum file lists %s', async (_label, sums) => {
    const { result, progress, launchInstaller, quitApp } = await applyRelease({ sums })

    expect(result).toMatchObject({ ok: true, applyMode: 'installer', relaunching: true })
    const installerPath = result.installerPath as string
    expect(launchInstaller).toHaveBeenCalledWith(installerPath)
    expect(basename(installerPath)).toBe('EveryBox.Setup.0.4.0.exe')
    expect(readFileSync(installerPath)).toEqual(SETUP_BYTES)
    expect(quitApp).toHaveBeenCalledTimes(1)
    expect(progress.map((p) => p.stage)).toContain('downloading')
    expect(progress.at(-1)?.stage).toBe('restarting')
  })

  it('uses a new folder for each download, and the temp sweep removes it', async () => {
    const first = (await applyRelease({ sums: SPACED_SUMS })).result.installerPath as string
    const second = (await applyRelease({ sums: SPACED_SUMS })).result.installerPath as string
    expect(dirname(first)).not.toBe(dirname(second))
    expect(downloadDirs()).toHaveLength(2)

    await sweepOrphanedTempDirs(tempRoot)
    expect(downloadDirs()).toEqual([])
  })

  it('refuses and deletes an installer whose hash differs', async () => {
    const run = await applyRelease({ sums: SPACED_SUMS, setupBytes: Buffer.from('other bytes') })
    expect(run.requested).toContain('https://release-assets.githubusercontent.com/setup')
    expectRefused(run, /does not match the checksum/)
  })

  it('refuses a download that only matches the portable app', async () => {
    expectRefused(await applyRelease({ sums: SPACED_SUMS, setupBytes: PORTABLE_BYTES }), /does not match the checksum/)
  })

  it('checks the file on disk, not the bytes that were received', async () => {
    const installerPath = join(mkdtempSync(join(tempRoot, 'other-')), 'changed.exe')
    const run = await applyRelease({
      sums: SPACED_SUMS,
      deps: {
        downloadInstaller: async () => {
          writeFileSync(installerPath, 'changed after download')
          return installerPath
        }
      }
    })
    expectRefused(run, /does not match the checksum/)
    expect(existsSync(installerPath)).toBe(false)
  })

  it('deletes the installer when it cannot be started', async () => {
    const run = await applyRelease({
      sums: SPACED_SUMS,
      deps: { launchInstaller: async () => Promise.reject(new Error('spawn EACCES')) }
    })
    expect(run.result).toMatchObject({ ok: false, error: 'spawn EACCES' })
    expect(run.quitApp).not.toHaveBeenCalled()
    expect(downloadDirs()).toEqual([])
  })

  it('keeps EveryBox open when Windows cannot run the installer file', async () => {
    // The real launcher, given a file that is plain text rather than a program
    const run = await applyRelease({ sums: SPACED_SUMS, deps: { launchInstaller: undefined } })
    expect(run.result.ok).toBe(false)
    expect(run.result.error).toMatch(/spawn/)
    expect(run.quitApp).not.toHaveBeenCalled()
    expect(downloadDirs()).toEqual([])
  })

  const setupLine = `${SETUP_HASH}  EveryBox Setup 0.4.0.exe`
  it.each<[string, Scenario['sums'], RegExp]>([
    ['is missing from the release', null, /has no checksum file/],
    ['returns an error', async () => new Response(null, { status: 500 }), /could not download the checksum file/],
    ['cannot be reached', async () => Promise.reject(new TypeError('fetch failed')), /could not download the checksum file/],
    [
      'redirects to an untrusted host',
      async () => new Response(null, { status: 302, headers: { location: 'https://example.com/SHA256SUMS.txt' } }),
      /could not download the checksum file/
    ],
    ['is too large', `${setupLine}\n`.repeat(2000), /could not download the checksum file/],
    ['is empty', '\n', /not readable/],
    ['is a web page', '<html>Not found</html>', /not readable/],
    ['has a bad line beside a good one', `${setupLine}\nnot a checksum line\n`, /not readable/],
    ['has a shortened hash', `${SETUP_HASH.slice(1)}  EveryBox Setup 0.4.0.exe\n`, /not readable/],
    ['has a path in a name', `${SETUP_HASH}  dist/EveryBox Setup 0.4.0.exe\n`, /not readable/],
    ['lists only the portable app', `${PORTABLE_HASH}  EveryBox 0.4.0.exe\n`, /does not list the installer/],
    ['has the installer hash under the portable name', `${SETUP_HASH}  EveryBox 0.4.0.exe\n`, /does not list the installer/],
    ['uses other separators', `${SETUP_HASH}  EveryBox-Setup-0.4.0.exe\n`, /does not list the installer/],
    ['uses other letter case', `${SETUP_HASH}  everybox setup 0.4.0.exe\n`, /does not list the installer/],
    ['lists the installer twice', `${setupLine}\n${SETUP_HASH}  EveryBox.Setup.0.4.0.exe\n`, /more than once/]
  ])('refuses before downloading the installer when the checksum file %s', async (_label, sums, message) => {
    const run = await applyRelease({ sums })
    expectRefused(run, message)
    expect(run.requested.some((url) => url.includes('.exe'))).toBe(false)
  })

  it('gives up on a checksum download that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pending = applyRelease({
      sums: (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          setTimeout(() => reject(new Error('no timeout was set')), 60_000)
          void Promise.resolve().then(() => vi.advanceTimersByTime(15_000))
        })
    })
    const run = await pending
    expectRefused(run, /could not download the checksum file/)
    expect(vi.mocked(console.error).mock.calls[0][1]).toMatchObject({ message: 'aborted' })
  })

  it('accepts the exact text of the v0.4.0 checksum file', () => {
    const published =
      '4f3f562892d8b754195a4de9deec12a6583fadc2bce6a686e8855864d2a70d48  EveryBox 0.4.0.exe\r\n' +
      'ba9e7a12372cc79ae84da3dde1c8aea26cf012a91d58706b565530c2e88b35d1  EveryBox Setup 0.4.0.exe\r\n'
    expect(findPublishedSha256(published, 'EveryBox.Setup.0.4.0.exe')).toBe(
      'ba9e7a12372cc79ae84da3dde1c8aea26cf012a91d58706b565530c2e88b35d1'
    )
  })
})

describe('Linux package update', () => {
  const PACKAGE = Buffer.from('package bytes')
  const SIGNATURE = Buffer.from([0x30, 0x45, 0x02, 0x21, 0x01, 0x02, 0x03, 0x04])
  const HASH = createHash('sha256').update(PACKAGE).digest('hex')
  const BASE = 'https://github.com/SmelterLabs/EveryBox/releases/download/v0.4.0'
  const NAME = 'everybox_0.4.0_amd64.deb'
  const SIG_NAME = `${NAME}.sig`
  const downloadDirs = (): string[] =>
    readdirSync(tempRoot).filter((name) => name.startsWith(UPDATE_TEMP_DIR_PREFIX))

  let tempRoot: string

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'everybox-linux-update-test-'))
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, tempRoot)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(tempRoot, { recursive: true, force: true })
  })

  interface LinuxPackageOptions {
    /** Custom URL for the .sig asset; null omits it from the release. */
    sigAssetUrl?: string | null
    /** Signature response bytes or custom handler for the .sig download. */
    sigResponse?: Buffer | (() => Promise<Response>)
  }

  async function applyPackage(
    sums: string,
    installPackage: UpdaterDeps['installPackage'],
    options: LinuxPackageOptions = {}
  ) {
    const relaunchAndExit = vi.fn()
    const quitApp = vi.fn()
    const requested: string[] = []
    const sigUrl = options.sigAssetUrl === undefined ? `${BASE}/${SIG_NAME}` : options.sigAssetUrl
    const assets = [
      { name: NAME, browser_download_url: `${BASE}/${NAME}` },
      { name: 'SHA256SUMS.txt', browser_download_url: `${BASE}/SHA256SUMS.txt` },
      ...(sigUrl === null ? [] : [{ name: SIG_NAME, browser_download_url: sigUrl }])
    ]

    const fetchFn = vi.fn(async (input: string) => {
      const url = String(input)
      requested.push(url)
      if (url.startsWith('https://api.github.com/')) {
        return mockResponse(200, {
          tag_name: 'v0.4.0',
          html_url: 'https://github.com/SmelterLabs/EveryBox/releases/tag/v0.4.0',
          assets
        })
      }
      if (url.endsWith('.txt')) return new Response(sums)
      if (sigUrl && url === sigUrl) {
        if (typeof options.sigResponse === 'function') return options.sigResponse()
        const body = options.sigResponse ?? SIGNATURE
        return new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } })
      }
      if (url === `${BASE}/${NAME}`) return new Response(new Uint8Array(PACKAGE))
      return new Response(null, { status: 404 })
    })
    const result = await applyAppUpdate(
      { appVersion: '0.3.0', channel: 'stable', isPackaged: true },
      {
        fetchFn: fetchFn as unknown as typeof fetch,
        platform: 'linux',
        canInstallPackage: () => true,
        installPackage,
        relaunchAndExit,
        quitApp
      }
    )
    return { result, relaunchAndExit, quitApp, requested }
  }

  it('selects only a unique matching .deb.sig asset on trusted hosts', () => {
    const trusted = `${BASE}/${SIG_NAME}`
    expect(
      selectSignatureAssetUrl(
        [
          { name: NAME, browser_download_url: `${BASE}/${NAME}` },
          { name: SIG_NAME, browser_download_url: trusted }
        ],
        NAME
      )
    ).toBe(trusted)

    expect(
      selectSignatureAssetUrl(
        [{ name: SIG_NAME, browser_download_url: 'https://evil.example.com/everybox.deb.sig' }],
        NAME
      )
    ).toBeUndefined()

    expect(
      selectSignatureAssetUrl(
        [{ name: SIG_NAME, browser_download_url: 'https://github.com/OtherOrg/OtherRepo/releases/download/v0.4.0/everybox.deb.sig' }],
        NAME
      )
    ).toBeUndefined()

    expect(
      selectSignatureAssetUrl(
        [
          { name: SIG_NAME, browser_download_url: trusted },
          { name: SIG_NAME, browser_download_url: trusted }
        ],
        NAME
      )
    ).toBeUndefined()

    expect(
      selectSignatureAssetUrl([{ name: 'other.deb.sig', browser_download_url: `${BASE}/other.deb.sig` }], NAME)
    ).toBeUndefined()
  })

  it('downloads the detached signature alongside the package, passes sigPath to installPackage, restarts and cleans up both files', async () => {
    const installed: { path: string; sigPath: string; sha256: string; bytes: Buffer; sigBytes: Buffer }[] = []
    const run = await applyPackage(`${HASH}  ${NAME}\n`, async (path, sigPath, sha256) => {
      installed.push({
        path,
        sigPath,
        sha256,
        bytes: readFileSync(path),
        sigBytes: readFileSync(sigPath)
      })
    })
    expect(run.result).toEqual({ ok: true, applyMode: 'installer', relaunching: true })
    expect(installed).toHaveLength(1)
    expect(installed[0]).toMatchObject({ sha256: HASH, bytes: PACKAGE, sigBytes: SIGNATURE })
    expect(basename(installed[0].path)).toBe(NAME)
    expect(basename(installed[0].sigPath)).toBe(SIG_NAME)
    expect(dirname(installed[0].sigPath)).toBe(dirname(installed[0].path))
    expect(existsSync(installed[0].path)).toBe(false)
    expect(existsSync(installed[0].sigPath)).toBe(false)
    expect(existsSync(dirname(installed[0].path))).toBe(false)
    expect(downloadDirs()).toEqual([])
    expect(run.relaunchAndExit).toHaveBeenCalledTimes(1)
    expect(run.quitApp).not.toHaveBeenCalled()
  })

  it('keeps running and removes both package and signature when installPackage fails', async () => {
    let pkgPath = ''
    let sigPath = ''
    const run = await applyPackage(`${HASH}  ${NAME}\n`, async (p, s) => {
      pkgPath = p
      sigPath = s
      throw new Error('The password window was closed.')
    })
    expect(run.result).toMatchObject({ ok: false, error: 'The password window was closed.' })
    expect(run.relaunchAndExit).not.toHaveBeenCalled()
    expect(existsSync(pkgPath)).toBe(false)
    expect(existsSync(sigPath)).toBe(false)
    expect(existsSync(dirname(pkgPath))).toBe(false)
    expect(downloadDirs()).toEqual([])
  })

  it.each<[string, LinuxPackageOptions, RegExp]>([
    ['is missing from the release', { sigAssetUrl: null }, /has no signature/],
    ['points to a disallowed host', { sigAssetUrl: 'https://evil.example.com/everybox.deb.sig' }, /has no signature/],
    [
      'redirects to a disallowed host',
      {
        sigResponse: async () =>
          new Response(null, { status: 302, headers: { location: 'https://evil.example.com/everybox.deb.sig' } })
      },
      /could not download the signature/
    ],
    ['returns an HTTP error', { sigResponse: async () => new Response(null, { status: 500 }) }, /could not download the signature/],
    ['exceeds 4096 bytes', { sigResponse: Buffer.alloc(4097, 0xaa) }, /could not download the signature/],
    ['is empty', { sigResponse: Buffer.alloc(0) }, /empty or unreadable/]
  ])('refuses without calling installPackage when the .deb.sig asset %s', async (_label, options, message) => {
    const installPackage = vi.fn(async () => undefined)
    const run = await applyPackage(`${HASH}  ${NAME}\n`, installPackage, options)
    expect(run.result.ok).toBe(false)
    expect(run.result.error).toMatch(message)
    expect(run.result.error).toContain('The update was not installed')
    expect(run.requested.some((url) => url.endsWith('.deb'))).toBe(false)
    expect(installPackage).not.toHaveBeenCalled()
    expect(run.relaunchAndExit).not.toHaveBeenCalled()
    expect(downloadDirs()).toEqual([])
  })

  it('never asks for a password for a package with the wrong checksum', async () => {
    const installPackage = vi.fn(async () => undefined)
    const run = await applyPackage(`${'0'.repeat(64)}  ${NAME}\n`, installPackage)
    expect(run.result.error).toMatch(/does not match the checksum/)
    expect(installPackage).not.toHaveBeenCalled()
    expect(run.relaunchAndExit).not.toHaveBeenCalled()
    expect(downloadDirs()).toEqual([])
  })

  it('ships the helper, signing public key, openssl dependency, and hardened install-update.sh', () => {
    const helper = '/opt/EveryBox/resources/install-update.sh'
    const pubkeyPath = '/opt/EveryBox/resources/update-signing-pub.pem'
    const { linux, deb, productName } = JSON.parse(readFileSync('package.json', 'utf8')).build
    const resourceTargets = (linux.extraResources as Array<{ from: string; to: string }>).map(
      (entry) => ({ from: entry.from, installed: `/opt/${productName}/resources/${entry.to}` })
    )
    expect(resourceTargets).toContainEqual({ from: 'build/linux/install-update.sh', installed: helper })
    expect(resourceTargets).toContainEqual({ from: 'build/linux/update-signing-pub.pem', installed: pubkeyPath })
    expect(deb.depends).toContain('openssl')
    expect(deb.fpm[0]).toMatch(/^build\/linux\/app\.everybox\.desktop\.policy=\/usr\/share\/polkit-1\/actions\//)
    expect(readFileSync('build/linux/app.everybox.desktop.policy', 'utf8')).toContain(`>${helper}</annotate>`)

    // Committed signing public key is LF-only valid ECDSA P-256 SPKI and never a private key
    const pubkeyPem = readFileSync('build/linux/update-signing-pub.pem', 'utf8')
    expect(pubkeyPem).not.toContain('\r')
    expect(pubkeyPem).not.toContain('PRIVATE KEY')
    const keyObj = createPublicKey(pubkeyPem)
    expect(keyObj.asymmetricKeyType).toBe('ec')
    expect(keyObj.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')

    // install-update.sh uses LF only and verifies signature, Package name, and sha256 inside $work before apt-get
    const script = readFileSync('build/linux/install-update.sh', 'utf8')
    expect(script).not.toContain('\r')
    const copyDebIdx = script.indexOf('cp -- "$1" "$work/everybox.deb"')
    const copySigIdx = script.indexOf('cp -- "$2" "$work/everybox.deb.sig"')
    const verifySigIdx = script.indexOf(
      'openssl dgst -sha256 -verify /opt/EveryBox/resources/update-signing-pub.pem -signature "$work/everybox.deb.sig" "$work/everybox.deb"'
    )
    const pkgCheckIdx = script.indexOf('dpkg-deb -f "$work/everybox.deb" Package')
    const pkgEqIdx = script.indexOf('!= "everybox"')
    const shaCheckIdx = script.indexOf('sha256sum --check')
    const aptIdx = script.indexOf('apt-get install -y --no-remove -o DPkg::Lock::Timeout=120 "$work/everybox.deb" </dev/null')
    expect(copyDebIdx).toBeGreaterThan(0)
    expect(copySigIdx).toBeGreaterThan(copyDebIdx)
    expect(verifySigIdx).toBeGreaterThan(copySigIdx)
    expect(pkgCheckIdx).toBeGreaterThan(verifySigIdx)
    expect(pkgEqIdx).toBeGreaterThan(pkgCheckIdx)
    expect(shaCheckIdx).toBeGreaterThan(pkgEqIdx)
    expect(aptIdx).toBeGreaterThan(shaCheckIdx)

    // Release workflow signs .deb, verifies with the committed public key, and publishes .deb.sig
    const workflow = readFileSync('.github/workflows/release.yml', 'utf8')
    expect(workflow).toContain('EVERYBOX_LINUX_UPDATE_SIGNING_KEY')
    expect(workflow).toContain('openssl dgst -sha256 -sign')
    expect(workflow).toContain('openssl dgst -sha256 -verify build/linux/update-signing-pub.pem')
    expect(workflow).toContain('dist/*.deb.sig')
    expect(workflow).toContain('release-assets/*.deb.sig')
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
