import { request } from 'http'

export interface PostAnswer {
  connected: boolean
  status: number
  body: string
}

/** What the phone's native `postJson` does, over Node: one request, no redirect followed, a time limit. */
export function nodePostJson(url: string, json: string, connectTimeoutMs: number, timeoutMs: number): Promise<PostAnswer> {
  return new Promise((resolve) => {
    let connected = false
    const finish = (status: number, body: string): void => {
      clearTimeout(connectTimer)
      clearTimeout(timer)
      req.destroy()
      resolve({ connected, status, body })
    }
    const req = request(url, { method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (body += chunk))
      res.on('end', () => finish(res.complete ? (res.statusCode ?? 0) : 0, res.complete ? body : ''))
      res.on('error', () => finish(0, ''))
    })
    const connectTimer = setTimeout(() => !connected && finish(0, ''), connectTimeoutMs)
    const timer = setTimeout(() => finish(0, ''), timeoutMs)
    req.on('socket', (socket) => socket.on('connect', () => (connected = true)))
    req.on('error', () => finish(0, ''))
    req.end(json)
  })
}
