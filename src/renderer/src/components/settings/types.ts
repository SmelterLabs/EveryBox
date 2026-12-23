import type { AppSettings, DiscoveredModel } from '../../../../shared/types'

export interface CompanionStatus {
  enabled: boolean
  running: boolean
  port: number
  hostName: string
  urls: string[]
  addresses: Array<{ url: string; label: string; kind: 'lan' | 'vpn'; interfaceName: string }>
  hasPairedToken: boolean
  devices?: Array<{ id: string; deviceName: string; pairedAt: number; lastSeenAt: number | null }>
  pairingLink: string | null
  pairingExpiresAt: number | null
  bindError?: string | null
  bindErrorCode?: string | null
  bindRetrying?: boolean
}

export type SettingsTabId =
  | 'accounts'
  | 'phone'
  | 'ai'
  | 'general'
  | 'themes'
  | 'shortcuts'
  | 'privacy'
  | 'snippets'
  | 'mcp'
  | 'updates'

export type UpdateAndSaveFn = (next: AppSettings) => Promise<boolean>
export type ShowToastFn = (message: string, undo?: () => Promise<void>, durationMs?: number) => void

export function formatModelLabel(m: DiscoveredModel): string {
  const parts = [m.id]
  if (m.isCloud) parts.push('Cloud')
  if (m.parameterSize) parts.push(m.parameterSize)
  if (m.sizeBytes && m.sizeBytes > 0) {
    const gb = m.sizeBytes / (1024 * 1024 * 1024)
    parts.push(`${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`)
  }
  return parts.join(' · ')
}
