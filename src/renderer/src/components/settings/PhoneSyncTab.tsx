import { regionLocale } from '../../../../shared/region'
import React, { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Copy, QrCode } from 'lucide-react'
import QRCode from 'qrcode'
import type { CompanionStatus, ShowToastFn } from './types'

interface PhoneSyncTabProps {
  companionStatus: CompanionStatus | null
  setCompanionStatus: React.Dispatch<React.SetStateAction<CompanionStatus | null>>
  refreshCompanionStatus: () => Promise<void>
  showToast: ShowToastFn
}

export const PhoneSyncTab: React.FC<PhoneSyncTabProps> = ({
  companionStatus,
  setCompanionStatus,
  refreshCompanionStatus,
  showToast
}) => {
  const [companionQrDataUrl, setCompanionQrDataUrl] = useState<string | null>(null)
  const [showManualCompanion, setShowManualCompanion] = useState(false)

  useEffect(() => {
    let cancelled = false
    const pairUri = companionStatus?.pairingLink
    if (!companionStatus?.enabled || !pairUri || companionStatus.urls.length === 0) {
      setCompanionQrDataUrl(null)
      return
    }
    void QRCode.toDataURL(pairUri, {
      width: 220,
      margin: 2,
      color: { dark: '#11151d', light: '#ffffff' }
    })
      .then((dataUrl) => {
        if (!cancelled) setCompanionQrDataUrl(dataUrl)
      })
      .catch(() => {
        if (!cancelled) setCompanionQrDataUrl(null)
      })
    return () => {
      cancelled = true
    }
  }, [companionStatus?.enabled, companionStatus?.pairingLink, companionStatus?.urls])

  return (
    <div className="space-y-5">
      <div
        className="space-y-4 rounded-xl border p-4"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[13.5px] font-semibold">Sync with EveryBox Mobile</div>
            <div className="mt-0.5 text-[12px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              Best for Classic Outlook or IT-restricted accounts you can&apos;t sign into directly on your phone.
              Paired accounts sync from this Desktop app while it&apos;s running — automatically on your Wi-Fi
              (staying readable offline away from home), or anywhere if both devices share a private VPN like
              Tailscale. For accounts you can sign into directly on mobile (Gmail, IMAP, Microsoft 365), direct login
              syncs anywhere even when your PC is off. Everything sent between the two is encrypted with a key only
              phones you pair receive.
            </div>
          </div>
          <button
            type="button"
            onClick={async () => {
              const next = !(companionStatus?.enabled ?? false)
              const st = await window.glassmail.setCompanionEnabled(next)
              setCompanionStatus(st)
              if (st.enabled !== next) return
              showToast(next ? 'Phone Sync enabled' : 'Phone Sync turned off')
            }}
            className="shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-semibold"
            style={{
              background: companionStatus?.enabled ? 'var(--accent-btn)' : 'var(--bg-main)',
              color: companionStatus?.enabled ? '#ffffff' : 'var(--text-primary)',
              border: '1px solid var(--border-strong)'
            }}
          >
            {companionStatus?.enabled ? 'Enabled' : 'Enable'}
          </button>
        </div>

        {companionStatus?.enabled && (
          <div className="space-y-4 pt-1">
            <div
              className="flex flex-wrap items-center justify-between gap-2 text-[12px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <div>
                Status:{' '}
                <span
                  className="font-semibold"
                  style={{
                    color:
                      companionStatus.bindError && !companionStatus.running
                        ? 'var(--danger)'
                        : 'var(--text-primary)'
                  }}
                >
                  {companionStatus.running
                    ? 'Ready to pair'
                    : companionStatus.bindError
                      ? companionStatus.bindRetrying
                        ? 'Port in use (retrying…)'
                        : 'Port unavailable'
                      : 'Starting…'}
                </span>
                {companionStatus.hasPairedToken
                  ? ` · ${companionStatus.devices?.length || 1} paired ${(companionStatus.devices?.length || 1) === 1 ? 'device' : 'devices'}`
                  : ''}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={async () => {
                    await window.glassmail.generateCompanionPairingCode()
                    await refreshCompanionStatus()
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold"
                  style={{ background: 'var(--accent-btn)', color: '#ffffff' }}
                >
                  <QrCode size={13} />
                  {companionStatus.pairingLink ? 'New QR Code' : 'Pair a Phone'}
                </button>
                {companionStatus.hasPairedToken && (
                  <button
                    type="button"
                    onClick={async () => {
                      const st = await window.glassmail.revokeCompanionTokens()
                      setCompanionStatus(st)
                      showToast('Revoked all paired phones')
                    }}
                    className="cursor-pointer rounded-lg border px-3 py-1.5 text-[12px] font-semibold"
                    style={{
                      background: 'transparent',
                      borderColor: 'var(--danger)',
                      color: 'var(--danger)'
                    }}
                  >
                    Unpair All
                  </button>
                )}
              </div>
            </div>

            {companionStatus.bindError && !companionStatus.running && (
              <div
                className="rounded-lg border px-3 py-2.5 text-[12px] leading-relaxed"
                style={{
                  background: 'var(--danger-soft)',
                  borderColor: 'var(--danger)',
                  color: 'var(--danger)'
                }}
              >
                {companionStatus.bindError}
              </div>
            )}

            {companionStatus.devices && companionStatus.devices.length > 0 && (
              <div className="space-y-1.5">
                <div
                  className="text-[11px] font-semibold uppercase tracking-wide"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Paired Devices
                </div>
                <div className="space-y-1.5">
                  {companionStatus.devices.map((dev) => (
                    <div
                      key={dev.id}
                      className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
                      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
                          {dev.deviceName}
                        </div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          Paired {new Date(dev.pairedAt).toLocaleDateString(regionLocale())}
                          {dev.lastSeenAt
                            ? ` · Last seen ${new Date(dev.lastSeenAt).toLocaleString(regionLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
                            : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          const st = await window.glassmail.revokeCompanionDevice(dev.id)
                          setCompanionStatus(st)
                          showToast(`Unpaired ${dev.deviceName}`)
                        }}
                        className="shrink-0 cursor-pointer rounded-md border px-2.5 py-1 text-[11px] font-semibold"
                        style={{
                          background: 'transparent',
                          borderColor: 'var(--danger)',
                          color: 'var(--danger)'
                        }}
                      >
                        Unpair
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {companionStatus.pairingLink && companionQrDataUrl && (
              <div
                className="flex flex-col items-center gap-5 rounded-xl border p-4 sm:flex-row"
                style={{ background: 'var(--bg-main)', borderColor: 'var(--accent)' }}
              >
                <div className="shrink-0 rounded-xl bg-white p-2.5 shadow-sm">
                  <img
                    src={companionQrDataUrl}
                    alt="Scan with your phone to pair with EveryBox Desktop"
                    className="block h-[176px] w-[176px]"
                  />
                </div>
                <div className="space-y-2 text-center sm:text-left">
                  <div className="text-[13.5px] font-semibold">Scan with your phone</div>
                  <ol className="space-y-1 text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    <li>1. Open your phone&apos;s Camera and point it at this QR code.</li>
                    <li>
                      2. Tap the <strong>EveryBox</strong> link, check the address it shows and tap Pair with Desktop.
                    </li>
                    <li>3. Compare the code on your phone with the one this computer shows, and confirm it here.</li>
                    <li>4. On the phone, pick which accounts to mirror (new ones are selected).</li>
                  </ol>
                  <div className="pt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Code expires in 5 minutes · Carries your local Wi-Fi
                    {companionStatus.addresses.some((a) => a.kind === 'vpn') ? ' + VPN' : ''} address automatically.
                  </div>
                </div>
              </div>
            )}

            {/* Collapsible manual setup for users who prefer typing */}
            <div className="border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
              <button
                type="button"
                onClick={() => setShowManualCompanion((v) => !v)}
                className="flex cursor-pointer items-center gap-1.5 text-[12px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                {showManualCompanion ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                Manual setup (paste the pairing link on your phone)
              </button>

              {showManualCompanion && (
                <div className="mt-3 space-y-3">
                  {companionStatus.addresses.length > 0 && (
                    <div className="space-y-1.5">
                      <div
                        className="text-[11px] font-semibold uppercase tracking-wide"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        Desktop Address
                      </div>
                      <div className="space-y-1.5">
                        {companionStatus.addresses.map((addr) => (
                          <div
                            key={addr.url}
                            className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
                            style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                          >
                            <div className="min-w-0">
                              <div className="text-[11.5px] font-semibold">{addr.label}</div>
                              <div
                                className="truncate font-mono text-[12px]"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {addr.url}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                void window.glassmail.copyText(addr.url, 'Copied Desktop address')
                                showToast(`Copied ${addr.url}`)
                              }}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-medium"
                              style={{
                                background: 'var(--bg-elevated)',
                                borderColor: 'var(--border-strong)',
                                color: 'var(--text-primary)'
                              }}
                            >
                              <Copy size={11} />
                              Copy
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {companionStatus.pairingLink && (
                    <div
                      className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2"
                      style={{ background: 'var(--bg-main)', borderColor: 'var(--border-subtle)' }}
                    >
                      <div className="min-w-0">
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          One-time pairing link (valid 5 min) · paste it into EveryBox on your phone
                        </div>
                        <div className="truncate font-mono text-[12px]" style={{ color: 'var(--accent-text)' }}>
                          {companionStatus.pairingLink}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          void window.glassmail.copyText(companionStatus.pairingLink!, 'Copied pairing link')
                          showToast('Copied pairing link')
                        }}
                        className="cursor-pointer rounded-md px-2.5 py-1 text-[12px] font-semibold"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
                      >
                        Copy
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
