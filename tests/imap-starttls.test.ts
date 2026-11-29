import { createServer, type AddressInfo, type Server } from 'net'
import { afterEach, describe, expect, it } from 'vitest'
import { testImapConnection } from '../src/main/mail/imap-sync'

// A plain-text IMAP server that never offers STARTTLS, standing in for a network attacker who strips it.
// It records every command it receives so the test can check whether the password was sent.
let server: Server | undefined
const received: string[] = []

function startPlainServer(host: string): Promise<number> {
  received.length = 0
  server = createServer((socket) => {
    socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let end = buffer.indexOf('\r\n')
      while (end >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        received.push(line)
        const [tag, command = ''] = line.split(' ')
        if (command.toUpperCase() === 'CAPABILITY') socket.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n')
        if (command.toUpperCase() === 'LOGOUT') socket.write('* BYE\r\n')
        socket.write(`${tag} OK done\r\n`)
        end = buffer.indexOf('\r\n')
      }
    })
    socket.on('error', () => {})
  })
  return new Promise((resolve) => server!.listen(0, host, () => resolve((server!.address() as AddressInfo).port)))
}

afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
  server = undefined
})

describe('IMAP without implicit TLS', () => {
  it('refuses to log in to a remote server that does not offer STARTTLS', async () => {
    // 127.0.0.2 reaches this machine but is not one of the loopback names the app exempts, so it is treated as remote
    const port = await startPlainServer('127.0.0.2')
    const result = await testImapConnection({ host: '127.0.0.2', port, secure: false, user: 'me', pass: 'not-a-secret' })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/STARTTLS/)
    expect(received.some((line) => /LOGIN|AUTHENTICATE/i.test(line))).toBe(false)
  })

  it('still connects to a local bridge on loopback', async () => {
    const port = await startPlainServer('127.0.0.1')
    const result = await testImapConnection({ host: '127.0.0.1', port, secure: false, user: 'me', pass: 'not-a-secret' })
    expect(result).toEqual({ ok: true })
    expect(received.some((line) => /LOGIN|AUTHENTICATE/i.test(line))).toBe(true)
  })
})
