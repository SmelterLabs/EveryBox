import { availableParallelism } from 'os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'vitest-externalize-node-sqlite',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'node:sqlite') {
          return { id, external: true }
        }
        return undefined
      }
    }
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    // Tests that create a real database file take a few hundred ms locally but have run past the
    // 5 s default on a slow hosted Windows runner
    // and, now and then, for the better part of a minute on a busy disk. Tests of speed measure it themselves.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Many test files write real databases: more of them at once wait for the disk, take longer and time out
    maxWorkers: Math.max(1, Math.min(8, availableParallelism() - 1))
  }
})
