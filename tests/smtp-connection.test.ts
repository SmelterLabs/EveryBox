import dns from 'dns'
import { createServer, type AddressInfo, type Server } from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSmtpTransport } from '../src/main/mail/smtp'

// Answers just enough SMTP to accept or refuse a sign-in
function smtpServer(accept: boolean): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    socket.on('error', () => undefined)
    socket.write('220 test ESMTP\r\n')
    socket.on('data', (chunk) => {
      for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
        if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH/i.test(line)) socket.write(accept ? '235 ok\r\n' : '535 5.7.8 Authentication failed\r\n')
        else socket.write('221 bye\r\n')
      }
    })
  })
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => done({ server, port: (server.address() as AddressInfo).port }))
  )
}

let running: Server | null = null
afterEach(() => {
  vi.restoreAllMocks()
  running?.close()
})

async function verify(accept: boolean) {
  const { server, port } = await smtpServer(accept)
  running = server
  const transport = await createSmtpTransport(
    { email: 'pat@example.com', smtpHost: 'mail.example.invalid', smtpPort: port, smtpSecure: false },
    'secret'
  )
  // The test server speaks no TLS
  ;(transport as unknown as { transporter: { options: { requireTLS: boolean } } }).transporter.options.requireTLS = false
  return transport.verify().then(
    () => 'ok',
    (err: Error) => err.message
  )
}

describe('the outgoing mail server', () => {
  it('is found the way this computer finds names, not by asking a DNS server directly', async () => {
    const direct = vi.spyOn(dns, 'resolve4')
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void) =>
      options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) as never)
    expect(await verify(true)).toBe('ok')
    expect(lookup).toHaveBeenCalledWith('mail.example.invalid', expect.anything(), expect.anything())
    expect(direct).not.toHaveBeenCalled()
    expect(await verify(false)).toMatch(/Authentication failed/)
  })
})
