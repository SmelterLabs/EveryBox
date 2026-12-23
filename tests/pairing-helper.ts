import { randomBytes } from 'crypto'
import type { CompanionBridge } from '../src/main/companion/bridge'
import {
  agreePairing,
  newPairingKeys,
  openPairingAnswer,
  pairingCommitment,
  sealPairingAnswer,
  type PairingKeys
} from '../packages/shared/src/companion'

type Json = Record<string, unknown>
type Reply = { status: number; json: Json }

const random = (n: number): Uint8Array => new Uint8Array(randomBytes(n))

/** Pairs as the phone app does, with a person at the desktop who agrees. `call` sends one sealed request. */
export async function pairAsPhone(
  bridge: CompanionBridge,
  call: (device: { secret: string }, path: string, body: Json) => Promise<Reply>,
  secret: string,
  body: Json = {}
): Promise<Reply> {
  bridge.setPairingConfirmation(async () => true)
  const keys = newPairingKeys(random)
  const offer = await call({ secret }, '/pair/start', { ...body, commitment: pairingCommitment(keys.publicKey) })
  if (offer.status !== 200) return offer
  const agreed = agreePairing(keys.secretKey, keys.publicKey, String(offer.json.desktopKey), 'phone')!
  const reply = await call({ secret }, '/pair/confirm', { phoneKey: keys.publicKey })
  return reply.status === 200 ? { status: 200, json: openPairingAnswer(agreed.key, reply.json.answer) ?? {} } : reply
}

/** The desktop's side of a pairing, for a server a test writes itself. Returns the body of the next reply. */
export function answerAsDesktop(answer: Json): (request: { path: string; body: Json }) => Json {
  let keys: PairingKeys
  return ({ path, body }) => {
    if (path === '/pair/start') {
      keys = newPairingKeys(random)
      return { ok: true, desktopKey: keys.publicKey }
    }
    const agreed = agreePairing(keys.secretKey, String(body.phoneKey), keys.publicKey, 'desktop')!
    return { ok: true, answer: sealPairingAnswer(agreed.key, answer, random) }
  }
}
