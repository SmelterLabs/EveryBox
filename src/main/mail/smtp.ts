import { connect } from 'net'
import type nodemailerNs from 'nodemailer'
import type { Account } from '../../shared/types'
import { connectionFailureMessage } from '../security/guards'
import type { SecretStore } from '../security/secrets'

let cachedNodemailer: typeof nodemailerNs | null = null

export async function getNodemailer(): Promise<typeof nodemailerNs> {
  if (!cachedNodemailer) {
    const mod = await import('nodemailer')
    cachedNodemailer = mod.default ?? (mod as unknown as typeof nodemailerNs)
  }
  return cachedNodemailer
}

const CONNECT_TIMEOUT_MS = 20_000

export type SmtpServer = Pick<Account, 'email' | 'smtpHost' | 'smtpPort' | 'smtpSecure' | 'smtpSeparateAuth' | 'smtpUsername'>

export function smtpPassword(account: Account, secrets: SecretStore): string | null {
  return (account.smtpSeparateAuth && secrets.get(`smtp_pass:${account.id}`)) || secrets.get(`imap_pass:${account.id}`)
}

/** A connection to the account's outgoing server. */
export async function createSmtpTransport(server: SmtpServer, pass: string, logger?: object) {
  const nodemailer = await getNodemailer()
  const implicitTls = server.smtpSecure !== false
  return nodemailer.createTransport({
    host: server.smtpHost,
    port: server.smtpPort || 465,
    secure: implicitTls,
    requireTLS: !implicitTls,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    disableUrlAccess: true,
    disableFileAccess: true,
    ...(logger ? { logger, transactionLog: true } : {}),
    auth: {
      user: (server.smtpSeparateAuth && server.smtpUsername) || server.email,
      pass
    },
    // The mail library asks a DNS server itself, which misses names that only this computer or its VPN
    // knows. Connecting here looks the name up the way the incoming server's is.
    getSocket: (
      options: { host?: string; port?: number | string },
      callback: (err: Error | null, socket?: { connection: ReturnType<typeof connect> }) => void
    ) => {
      let socket: ReturnType<typeof connect>
      try {
        socket = connect({ host: options.host!, port: Number(options.port) })
      } catch (err) {
        // Thrown, not reported, for a port that cannot exist
        return callback(err as Error)
      }
      const fail = (err: Error): void => {
        socket.destroy()
        callback(err)
      }
      socket.setTimeout(CONNECT_TIMEOUT_MS, () => fail(new Error('Connection timeout')))
      socket.once('error', fail)
      socket.once('connect', () => {
        socket.setTimeout(0)
        socket.removeAllListeners('timeout')
        socket.removeListener('error', fail)
        callback(null, { connection: socket })
      })
    }
  } as Parameters<typeof nodemailer.createTransport>[0])
}

/** Verifies outgoing SMTP connectivity and credentials with a bounded timeout. */
export async function verifySmtpConnection(
  server: SmtpServer,
  pass: string,
  imapHostForError = '',
  timeoutMs = 30_000
): Promise<{ ok: true } | { ok: false; error: string }> {
  const transport = await createSmtpTransport(server, pass)
  let timer: ReturnType<typeof setTimeout> | undefined
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Connection timeout')), timeoutMs)
  })
  try {
    await Promise.race([transport.verify(), tooSlow])
    return { ok: true }
  } catch (err) {
    const e = err as Error & { code?: string }
    return { ok: false, error: connectionFailureMessage(e?.message || e?.code, imapHostForError, server.smtpHost) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    transport.close()
  }
}
