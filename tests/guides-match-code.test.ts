import { readFileSync } from 'fs'
import { resolve } from 'path'
import { describe, expect, it } from 'vitest'
import { MEDIUM_LAYOUT_MIN_WIDTH, WIDE_LAYOUT_MIN_WIDTH } from '../apps/mobile/src/data/folderLogic'
import { COMPOSER_SNIPPET_SHORTCUT } from '../src/renderer/src/utils/shortcuts'

const read = (path: string): string => readFileSync(resolve(__dirname, '..', path), 'utf8')
const lines = (path: string, about: RegExp): string[] => read(path).split(/\r?\n/).filter((line) => about.test(line))

describe('numbers and keys the guides repeat from the code', () => {
  it.each(['USER-GUIDE.md', 'README.md', 'FEATURE-MAP.md'])('%s names the shortcut that inserts a snippet', (guide) => {
    const keys = `\`${COMPOSER_SNIPPET_SHORTCUT.replace('Mod', 'Ctrl')}\``
    const about = lines(guide, /snippet.*`[^`]*\+S`|`[^`]*\+S`.*snippet/i)
    expect(about.length).toBeGreaterThan(0)
    for (const line of about) expect(line).toContain(keys)
  })

  it.each(['USER-GUIDE.md', 'README.md'])('%s offers no single key for Triage, as there is none', (guide) => {
    expect(lines(guide, /triage/i).filter((line) => line.includes('`T`'))).toEqual([])
  })

  it('the guides say how often the open phone app checks for mail', () => {
    const seconds = Number(/OPEN_APP_CHECK_MS = (\d+)_000/.exec(read('apps/mobile/app/_layout.tsx'))![1])
    expect(lines('USER-GUIDE.md', /While the app is open/)[0]).toContain(`every ${seconds} seconds`)
    expect(lines('TECHNICAL-GUIDE.md', /one mail check, started three ways/)[0]).toContain(`every ${seconds} seconds`)
  })

  it.each(['DESIGN.md', 'docs/mobile/ANDROID-DESIGN-SPEC.md'])('%s gives the widths at which the phone layout changes', (guide) => {
    const about = lines(guide, /\*\*(?:Compact|Medium|Expanded|Wide) \(|Compact phones|Foldables \/ Tablets/).join('\n')
    expect(about).toContain(`${MEDIUM_LAYOUT_MIN_WIDTH}`)
    expect(about).toContain(`${WIDE_LAYOUT_MIN_WIDTH}`)
    expect(about).not.toMatch(/\b(?:600|839|840)dp/)
  })
})
