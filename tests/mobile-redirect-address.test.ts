import { describe, expect, it, vi } from 'vitest'

const asked: Array<{ clientId: string; redirectUri: string }> = []
vi.mock('expo-auth-session', () => ({
  makeRedirectUri: ({ scheme, path }: { scheme: string; path: string }) => `${scheme}://${path}`,
  ResponseType: { Code: 'code' },
  AuthRequest: class {
    constructor(config: { clientId: string; redirectUri: string }) {
      asked.push(config)
    }
    promptAsync = async () => ({ type: 'cancel' })
  }
}))
vi.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: () => undefined }))
vi.mock('../apps/mobile/modules/everybox-mail-native/src', () => ({}))

const { oauthRedirectUri, signInWithGooglePkce, signInWithMicrosoftPkce } = await import('../apps/mobile/src/sync/oauthClients')

describe('the redirect address shown before signing in', () => {
  it.each([
    ['gmail', ' 123-abc.apps.googleusercontent.com ', 'com.googleusercontent.apps.123-abc:/oauth2redirect/google'],
    ['gmail', 'custom-id', 'everybox://oauthredirect'],
    ['microsoft', '00000000-0000-0000-0000-000000000000', 'everybox://oauthredirect']
  ] as const)('is the one %s sign-in uses for client id "%s"', async (provider, clientId, address) => {
    await expect((provider === 'gmail' ? signInWithGooglePkce : signInWithMicrosoftPkce)(clientId)).rejects.toThrow(/cancelled/)
    expect(asked.at(-1)?.redirectUri).toBe(address)
    expect(oauthRedirectUri(provider, clientId)).toBe(address)
  })

  it('is not known for Google before there is a client id', () => {
    expect(oauthRedirectUri('gmail', '  ')).toBeNull()
  })
})
