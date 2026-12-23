import { readFileSync } from 'fs'
import { join } from 'path'
import { expect, it } from 'vitest'

// npm leaves checksums out when it rewrites the file around an existing node_modules folder. Without them an
// install takes whatever the registry sends.
it('package-lock.json pins the checksum of every package from the registry', () => {
  const { packages } = JSON.parse(readFileSync(join(__dirname, '../package-lock.json'), 'utf8')) as {
    packages: Record<string, { link?: boolean; integrity?: string }>
  }
  const unpinned = Object.entries(packages)
    .filter(([path, p]) => path.includes('node_modules/') && !p.link && !p.integrity)
    .map(([path]) => path)
  expect(unpinned).toEqual([])
})
