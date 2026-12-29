// Phone Sync wire protocol, shared by EveryBox Desktop (the bridge) and EveryBox Mobile.
//
// The carrier is plain HTTP on the local network, so every request and reply body is sealed
// with XChaCha20-Poly1305 under a key only the two ends hold:
// - pairing: a fresh random secret the desktop shows only inside the pairing QR code / link;
// - afterwards: a per-device key the desktop hands out once the person has confirmed the pairing.
// Another app on the phone can catch the link, so holding its secret is not enough to pair. The two
// ends also agree on a key of their own (X25519) and each shows a short code made from it. The phone
// commits to its public key before it sees the desktop's, so nobody in between can search for keys that
// give both ends the same code.
// A request names its device id in the clear and carries the route, payload and a timestamp
// inside the envelope; its random nonce doubles as the replay guard. A reply is sealed under
// the same key and bound to the request nonce, so a recorded reply cannot answer another request.
// Pure TypeScript: no Node or React Native imports, randomness is passed in.
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { x25519 } from '@noble/curves/ed25519'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'

export type RandomBytes = (length: number) => Uint8Array

/** Unpadded RFC 4648 base64url encoder for sealed wire envelopes. */
export type Base64UrlEncoder = (bytes: Uint8Array) => string

export interface CompanionSealOptions {
  /** Optional caller-supplied native base64url encoder on desktop. Defaults to pure-JS `toBase64Url`. */
  encodeBase64Url?: Base64UrlEncoder
}

/** What travels on the wire: `d` is the device id (absent while pairing), `n` the nonce, `c` the sealed body. */
export interface CompanionEnvelope {
  d?: string
  n: string
  c: string
}

export interface CompanionRequest {
  deviceId: string | undefined
  nonce: string
  /** The key the request was sealed with; the reply must be sealed with it too. */
  secret: string
  path: string
  body: Record<string, unknown>
  /** When the phone sealed it (its clock, within the slack of ours) */
  ts: number
}

export interface CompanionReply {
  status: number
  body: Record<string, unknown>
}

/** How far a request's timestamp may be from the desktop clock; also how long nonces are remembered. */
export const COMPANION_CLOCK_SLACK_MS = 5 * 60_000

/** Raised cap on raw knownMessageIds accepted by /sync (backwards compatible with older clients). */
export const COMPANION_MAX_KNOWN_MESSAGE_IDS = 10_000
/** Cap on compact 64-bit message-ID hashes sent in /sync so large mailboxes avoid re-downloading bodies. */
export const COMPANION_MAX_KNOWN_MESSAGE_HASHES = 25_000

/**
 * Deterministic 64-bit hash (two independent 32-bit FNV-1a/Murmur-mixed lanes) encoded as 16 lowercase
 * hex characters. Pure TypeScript with no Node or RN dependencies so desktop and mobile produce identical keys.
 */
export function hashCompanionMessageId(id: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < id.length; i++) {
    const ch = id.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01000193)
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b)
  h1 = Math.imul(h1 ^ (h1 >>> 13), 0xc2b2ae35)
  h1 = (h1 ^ (h1 >>> 16)) >>> 0
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0xc2b2ae35)
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0x27d4eb2f)
  h2 = (h2 ^ (h2 >>> 16)) >>> 0
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

const PAIRING_LINK_PREFIX = 'everybox://pair-desktop?'

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64_DEC = new Int8Array(128).fill(-1)
for (let i = 0; i < B64.length; i++) B64_DEC[B64.charCodeAt(i)] = i

export function toBase64Url(bytes: Uint8Array): string {
  const chunks: string[] = []
  let chunk = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    chunk += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
    if (i + 1 < bytes.length) chunk += B64[(n >> 6) & 63]
    if (i + 2 < bytes.length) chunk += B64[n & 63]
    if (chunk.length >= 4096) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  if (chunk) chunks.push(chunk)
  return chunks.join('')
}

export function fromBase64Url(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let bits = 0
  let value = 0
  let o = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const digit = code < 128 ? B64_DEC[code] : -1
    if (digit < 0) return null
    value = (value << 6) | digit
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (value >> bits) & 255
    }
  }
  return out
}

// JSON with every non-ASCII character written as \uXXXX, so one byte per character on the wire
// and no UTF-8 codec is needed (React Native's Hermes has no TextDecoder).
function jsonBytes(value: unknown): Uint8Array {
  const ascii = JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
  const bytes = new Uint8Array(ascii.length)
  for (let i = 0; i < ascii.length; i++) bytes[i] = ascii.charCodeAt(i)
  return bytes
}

function bytesJson(bytes: Uint8Array): unknown {
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return JSON.parse(text)
}

// Requests and replies use different keys, so a request can never be reflected back as a reply
function directionKey(secret: string, direction: 'request' | 'reply'): Uint8Array {
  const ikm = fromBase64Url(secret)
  if (!ikm || ikm.length < 16) throw new Error('Phone Sync key is not valid. Pair the phone again.')
  return hkdf(sha256, ikm, undefined, `everybox-companion/${direction}`, 32)
}

function seal(
  secret: string,
  direction: 'request' | 'reply',
  aad: string,
  value: unknown,
  random: RandomBytes,
  options?: CompanionSealOptions
): { n: string; c: string } {
  const key = directionKey(secret, direction)
  const nonce = random(24)
  const sealed = xchacha20poly1305(key, nonce, jsonBytes(aad)).encrypt(jsonBytes(value))
  const encode = options?.encodeBase64Url ?? toBase64Url
  return { n: encode(nonce), c: encode(sealed) }
}

function open(secret: string, direction: 'request' | 'reply', aad: string, nonce: string, sealed: string): unknown {
  const key = directionKey(secret, direction)
  const n = fromBase64Url(nonce)
  const c = fromBase64Url(sealed)
  if (!n || n.length !== 24 || !c) return undefined
  try {
    return bytesJson(xchacha20poly1305(key, n, jsonBytes(aad)).decrypt(c))
  } catch {
    // Wrong key, tampered bytes or a reply from something that is not the paired desktop
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sealCompanionRequest(
  secret: string,
  deviceId: string | undefined,
  path: string,
  body: Record<string, unknown>,
  now: number,
  random: RandomBytes,
  options?: CompanionSealOptions
): CompanionEnvelope {
  const sealed = seal(secret, 'request', `request:${deviceId ?? 'pair'}`, { path, body, ts: now }, random, options)
  return deviceId === undefined ? sealed : { d: deviceId, ...sealed }
}

/**
 * Opens a request as it arrives from the network. `secretFor` names the key for the device id in
 * the clear (undefined = a pairing request). Returns null for anything that is not a well-formed
 * envelope, does not open under that key, or carries a timestamp outside the clock slack.
 */
export function openCompanionRequest(
  raw: unknown,
  secretFor: (deviceId: string | undefined) => string | null | undefined,
  now: number
): CompanionRequest | null {
  if (!isRecord(raw) || typeof raw.n !== 'string' || typeof raw.c !== 'string') return null
  if (raw.d !== undefined && typeof raw.d !== 'string') return null
  const deviceId = raw.d
  const secret = secretFor(deviceId)
  if (!secret) return null
  const inner = open(secret, 'request', `request:${deviceId ?? 'pair'}`, raw.n, raw.c)
  if (!isRecord(inner) || typeof inner.path !== 'string' || typeof inner.ts !== 'number') return null
  if (Math.abs(now - inner.ts) > COMPANION_CLOCK_SLACK_MS) return null
  return { deviceId, nonce: raw.n, secret, path: inner.path, body: isRecord(inner.body) ? inner.body : {}, ts: inner.ts }
}

export function sealCompanionReply(
  secret: string,
  requestNonce: string,
  reply: CompanionReply,
  random: RandomBytes,
  options?: CompanionSealOptions
): CompanionEnvelope {
  return seal(secret, 'reply', `reply:${requestNonce}`, reply, random, options)
}

/** Opens a reply to the request sealed with `requestNonce`; null when it is not from the key holder. */
export function openCompanionReply(secret: string, requestNonce: string, raw: unknown): CompanionReply | null {
  if (!isRecord(raw) || typeof raw.n !== 'string' || typeof raw.c !== 'string') return null
  const inner = open(secret, 'reply', `reply:${requestNonce}`, raw.n, raw.c)
  if (!isRecord(inner) || typeof inner.status !== 'number' || !isRecord(inner.body)) return null
  return { status: inner.status, body: inner.body }
}

export interface PairingKeys {
  secretKey: string
  publicKey: string
}

export function newPairingKeys(random: RandomBytes): PairingKeys {
  const secretKey = random(32)
  return { secretKey: toBase64Url(secretKey), publicKey: toBase64Url(x25519.getPublicKey(secretKey)) }
}

/** What the phone sends first: it fixes the phone's public key without showing it. */
export function pairingCommitment(phoneKey: string): string {
  return toBase64Url(sha256(jsonBytes(`everybox-companion/pairing-commitment/${phoneKey}`)))
}

/**
 * The key both ends hold after exchanging public keys, and the code each shows to the person. Null when
 * the other side's key is not usable.
 */
export function agreePairing(ownSecretKey: string, phoneKey: string, desktopKey: string, side: 'phone' | 'desktop'): { key: string; code: string } | null {
  const own = fromBase64Url(ownSecretKey)
  const other = fromBase64Url(side === 'phone' ? desktopKey : phoneKey)
  if (!own || other?.length !== 32) return null
  let shared: Uint8Array
  try {
    shared = x25519.getSharedSecret(own, other)
  } catch {
    return null
  }
  const derive = (use: string, length: number) => hkdf(sha256, shared, undefined, `everybox-companion/pairing-${use}/${phoneKey}/${desktopKey}`, length)
  const digits = String(derive('code', 6).reduce((n, byte) => n * 256 + byte, 0) % 1_000_000).padStart(6, '0')
  return { key: toBase64Url(derive('key', 32)), code: `${digits.slice(0, 3)} ${digits.slice(3)}` }
}

// The pairing answer is sealed once more under the agreed key, so the link's secret alone does not open it
const PAIRING_ANSWER = 'pairing-answer'

export function sealPairingAnswer(
  key: string,
  body: Record<string, unknown>,
  random: RandomBytes,
  options?: CompanionSealOptions
): CompanionEnvelope {
  return sealCompanionReply(key, PAIRING_ANSWER, { status: 200, body }, random, options)
}

export function openPairingAnswer(key: string, raw: unknown): Record<string, unknown> | null {
  return openCompanionReply(key, PAIRING_ANSWER, raw)?.body ?? null
}

export function buildPairingLink(urls: string[], secret: string): string {
  return `${PAIRING_LINK_PREFIX}u=${encodeURIComponent(urls.join(','))}&s=${encodeURIComponent(secret)}`
}

const BRIDGE_ADDRESS_ERROR =
  'EveryBox only pairs with a desktop on your own network: a private address such as 192.168.x.x or 10.x.x.x, a Tailscale address (100.64.x.x to 100.127.x.x or a .ts.net name), or this device.'

/**
 * Reads a pairing link (the text the desktop's QR code holds). Every bridge address must be plain
 * http to a private-range, CGNAT (100.64.0.0/10) or loopback IPv4 address, `localhost`, or a
 * `.ts.net` name; the secret must carry at least 128 bits.
 */
export function parsePairingLink(link: string): { ok: true; urls: string[]; secret: string } | { ok: false; error: string } {
  const text = link.trim()
  if (text.slice(0, PAIRING_LINK_PREFIX.length).toLowerCase() !== PAIRING_LINK_PREFIX) {
    return { ok: false, error: 'Paste the whole pairing link from EveryBox Desktop › Settings › Phone Sync. It starts with everybox://pair-desktop' }
  }
  const params = new Map<string, string>()
  for (const part of text.slice(PAIRING_LINK_PREFIX.length).split('&')) {
    const eq = part.indexOf('=')
    const value = eq < 0 ? '' : part.slice(eq + 1)
    // Only ASCII escapes are valid here, which also keeps decodeURIComponent from throwing
    if (/%(?![0-7][0-9a-f])/i.test(value)) return { ok: false, error: 'This pairing link is damaged. Copy it again from EveryBox Desktop.' }
    params.set(eq < 0 ? part : part.slice(0, eq), decodeURIComponent(value))
  }
  const secret = params.get('s') ?? ''
  if (!/^[A-Za-z0-9_-]{22,}$/.test(secret)) {
    return { ok: false, error: 'This pairing link is incomplete. Make a new QR code in EveryBox Desktop and copy its link again.' }
  }
  const urls = Array.from(new Set((params.get('u') ?? '').split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean)))
  if (urls.length === 0) return { ok: false, error: BRIDGE_ADDRESS_ERROR }
  for (const url of urls) {
    const m = /^http:\/\/([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(url)
    const host = m ? m[1].toLowerCase() : ''
    const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number)
    const allowed = ip
      ? ip.every((n) => n <= 255) &&
        (ip[0] === 10 ||
          ip[0] === 127 ||
          (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) ||
          (ip[0] === 192 && ip[1] === 168) ||
          (ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127))
      : host === 'localhost' || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(host)
    if (!allowed) return { ok: false, error: `${BRIDGE_ADDRESS_ERROR} Refused: ${url}` }
  }
  return { ok: true, urls, secret }
}
