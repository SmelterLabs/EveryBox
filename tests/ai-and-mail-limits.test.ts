import { describe, expect, it } from 'vitest'
import type { AISettings } from '../src/shared/types'
import { completeAI, UnattendedAINotAllowedError } from '../src/main/ai/provider'
import { DEFAULT_DECISION_ENDPOINTS } from '../src/main/ai/decisions'
import { extractSignInCode } from '../src/main/mail/classifier'

const noSecrets = { get: () => undefined }

describe('agent CLI providers', () => {
  // These must throw before any process is started, so nothing here launches a CLI.
  it.each(['codex-cli', 'antigravity-cli'])('%s is refused for mail nobody asked about', async (provider) => {
    const settings = { provider } as AISettings
    await expect(
      completeAI({ system: 's', prompt: 'p', priority: 'background' }, settings, noSecrets)
    ).rejects.toBeInstanceOf(UnattendedAINotAllowedError)
  })
})

describe('decision AI endpoints', () => {
  it('are fixed https addresses', () => {
    for (const url of Object.values(DEFAULT_DECISION_ENDPOINTS)) {
      expect(new URL(url).protocol).toBe('https:')
    }
  })
})

describe('extractSignInCode', () => {
  it('still finds an ordinary sign-in code', () => {
    expect(extractSignInCode('Your verification code', 'Your verification code is 481207')).toBe('481 207')
  })

  it('stays fast on a very long hostile subject', () => {
    const subject = `2fa ${'[#'.repeat(30_000)}`
    const started = performance.now()
    extractSignInCode(subject, 'Your verification code is 481207')
    expect(performance.now() - started).toBeLessThan(250)
  })
})
