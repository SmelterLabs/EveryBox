import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ImageOff, Moon, Sun } from 'lucide-react'
import type { Message } from '../../../shared/types'
import { useAppStore } from '../store/useAppStore'
import { ErrorBoundary } from './ErrorBoundary'
import {
  clearEmailDarkModeOverrides,
  invalidateEmailDarkModeCache,
  isDarkTheme,
  normalizeEmailDarkMode,
  normalizeEmailDarkModeSubtree,
  resolveDarkModePalette,
  rgbToCss,
  type DarkModePalette
} from '../utils/emailDarkMode'
import {
  beginScrollAnchorMeasurement,
  canObserveIntersection,
  DEFERRED_PLACEHOLDER_HEIGHT_PX,
  finishScrollAnchorMeasurement,
  observeDeferredEmailBody,
  registerDeferredEmailBody,
  type ScrollAnchorToken
} from '../utils/emailBodyHydration'
import {
  formatLinkPreviewTitle,
  hasUrlUserInfo,
  linkifyElement,
  normalizeAnchorHttpHref
} from '../utils/linkify'
import { collapseQuotedReplies, containQuotes } from '../utils/quoteCollapse'
import { findRepeatedSignature } from '../utils/repeatedSignature'
import { sanitizeEmailHtml } from '../utils/sanitizeHtml'

/**
 * Returns true if the collapsed quote subtree contains any `<style>` element outside a
 * `<blockquote>`. Such stylesheets can style the visible part of the email, so we keep the
 * eager path whenever one is present.
 */
function hasStyleOutsideBlockquote(quoteContent: HTMLElement): boolean {
  const styles = quoteContent.querySelectorAll('style')
  for (let i = 0; i < styles.length; i++) {
    const enclosingBlockquote = styles[i].closest('blockquote')
    if (!enclosingBlockquote || !quoteContent.contains(enclosingBlockquote)) {
      return true
    }
  }
  return false
}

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

function buildEmailBaseStyles(forceLightCanvas: boolean, palette: DarkModePalette | null): string {
  const hostColor = forceLightCanvas ? '#1f2937' : palette ? rgbToCss(palette.text) : 'var(--text-primary)'
  const linkColor = forceLightCanvas ? '#1d4ed8' : palette ? rgbToCss(palette.accentText) : 'var(--accent-text)'
  const subtleBorder = forceLightCanvas
    ? 'rgba(15, 23, 42, 0.16)'
    : palette
      ? rgbToCss(palette.border)
      : 'var(--border-strong)'

  return `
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
        /* A quote of earlier mail is contained like the message box itself, so nothing in it can
           cover the newer text above it, and it cannot be moved there either. In the first layer,
           these win over any !important rule in the email's own style elements. The layer has no
           name, so the email cannot add to it. See containQuotes for inline styles. */
        @layer {
          .gmail_quote, .eb-quote-collapse, .eb-quote-content, blockquote {
            position: relative !important;
            inset: auto !important;
            z-index: 0 !important;
            isolation: isolate !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
            contain: layout paint !important;
            transform: none !important;
            translate: none !important;
            rotate: none !important;
            scale: none !important;
            offset: none !important;
            float: none !important;
          }
          .eb-quote-collapse {
            display: block !important;
            margin: 10px 0 0 !important;
          }
          .eb-quote-content {
            display: block !important;
            margin: 0 !important;
          }
          .eb-quote-content[hidden] {
            display: none !important;
          }
          [data-eb-ending][hidden] {
            display: none !important;
          }
        }
      `
}

interface EmailPresentationState {
  fontFamily: string
  resolvedTheme: string
  uiTheme: string
  darkMode: boolean
  forceLightCanvas: boolean
}

function getPresentationKey(p: EmailPresentationState): string {
  return `${p.fontFamily}\0${p.resolvedTheme}\0${p.uiTheme}\0${p.darkMode ? '1' : '0'}\0${p.forceLightCanvas ? '1' : '0'}`
}

export interface EmailBodyContextMenuInfo {
  x: number
  y: number
  selectedText: string
  linkUrl: string | null
}

interface EmailHtmlBodyProps {
  html: string
  /** The message shown; its sender is matched against the trusted image senders in privacy settings */
  message?: Pick<Message, 'from'> & Partial<Pick<Message, 'folderRole' | 'senderVerified'>>
  scale?: number
  fontFamily?: string
  className?: string
  onBodyContextMenu?: (info: EmailBodyContextMenuInfo) => void
  /**
   * When true, defer sanitization, Shadow DOM setup, linkification, quote containment, and
   * dark-mode normalization until the body approaches the viewport (800px rootMargin), background
   * idle hydration runs, or Print / Find / Copy-all triggers hydration.
   * Primary messages (newest in thread readers, first in Triage) must leave this false.
   */
  deferOffscreen?: boolean
  /** Scroll container ref used as the IntersectionObserver root and scroll-anchoring target. */
  scrollRootRef?: React.RefObject<HTMLElement | null>
  /** Identifies the owning conversation so deferred work cancels cleanly on thread switch. */
  hydrationScopeKey?: string
  /**
   * For a message shown in brief: leaves out quoted mail and a repeated signature, and keeps the
   * light/dark background button out of the way until the message is pointed at.
   */
  brief?: boolean
  /** The sender's previous email. An ending both share is their signature. */
  previousHtml?: string
  /** Shows what `brief` leaves out. */
  showEnding?: boolean
  onEndingFound?: (found: boolean) => void
  /**
   * When true (and not in `brief` mode), start with detected quoted/forwarded sections
   * expanded on load while keeping the `...` toggle available.
   */
  expandQuotesByDefault?: boolean
}

// If a message cannot be shown, only its own place says so: the list and the rest of the window
// stay usable, so the person can move on or delete it
export const EmailHtmlBody: React.FC<EmailHtmlBodyProps> = (props) => (
  <ErrorBoundary paneName="This message" resetKey={props.html}>
    <EmailHtmlBodyGate {...props} />
  </ErrorBoundary>
)

const EmailHtmlBodyGate: React.FC<EmailHtmlBodyProps> = (props) => {
  const { deferOffscreen = false, scrollRootRef, hydrationScopeKey, className = 'mt-4' } = props
  const [hydrated, setHydrated] = useState(() => !deferOffscreen || !canObserveIntersection())
  const isHydrated = hydrated || !deferOffscreen
  const hydratedRef = useRef(isHydrated)
  hydratedRef.current = isHydrated
  const placeholderRef = useRef<HTMLDivElement | null>(null)
  const anchorTokenRef = useRef<ScrollAnchorToken | null>(null)

  useEffect(() => {
    return () => {
      if (anchorTokenRef.current) {
        finishScrollAnchorMeasurement(anchorTokenRef.current, null)
        anchorTokenRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (isHydrated) return
    const el = placeholderRef.current
    if (!el) return

    const triggerHydrate = () => {
      if (hydratedRef.current) return
      hydratedRef.current = true
      anchorTokenRef.current = beginScrollAnchorMeasurement(scrollRootRef?.current ?? null, el)
      setHydrated(true)
    }

    const unobserve = observeDeferredEmailBody(el, scrollRootRef?.current ?? null, triggerHydrate)
    const unregister = registerDeferredEmailBody({
      element: el,
      scopeKey: hydrationScopeKey,
      hydrate: triggerHydrate
    })

    return () => {
      unobserve()
      unregister()
    }
  }, [isHydrated, scrollRootRef, hydrationScopeKey])

  if (!isHydrated) {
    return (
      <div
        ref={placeholderRef}
        className={`${className} relative`}
        data-deferred-email-body="true"
        style={{
          minHeight: `${DEFERRED_PLACEHOLDER_HEIGHT_PX}px`,
          overflowAnchor: 'none'
        }}
        aria-busy="true"
      >
        <div className="space-y-2.5 py-2 opacity-35" aria-hidden="true">
          <div className="h-3 w-3/4 rounded" style={{ background: 'var(--border-subtle)' }} />
          <div className="h-3 w-full rounded" style={{ background: 'var(--border-subtle)' }} />
          <div className="h-3 w-5/6 rounded" style={{ background: 'var(--border-subtle)' }} />
        </div>
      </div>
    )
  }

  return <EmailHtmlContent {...props} anchorTokenRef={anchorTokenRef} />
}

const EmailHtmlContent: React.FC<
  EmailHtmlBodyProps & { anchorTokenRef?: React.MutableRefObject<ScrollAnchorToken | null> }
> = ({
  html,
  message,
  scale = 1,
  fontFamily = '"Segoe UI Variable", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif',
  className = 'mt-4',
  onBodyContextMenu,
  brief = false,
  previousHtml,
  showEnding = false,
  onEndingFound,
  expandQuotesByDefault = false,
  anchorTokenRef
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const shadowRef = useRef<ShadowRoot | null>(null)
  const baseStyleRef = useRef<HTMLStyleElement | null>(null)
  const emailRootRef = useRef<HTMLElement | null>(null)
  const appliedPresentationKeyRef = useRef<string | null>(null)
  const contextMenuCbRef = useRef(onBodyContextMenu)
  contextMenuCbRef.current = onBodyContextMenu
  const endingRef = useRef<HTMLElement[]>([])
  const endingProps = useRef({ showEnding, onEndingFound })
  endingProps.current = { showEnding, onEndingFound }
  const expandQuotesByDefaultRef = useRef(expandQuotesByDefault)
  expandQuotesByDefaultRef.current = expandQuotesByDefault
  const hideEnding = (hidden: boolean): void => endingRef.current.forEach((el) => (el.hidden = hidden))
  const { settings, saveSettings } = useAppStore()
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
  // vouched for it at sync, and never in Junk or Trash.
  const unsafeFolder = message?.folderRole === 'junk' || message?.folderRole === 'trash'
  const senderVouched = !!message?.senderVerified
  const blockRemote =
    !!settings?.privacy.blockRemoteImages && loadedHtml !== html && !(senderTrusted && senderVouched && !unsafeFolder)
  const { html: sanitizedHtml, remoteBlocked, bodyAttrs, isDesigned: isDesignedEmail } = useMemo(
    () => sanitizeEmailHtml(html, { blockRemote }),
    [html, blockRemote]
  )
  const defaultLightCanvas = darkMode && isDesignedEmail
  const forceLightCanvas =
    darkMode && (canvasOverride?.html === html ? canvasOverride.mode === 'light' : defaultLightCanvas)

  const presentationRef = useRef<EmailPresentationState>({
    fontFamily,
    resolvedTheme,
    uiTheme,
    darkMode,
    forceLightCanvas
  })
  presentationRef.current = { fontFamily, resolvedTheme, uiTheme, darkMode, forceLightCanvas }

  // Content effect: builds Shadow DOM once per sanitized message body and runs content transforms.
  // Runs in useLayoutEffect so deferred hydration populates the body and reconciles scroll anchoring
  // synchronously before paint (and beforeprint + flushSync populates every body before printing).
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const shadow = shadowRef.current || host.shadowRoot || host.attachShadow({ mode: 'open' })
    shadowRef.current = shadow

    const pres = presentationRef.current
    // Resolve theme CSS variables from documentElement before mutating host inline styles
    // or populating shadow.innerHTML so we never force a post-parse style/layout flush on
    // the shadow tree.
    const paletteRoot = host.ownerDocument.documentElement || host
    const palette = pres.darkMode && !pres.forceLightCanvas
      ? resolveDarkModePalette(paletteRoot, pres.resolvedTheme)
      : null

    host.style.setProperty('--email-font-family', pres.fontFamily)

    shadow.innerHTML = `<style data-everybox-base-style>${buildEmailBaseStyles(pres.forceLightCanvas, palette)}</style><div class="email-root">${sanitizedHtml}</div>`

    const baseStyle = shadow.querySelector('style[data-everybox-base-style]') as HTMLStyleElement | null
    const emailRoot = shadow.querySelector('.email-root') as HTMLElement | null
    baseStyleRef.current = baseStyle
    emailRootRef.current = emailRoot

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

      const onExpandQuote = (content: HTMLElement) => {
        if (!content.hasAttribute('data-eb-quote-deferred')) return
        content.removeAttribute('data-eb-quote-deferred')
        // Run containment and dark-mode normalization AFTER `content.hidden = false` in the same
        // click task so computed display, margins, and colors are accurate and never skipped.
        containQuotes(content)
        const curPres = presentationRef.current
        const curHost = hostRef.current
        const curRoot = emailRootRef.current
        if (!curHost || !curRoot) return
        if (curPres.darkMode && !curPres.forceLightCanvas) {
          const curPaletteRoot = curHost.ownerDocument.documentElement || curHost
          const curPalette = resolveDarkModePalette(curPaletteRoot, curPres.resolvedTheme)
          normalizeEmailDarkModeSubtree(curRoot, content, curPalette)
        } else {
          invalidateEmailDarkModeCache(curRoot)
        }
      }

      const collapsedCount = collapseQuotedReplies(emailRoot, {
        onExpand: onExpandQuote,
        defaultExpanded: Boolean(expandQuotesByDefaultRef.current && !brief)
      })
      if (collapsedCount > 0) {
        const quoteContents = Array.from(emailRoot.querySelectorAll<HTMLElement>('.eb-quote-content[hidden]'))
        const hasExternalQuoteStyle = quoteContents.some((qc) => hasStyleOutsideBlockquote(qc))
        if (!hasExternalQuoteStyle) {
          for (let i = 0; i < quoteContents.length; i++) {
            const qc = quoteContents[i]
            qc.setAttribute('data-eb-quote-deferred', 'true')
            if (qc.querySelector('style')) {
              // Security invariant: scope any `<style>` inside a hidden blockquote immediately
              // so it cannot leak rules onto the visible reply above it.
              containQuotes(qc, { stylesOnly: true })
            }
          }
        }
      }

      endingRef.current = brief
        ? [
            ...(previousHtml ? findRepeatedSignature(emailRoot, previousHtml) : []),
            ...emailRoot.querySelectorAll<HTMLElement>('[data-eb-quote-collapse]')
          ]
        : []
      endingRef.current.forEach((el) => el.setAttribute('data-eb-ending', ''))
      endingProps.current.onEndingFound?.(endingRef.current.length > 0)

      containQuotes(emailRoot)
      if (palette) {
        normalizeEmailDarkMode(emailRoot, palette)
      }
      // Last, since dark mode passes over what is hidden
      hideEnding(!endingProps.current.showEnding)
    }

    appliedPresentationKeyRef.current = getPresentationKey(pres)

    if (anchorTokenRef?.current) {
      const token = anchorTokenRef.current
      anchorTokenRef.current = null
      finishScrollAnchorMeasurement(token, containerRef.current)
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
  }, [sanitizedHtml, bodyAttrs, brief, previousHtml])

  useLayoutEffect(() => hideEnding(!showEnding), [showEnding])

  // Theme/presentation effect: updates shadow <style> and dark-mode overrides in place without
  // tearing down shadow.innerHTML, preserving expanded quotes, selection, and scroll position.
  useEffect(() => {
    const host = hostRef.current
    const baseStyle = baseStyleRef.current
    const emailRoot = emailRootRef.current
    if (!host || !baseStyle || !emailRoot) return

    const nextKey = getPresentationKey({ fontFamily, resolvedTheme, uiTheme, darkMode, forceLightCanvas })
    if (appliedPresentationKeyRef.current === nextKey) return

    const paletteRoot = host.ownerDocument.documentElement || host
    const palette = darkMode && !forceLightCanvas ? resolveDarkModePalette(paletteRoot, resolvedTheme) : null

    host.style.setProperty('--email-font-family', fontFamily)
    const nextCss = buildEmailBaseStyles(forceLightCanvas, palette)
    if (baseStyle.textContent !== nextCss) {
      baseStyle.textContent = nextCss
    }

    hideEnding(false)
    if (palette) {
      normalizeEmailDarkMode(emailRoot, palette)
    } else {
      clearEmailDarkModeOverrides(emailRoot)
    }
    hideEnding(!endingProps.current.showEnding)

    appliedPresentationKeyRef.current = nextKey
  }, [fontFamily, resolvedTheme, uiTheme, darkMode, forceLightCanvas])

  return (
    <div ref={containerRef} className={`${className} relative`}>
      {(remoteBlocked || darkMode) && (
        <div
          className={
            brief && !remoteBlocked
              ? 'absolute right-0 top-0 z-10 opacity-0 transition-opacity focus-within:opacity-100 group-hover/message:opacity-100'
              : 'mb-3 flex flex-wrap items-center justify-between gap-2'
          }
        >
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
