/**
 * Glassmail for Windows — Built-in Local MCP Server (stdio JSON-RPC 2.0)
 *
 * Opens the mail database read-only and never migrates it; the tools live in ./tools.
 */
import { createInterface } from 'readline'
import { join } from 'path'
import { homedir } from 'os'
import { GlassmailDB } from '../db/database'
import { TOOLS, handleToolCall } from './tools'

const userDataDir =
  process.env.EVERYBOX_DATA_DIR ||
  process.env.GLASSMAIL_DATA_DIR ||
  join(
    process.platform === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'everybox'
  )

const db = new GlassmailDB(userDataDir, { readOnly: true })

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

function respond(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

rl.on('line', (rawLine) => {
  const line = rawLine.replace(/^\uFEFF/, '')
  if (!line.trim()) return
  try {
    const req = JSON.parse(line) as JsonRpcRequest
    if (req.method === 'initialize') {
      respond(req.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'everybox-windows', version: '1.0.0' }
      })
    } else if (req.method === 'tools/list') {
      respond(req.id, { tools: TOOLS })
    } else if (req.method === 'tools/call') {
      const name = String(req.params?.name || '')
      const args = (req.params?.arguments as Record<string, unknown>) || {}
      const output = handleToolCall(db, name, args)
      respond(req.id, {
        content: [{ type: 'text', text: JSON.stringify(output, null, 2) }]
      })
    } else if (req.id !== undefined) {
      respond(req.id, {})
    }
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' }
      }) + '\n'
    )
  }
})
