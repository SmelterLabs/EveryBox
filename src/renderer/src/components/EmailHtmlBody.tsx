import React, { useEffect, useRef } from 'react'
import { linkifyElement } from '../utils/linkify'
import { sanitizeEmailHtml } from '../utils/sanitizeHtml'

export interface EmailBodyContextMenuInfo {
  x: number
  y: number
  selectedText: string
  linkUrl: string | null
}

export const EmailHtmlBody: React.FC<{
  html: string
  scale?: number
  fontFamily?: string
  className?: string
  onBodyContextMenu?: (info: EmailBodyContextMenuInfo) => void
}> = ({
  html,
  scale = 1,
  fontFamily = '"Segoe UI Variable", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif',
  className = 'mt-4',
  onBodyContextMenu
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const shadowRef = useRef<ShadowRoot | null>(null)
  const contextMenuCbRef = useRef(onBodyContextMenu)
  contextMenuCbRef.current = onBodyContextMenu

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const shadow = shadowRef.current || host.shadowRoot || host.attachShadow({ mode: 'open' })
    shadowRef.current = shadow

    const sanitizedHtml = sanitizeEmailHtml(html)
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
      </style>
      <div class="email-root">${sanitizedHtml}</div>
    `

    const emailRoot = shadow.querySelector('.email-root') as HTMLElement | null
    if (emailRoot) {
      linkifyElement(emailRoot)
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
  }, [html, fontFamily])

  return <div ref={hostRef} className={className} style={{ zoom: scale }} />
}
