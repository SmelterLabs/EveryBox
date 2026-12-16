import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ImageOff, Moon, Sun } from 'lucide-react'
import type { Message } from '../../../shared/types'
import { useAppStore } from '../store/useAppStore'
import {
  detectDesignedMarketingEmailHtml,
  isDarkTheme,
  normalizeEmailDarkMode,
  resolveDarkModePalette,
  rgbToCss
} from '../utils/emailDarkMode'
import {
  formatLinkPreviewTitle,
  hasUrlUserInfo,
  linkifyElement,
  normalizeAnchorHttpHref
} from '../utils/linkify'
import { collapseQuotedReplies } from '../utils/quoteCollapse'
import { sanitizeEmailHtml } from '../utils/sanitizeHtml'

function normalizeLegacyColorAttr(raw: string): string {
  const trimmed = raw.trim()
  if (/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(trimmed)) return `#${trimmed}`
  return trimmed
}

function applyBodyAttrsToRoot(emailRoot: HTMLElement, bodyAttrs: Record<string, string>): void {
  if (bodyAttrs.class) {
    for (const cls of bodyAttrs.class.split(/\s+/)) {
      if (cls) emailRoot.classList.add(cls)
    }
  }
  if (bodyAttrs.id) emailRoot.id = bodyAttrs.id
  if (bodyAttrs.dir) emailRoot.setAttribute('dir', bodyAttrs.dir)
  if (bodyAttrs.lang) emailRoot.setAttribute('lang', bodyAttrs.lang)
  if (bodyAttrs.style) emailRoot.setAttribute('style', bodyAttrs.style)
  if (bodyAttrs.bgcolor) {
    emailRoot.setAttribute('bgcolor', bodyAttrs.bgcolor)
    if (!emailRoot.style.backgroundColor && !emailRoot.style.background) {
      emailRoot.style.backgroundColor = normalizeLegacyColorAttr(bodyAttrs.bgcolor)
    }
  }
  if (bodyAttrs.text && !emailRoot.style.color) {
    emailRoot.style.color = normalizeLegacyColorAttr(bodyAttrs.text)
  }
  if (bodyAttrs.background && !emailRoot.style.backgroundImage) {
    emailRoot.setAttribute('background', bodyAttrs.background)
    const safeUrl = bodyAttrs.background.replace(/["\\]/g, '')
    emailRoot.style.backgroundImage = `url("${safeUrl}")`
  }
}

export interface EmailBodyContextMenuInfo {
  x: number
  y: number
  selectedText: string
  linkUrl: string | null
}

export const EmailHtmlBody: React.FC<{
  html: string
  /** The message shown; its sender is matched against the trusted image senders in privacy settings */
  message?: Pick<Message, 'from'> & Partial<Pick<Message, 'accountId' | 'folderRole' | 'senderVerified'>>
  scale?: number
  fontFamily?: string
  className?: string
  onBodyContextMenu?: (info: EmailBodyContextMenuInfo) => void
}> = ({
  html,
  message,
  scale = 1,
  fontFamily = '"Segoe UI Variable", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif',
  className = 'mt-4',
  onBodyContextMenu
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const shadowRef = useRef<ShadowRoot | null>(null)
  const contextMenuCbRef = useRef(onBodyContextMenu)
  contextMenuCbRef.current = onBodyContextMenu
  const { settings, saveSettings, accounts } = useAppStore()
  // "Load images" is for this message as shown now, so it is remembered against its html
  const [loadedHtml, setLoadedHtml] = useState<string | null>(null)
  // Per-message light/dark canvas override in dark mode, remembered against the current message html
  const [canvasOverride, setCanvasOverride] = useState<{ html: string; mode: 'light' | 'dark' } | null>(null)
  const resolvedTheme =
    settings?.theme ||
    (typeof document !== 'undefined' ? document.documentElement.getAttribute('data-theme') : null) ||
    'dark'
  const uiTheme = settings?.uiTheme || 'everybox'
  const darkMode = isDarkTheme(resolvedTheme)
  const senderAddress = (message?.from.email || '').trim().toLowerCase()
  const senderDomain = senderAddress.slice(senderAddress.lastIndexOf('@') + 1)
  const senderTrusted =
    !!senderAddress &&
    !!settings?.privacy.trustedImageSenders.some((entry) => {
      const trusted = entry.trim().toLowerCase()
      return trusted === senderAddress || trusted === senderDomain
    })
  // Anyone can write a trusted address into From, so it counts only when the receiving server
  // vouched for it at sync, and never in Junk or Trash. Classic Outlook cannot hand that header
  // over, so its accounts keep the address match outside those folders.
  const unsafeFolder = message?.folderRole === 'junk' || message?.folderRole === 'trash'
  const isOutlookLocal = accounts.find((a) => a.id === message?.accountId)?.provider === 'outlook-local'
  const senderVouched = !!message?.senderVerified || isOutlookLocal
  const autoLoadedForOutlookTrusted =
    !!settings?.privacy.blockRemoteImages &&
    loadedHtml !== html &&
    senderTrusted &&
    isOutlookLocal &&
    !message?.senderVerified &&
    !unsafeFolder
  const blockRemote =
    !!settings?.privacy.blockRemoteImages && loadedHtml !== html && !(senderTrusted && senderVouched && !unsafeFolder)
  const { html: sanitizedHtml, remoteBlocked, bodyAttrs } = useMemo(
    () => sanitizeEmailHtml(html, { blockRemote }),
    [html, blockRemote]
  )
  const outlookAutoLoadedRemote = useMemo(
    () => (autoLoadedForOutlookTrusted ? sanitizeEmailHtml(html, { blockRemote: true }).remoteBlocked : false),
    [html, autoLoadedForOutlookTrusted]
  )
  const showOutlookVerificationNote =
    isOutlookLocal && !unsafeFolder && ((remoteBlocked && !!senderAddress) || outlookAutoLoadedRemote)
  const isDesignedEmail = useMemo(
    () => detectDesignedMarketingEmailHtml(sanitizedHtml, bodyAttrs),
    [sanitizedHtml, bodyAttrs]
  )
  const defaultLightCanvas = darkMode && isDesignedEmail
  const forceLightCanvas =
    darkMode && (canvasOverride?.html === html ? canvasOverride.mode === 'light' : defaultLightCanvas)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const shadow = shadowRef.current || host.shadowRoot || host.attachShadow({ mode: 'open' })
    shadowRef.current = shadow

    host.style.setProperty('--email-font-family', fontFamily)

    const palette = darkMode && !forceLightCanvas ? resolveDarkModePalette(host, resolvedTheme) : null
    const hostColor = forceLightCanvas ? '#1f2937' : palette ? rgbToCss(palette.text) : 'var(--text-primary)'
    const linkColor = forceLightCanvas ? '#1d4ed8' : palette ? rgbToCss(palette.accentText) : 'var(--accent-text)'
    const subtleBorder = forceLightCanvas
      ? 'rgba(15, 23, 42, 0.16)'
      : palette
        ? rgbToCss(palette.border)
        : 'var(--border-strong)'

    shadow.innerHTML = `
      <style>
        :host {
          display: block;
          color: ${hostColor};
          font-family: var(--email-font-family);
          font-size: 14px;
          line-height: 1.6;
          overflow-wrap: break-word;
          user-select: text;
        }
        .email-root {
          display: block;
          min-width: 0;
        }
        :where(a) {
          color: ${linkColor};
          text-decoration: underline;
          cursor: pointer;
        }
        :where(p:not(.MsoNormal):not([class*="Mso"])) {
          margin: 0 0 0.75em;
        }
        :where(p.MsoNormal, p[class*="Mso"]) {
          margin: 0;
        }
        :where(img) {
          max-width: 100%;
        }
        :where(img:not([height])) {
          height: auto;
        }
        :where(blockquote) {
          margin: 0.75em 0;
          padding-left: 0.9em;
          border-left: 2px solid ${subtleBorder};
        }
        :where(hr) {
          border: none;
          border-top: 1px solid ${subtleBorder};
        }
        .eb-quote-collapse {
          margin-top: 10px;
        }
        .eb-quote-toggle {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          padding: 2px 10px;
          margin: 2px 0 6px;
          border-radius: 999px;
          border: 1px solid ${subtleBorder};
          background: ${forceLightCanvas ? '#f1f5f9' : 'rgba(148, 163, 184, 0.14)'};
          color: ${forceLightCanvas ? '#475569' : hostColor};
          font-family: var(--email-font-family);
          font-size: 12px;
          font-weight: 600;
          letter-spacing: 0.1em;
          line-height: 1.25;
          cursor: pointer;
          user-select: none;
          transition: background-color 120ms ease, opacity 120ms ease;
        }
        .eb-quote-toggle:hover {
          background: ${forceLightCanvas ? '#e2e8f0' : 'rgba(148, 163, 184, 0.24)'};
        }
        .eb-quote-content[hidden] {
          display: none;
        }
        /* A quote of earlier mail is contained like the message box itself, so nothing in it can
           cover the newer text above it. In the first layer, these win over any !important rule
           in the email's own style elements. */
        @layer quote {
          blockquote {
            position: relative !important;
            z-index: 0 !important;
            isolation: isolate !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
          }
        }
      </style>
      <div class="email-root">${sanitizedHtml}</div>
    `

    const emailRoot = shadow.querySelector('.email-root') as HTMLElement | null
    if (emailRoot) {
      applyBodyAttrsToRoot(emailRoot, bodyAttrs)
      linkifyElement(emailRoot)
      for (const el of Array.from(emailRoot.querySelectorAll('[href]'))) {
        const rawHref = (el.getAttribute('href') || '').replace(/[\t\n\r]+/g, '').trim()
        if (!rawHref) continue
        if (/^https?:\/\//i.test(rawHref) || /^www\./i.test(rawHref)) {
          const previewTitle = formatLinkPreviewTitle(rawHref)
          if (previewTitle) {
            el.setAttribute('title', previewTitle)
          }
          if (hasUrlUserInfo(rawHref)) {
            el.setAttribute('data-deceptive-userinfo', 'true')
          }
        }
      }
      if (palette) {
        normalizeEmailDarkMode(emailRoot, palette)
      }
      collapseQuotedReplies(emailRoot)
    }

    const onClick = (e: Event) => {
      const target = e.target as HTMLElement | null
      // Anything carrying an href, not only <a>: email content must never navigate this window
      const link = target?.closest?.('[href]') as HTMLAnchorElement | null
      if (!link) return
      e.preventDefault()
      // auxclick also fires for the right button; only a middle click opens the link
      if (e.type === 'auxclick' && (e as MouseEvent).button !== 1) return
      const rawHref = (link.getAttribute('href') || '').replace(/[\t\n\r]+/g, '').trim()
      if (/^mailto:/i.test(link.href)) {
        void window.glassmail.openExternal(link.href)
      } else if (/^https?:\/\//i.test(link.href) || /^www\./i.test(rawHref)) {
        const candidate = /^https?:\/\//i.test(rawHref) || /^www\./i.test(rawHref) ? rawHref : link.href
        const safeHref = normalizeAnchorHttpHref(candidate)
        if (safeHref) {
          void window.glassmail.openExternal(safeHref)
        }
      }
    }
    const onContextMenu = (e: Event) => {
      const cb = contextMenuCbRef.current
      if (!cb) return
      const me = e as MouseEvent
      me.preventDefault()
      me.stopPropagation()
      const target = me.target as HTMLElement | null
      const link = target?.closest?.('a[href]') as HTMLAnchorElement | null
      const linkUrl = link && /^(https?:|mailto:)/i.test(link.href) ? link.href : null
      const shadowSel = (shadow as unknown as { getSelection?: () => Selection | null }).getSelection?.()
      const selectedText = (shadowSel?.toString() || window.getSelection()?.toString() || '').trim()
      cb({
        x: me.clientX,
        y: me.clientY,
        selectedText,
        linkUrl
      })
    }
    shadow.addEventListener('click', onClick)
    shadow.addEventListener('auxclick', onClick)
    shadow.addEventListener('contextmenu', onContextMenu)
    return () => {
      shadow.removeEventListener('click', onClick)
      shadow.removeEventListener('auxclick', onClick)
      shadow.removeEventListener('contextmenu', onContextMenu)
    }
  }, [sanitizedHtml, bodyAttrs, fontFamily, resolvedTheme, uiTheme, darkMode, forceLightCanvas])

  return (
    <div className={`${className} relative`}>
      {(remoteBlocked || darkMode) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {remoteBlocked && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border px-3 py-1.5 text-[12px]"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              <ImageOff size={14} className="shrink-0" />
              <span className="shrink-0">
                {unsafeFolder
                  ? `Images hidden in ${message?.folderRole === 'junk' ? 'Junk' : 'Trash'}`
                  : !senderVouched
                    ? 'Images hidden: sender not verified'
                    : 'Images hidden'}
              </span>
              <button
                type="button"
                onClick={() => setLoadedHtml(html)}
                className="shrink-0 rounded-lg px-2 py-0.5 font-semibold transition hover:opacity-80"
                style={{ color: 'var(--accent-text)' }}
              >
                Load images
              </button>
              {settings && senderAddress && !senderTrusted && senderVouched && !unsafeFolder && (
                <button
                  type="button"
                  onClick={() => {
                    setLoadedHtml(html)
                    void saveSettings({
                      ...settings,
                      privacy: {
                        ...settings.privacy,
                        trustedImageSenders: Array.from(
                          new Set([...settings.privacy.trustedImageSenders, senderAddress])
                        )
                      }
                    })
                  }}
                  className="min-w-0 truncate rounded-lg px-2 py-0.5 font-semibold transition hover:opacity-80"
                  style={{ color: 'var(--accent-text)' }}
                >
                  Always load from {senderAddress}
                </button>
              )}
            </div>
          )}
          {darkMode && (
            <button
              type="button"
              onClick={() => setCanvasOverride({ html, mode: forceLightCanvas ? 'dark' : 'light' })}
              className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition hover:brightness-110"
              style={{
                background: forceLightCanvas ? '#f1f5f9' : 'var(--bg-elevated)',
                borderColor: forceLightCanvas ? 'rgba(15, 23, 42, 0.16)' : 'var(--border-strong)',
                color: forceLightCanvas ? '#334155' : 'var(--text-secondary)'
              }}
              aria-pressed={forceLightCanvas}
              title={forceLightCanvas ? 'View message in dark mode' : 'View message on light background'}
              aria-label={forceLightCanvas ? 'View message in dark mode' : 'View message on light background'}
            >
              {forceLightCanvas ? <Moon size={13} aria-hidden="true" /> : <Sun size={13} aria-hidden="true" />}
              <span>{forceLightCanvas ? 'Dark background' : 'Light background'}</span>
            </button>
          )}
        </div>
      )}
      {showOutlookVerificationNote && (
        <div
          role="note"
          data-testid="email-outlook-privacy-note"
          className="mb-3 rounded-xl border px-3 py-1.5 text-[11.5px] leading-snug"
          style={{
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)'
          }}
        >
          Classic Outlook COM cannot expose <code className="font-mono text-[11px]">Authentication-Results</code> sender
          verification, so trusted-sender auto-load relies on the <code className="font-mono text-[11px]">From:</code>{' '}
          address.
        </div>
      )}
      {/* This box is the containing block and clip for everything in the email, so no email
          styling can paint over or take clicks from the rest of the window. It wraps the shadow
          host rather than being the host, because a rule inside the email can restyle the host
          itself but can never reach an element outside it. */}
      <div className="relative">
        <div
          data-paper-card={forceLightCanvas ? 'true' : undefined}
          style={{
            position: 'relative',
            overflowX: 'auto',
            overflowY: 'hidden',
            contain: 'layout paint',
            isolation: 'isolate',
            ...(forceLightCanvas
              ? {
                  background: '#ffffff',
                  borderRadius: '12px',
                  padding: '20px',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  boxShadow: '0 4px 20px rgba(0, 0, 0, 0.22)'
                }
              : {})
          }}
        >
          <div ref={hostRef} style={{ zoom: scale }} />
        </div>
      </div>
    </div>
  )
}
