import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, GlassmailDB } from '../src/main/db/database'

const tempDirs: string[] = []
const openDbs: GlassmailDB[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'everybox-privacy-default-'))
  tempDirs.push(dir)
  return dir
}

function openGlassmailDb(dir: string): GlassmailDB {
  const instance = new GlassmailDB(dir)
  openDbs.push(instance)
  return instance
}

afterEach(() => {
  while (openDbs.length > 0) {
    const instance = openDbs.pop()!
    try {
      instance.db.close()
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore locked temp cleanup on Windows
    }
  }
})

describe('privacy-first blockRemoteImages defaults & upgrade preservation', () => {
  it('defaults blockRemoteImages to true on fresh installs and survives restarts without saveSettings', () => {
    expect(DEFAULT_SETTINGS.privacy.blockRemoteImages).toBe(true)

    const dir = makeTempDir()
    const db1 = openGlassmailDb(dir)
    expect(db1.getSettings().privacy.blockRemoteImages).toBe(true)
    db1.db.close()

    // Reopen the same fresh install before the user ever saved custom settings
    const db2 = openGlassmailDb(dir)
    expect(db2.getSettings().privacy.blockRemoteImages).toBe(true)
  })

  it('preserves existing explicit blockRemoteImages=false preference on upgrade', () => {
    const dir = makeTempDir()
    const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
    raw.exec('CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    raw
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?)')
      .run(
        'app_settings',
        JSON.stringify({
          theme: 'dark',
          privacy: {
            blockRemoteImages: false,
            stripTrackingPixels: true,
            trustedImageSenders: ['digest@news.example']
          }
        })
      )
    raw.close()

    const upgraded = openGlassmailDb(dir)
    const settings = upgraded.getSettings()
    expect(settings.privacy.blockRemoteImages).toBe(false)
    expect(settings.privacy.trustedImageSenders).toEqual(['digest@news.example'])
  })

  it('preserves existing explicit blockRemoteImages=true preference on upgrade', () => {
    const dir = makeTempDir()
    const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
    raw.exec('CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    raw
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?)')
      .run(
        'app_settings',
        JSON.stringify({
          privacy: {
            blockRemoteImages: true,
            stripTrackingPixels: true,
            trustedImageSenders: []
          }
        })
      )
    raw.close()

    const upgraded = openGlassmailDb(dir)
    expect(upgraded.getSettings().privacy.blockRemoteImages).toBe(true)
  })

  it('preserves prior false effective preference when upgrading an older DB without explicit blockRemoteImages', () => {
    const dir = makeTempDir()
    const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
    raw.exec('CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    raw
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?)')
      .run('app_settings', JSON.stringify({ theme: 'light' }))
    raw.close()

    const upgraded = openGlassmailDb(dir)
    expect(upgraded.getSettings().theme).toBe('light')
    expect(upgraded.getSettings().privacy.blockRemoteImages).toBe(false)

    // User can subsequently opt in to blockRemoteImages=true and keep it across restarts
    const current = upgraded.getSettings()
    upgraded.saveSettings({
      ...current,
      privacy: { ...current.privacy, blockRemoteImages: true }
    })
    upgraded.db.close()

    const reopened = openGlassmailDb(dir)
    expect(reopened.getSettings().privacy.blockRemoteImages).toBe(true)
  })

  it('returns cloned nested settings objects so mutating getSettings() does not mutate DEFAULT_SETTINGS', () => {
    const dir = makeTempDir()
    const db = openGlassmailDb(dir)
    const s = db.getSettings()
    s.privacy.trustedImageSenders.push('mutated@example.com')
    expect(DEFAULT_SETTINGS.privacy.trustedImageSenders).toEqual([])
    expect(db.getSettings().privacy.trustedImageSenders).toEqual([])
  })

  it('defaults accountSwitchBehavior to first-email and migrates legacy home default once', () => {
    expect(DEFAULT_SETTINGS.accountSwitchBehavior).toBe('first-email')

    const dir = makeTempDir()
    const raw = new DatabaseSync(join(dir, 'glassmail.sqlite'))
    raw.exec('CREATE TABLE kv_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);')
    raw
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?)')
      .run('app_settings', JSON.stringify({ theme: 'light', accountSwitchBehavior: 'home' }))
    raw.close()

    const upgraded = openGlassmailDb(dir)
    expect(upgraded.getSettings().accountSwitchBehavior).toBe('first-email')

    // Subsequent explicit user choice of Inbox Home is preserved across restarts
    upgraded.saveSettings({ ...upgraded.getSettings(), accountSwitchBehavior: 'home' })
    upgraded.db.close()

    const reopened = openGlassmailDb(dir)
    expect(reopened.getSettings().accountSwitchBehavior).toBe('home')
  })
})
