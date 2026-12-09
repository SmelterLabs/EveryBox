import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ImageOff } from 'lucide-react'
import type { Message } from '../../../shared/types'
import { useAppStore } from '../store/useAppStore'
import { linkifyElement } from '../utils/linkify'
import { sanitizeEmailHtml } from '../utils/sanitizeHtml'
import {
  adaptEmailForDarkMode,
  getDefaultCanvasBg,
  isDarkAppTheme,
  parseCssColor
} from '../utils/emailDarkMode'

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
  const senderVouched =
    !!message?.senderVerified || accounts.find((a) => a.id === message?.accountId)?.provider === 'outlook-local'
  const blockRemote =
    !!settings?.privacy.blockRemoteImages && loadedHtml !== html && !(senderTrusted && senderVouched && !unsafeFolder)
  const { html: sanitizedHtml, remoteBlocked } = useMemo(
    () => sanitizeEmailHtml(html, { blockRemote }),
    [html, blockRemote]
  )

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const shadow = shadowRef.current || host.shadowRoot || host.attachShadow({ mode: 'open' })
    shadowRef.current = shadow

    host.style.setProperty('--email-font-family', fontFamily)

    shadow.innerHTML = `
      <style>
        :host {
          display: block;
          color: var(--text-primary);
          font-family: var(--email-font-family);
          font-size: 14px;
          line-height: 1.6;
          word-break: break-word;
          user-select: text;
        }
        a {
          color: var(--accent-text);
          text-decoration: underline;
          cursor: pointer;
        }
        p {
          margin: 0 0 0.75em;
        }
        img {
          max-width: 100%;
          height: auto;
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
      linkifyElement(emailRoot)
      if (isDarkAppTheme(settings?.theme)) {
        const rawCanvasBg = getComputedStyle(document.documentElement).getPropertyValue('--bg-main')
        const parsedCanvas = parseCssColor(rawCanvasBg)
        const canvasBg = parsedCanvas
          ? { r: parsedCanvas.r, g: parsedCanvas.g, b: parsedCanvas.b }
          : getDefaultCanvasBg(settings?.theme, settings?.uiTheme)
        adaptEmailForDarkMode(emailRoot, canvasBg)
      }
    }

    const onClick = (e: Event) => {
      const target = e.target as HTMLElement | null
      // Anything carrying an href, not only <a>: email content must never navigate this window
      const link = target?.closest?.('[href]') as HTMLAnchorElement | null
      if (!link) return
      e.preventDefault()
      // auxclick also fires for the right button; only a middle click opens the link
      if (e.type === 'auxclick' && (e as MouseEvent).button !== 1) return
      const rawHref = (link.getAttribute('href') || '').trim()
      if (/^https?:\/\//i.test(link.href) || /^mailto:/i.test(link.href)) {
        void window.glassmail.openExternal(link.href)
      } else if (/^www\./i.test(rawHref)) {
        void window.glassmail.openExternal(`https://${rawHref}`)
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
  }, [sanitizedHtml, fontFamily, settings?.theme, settings?.uiTheme])

  return (
    <div className={className}>
      {remoteBlocked && (
        <div
          className="mb-3 flex items-center gap-2 rounded-xl border px-3 py-1.5 text-[12px]"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
        >
          <ImageOff size={14} className="shrink-0" />
          <span className="mr-auto shrink-0">
            {!senderTrusted
              ? 'Images hidden'
              : unsafeFolder
                ? `Images hidden in ${message?.folderRole === 'junk' ? 'Junk' : 'Trash'}`
                : 'Images hidden: sender not verified'}
          </span>
          <button
            type="button"
            onClick={() => setLoadedHtml(html)}
            className="shrink-0 rounded-lg px-2 py-0.5 font-semibold transition hover:opacity-80"
            style={{ color: 'var(--accent-text)' }}
          >
            Load images
          </button>
          {settings && senderAddress && !senderTrusted && (
            <button
              type="button"
              onClick={() =>
                void saveSettings({
                  ...settings,
                  privacy: {
                    ...settings.privacy,
                    trustedImageSenders: [...settings.privacy.trustedImageSenders, senderAddress]
                  }
                })
              }
              className="min-w-0 truncate rounded-lg px-2 py-0.5 font-semibold transition hover:opacity-80"
              style={{ color: 'var(--accent-text)' }}
            >
              Always load from {senderAddress}
            </button>
          )}
        </div>
      )}
      {/* This box is the containing block and clip for everything in the email, so no email
          styling can paint over or take clicks from the rest of the window. It wraps the shadow
          host rather than being the host, because a rule inside the email can restyle the host
          itself but can never reach an element outside it. */}
      <div
        style={{
          position: 'relative',
          overflowX: 'auto',
          overflowY: 'hidden',
          contain: 'layout paint',
          isolation: 'isolate'
        }}
      >
        <div ref={hostRef} style={{ zoom: scale }} />
      </div>
    </div>
  )
}
