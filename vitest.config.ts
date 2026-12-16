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
    testTimeout: 20_000
  }
})
