export interface Rgb {
  r: number
  g: number
  b: number
}

export interface Rgba extends Rgb {
  a: number
}

const SKIP_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'IMG',
  'SVG',
  'PATH',
  'BR',
  'HR',
  'COL',
  'COLGROUP',
  'META',
  'LINK',
  'HEAD',
  'NOSCRIPT',
  'TEMPLATE',
  'SOURCE',
  'PICTURE',
  'VIDEO',
  'AUDIO',
  'IFRAME'
])

const MAX_ELEMENTS = 4000
const MIN_CONTRAST = 4.5
const TARGET_DARK_BG_CONTRAST = 5.5

export function isDarkAppTheme(theme?: string | null): boolean {
  return theme === 'dark' || theme === 'black' || theme === 'graphite'
}

export function getDefaultCanvasBg(theme?: string | null, uiTheme?: string | null): Rgb {
  if (uiTheme === 'outlook-classic') return { r: 31, g: 31, b: 31 }
  if (uiTheme === 'gmail') return { r: 30, g: 31, b: 32 }
  if (theme === 'black') return { r: 11, g: 13, b: 17 }
  if (theme === 'graphite') return { r: 28, g: 34, b: 44 }
  return { r: 24, g: 30, b: 41 } // #181e29
}

export function parseCssColor(raw: string | null | undefined): Rgba | null {
  if (!raw) return null
  const s = raw.trim().toLowerCase()
  if (!s || s === 'transparent' || s === 'none' || s === 'inherit' || s === 'initial') return null

  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/)
  if (hex) {
    const h = hex[1]
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: 1
      }
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    }
  }

  const fn = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/)
  if (fn) {
    const r = Math.min(255, Math.max(0, Math.round(Number(fn[1]))))
    const g = Math.min(255, Math.max(0, Math.round(Number(fn[2]))))
    const b = Math.min(255, Math.max(0, Math.round(Number(fn[3]))))
    let a = 1
    if (fn[4] !== undefined) {
      a = fn[4].endsWith('%') ? parseFloat(fn[4]) / 100 : parseFloat(fn[4])
      if (!Number.isFinite(a)) a = 1
      a = Math.min(1, Math.max(0, a))
    }
    return { r, g, b, a }
  }

  return null
}

export function blendOver(fg: Rgba, bg: Rgb): Rgb {
  if (fg.a >= 0.999) return { r: fg.r, g: fg.g, b: fg.b }
  if (fg.a <= 0.001) return bg
  const inv = 1 - fg.a
  return {
    r: Math.round(fg.r * fg.a + bg.r * inv),
    g: Math.round(fg.g * fg.a + bg.g * inv),
    b: Math.round(fg.b * fg.a + bg.b * inv)
  }
}

function srgbToLinear(c: number): number {
  const v = c / 255
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b)
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return { h: (h / 6) * 360, s, l }
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) {
    r = c
    g = x
  } else if (h < 120) {
    r = x
    g = c
  } else if (h < 180) {
    g = c
    b = x
  } else if (h < 240) {
    g = x
    b = c
  } else if (h < 300) {
    r = x
    b = c
  } else {
    r = c
    b = x
  }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255)
  }
}

function rgbToHex({ r, g, b }: Rgb): string {
  const hex = (n: number) => Math.min(255, Math.max(0, Math.round(n))).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

export function lightenForDarkBg(fg: Rgb, bg: Rgb): Rgb {
  const { h, s, l } = rgbToHsl(fg)
  if (s < 0.12) {
    // Neutral black / dark gray -> preserve visual hierarchy on dark canvas
    const candidate: Rgb =
      l <= 0.18
        ? { r: 230, g: 237, b: 247 } // #e6edf7
        : l <= 0.38
          ? { r: 203, g: 213, b: 225 } // #cbd5e1
          : { r: 158, g: 173, b: 194 } // #9eadc2
    if (contrastRatio(candidate, bg) >= MIN_CONTRAST) return candidate
    return { r: 238, g: 242, b: 249 }
  }

  // Colored text (e.g. dark navy heading, dark green/red label) -> preserve hue, raise lightness
  const sat = Math.min(s, 0.85)
  let lo = Math.max(l, 0.5)
  let hi = 0.94
  let best = hslToRgb(h, sat, hi)
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2
    const rgb = hslToRgb(h, sat, mid)
    if (contrastRatio(rgb, bg) >= TARGET_DARK_BG_CONTRAST) {
      best = rgb
      hi = mid
    } else {
      lo = mid
    }
  }
  return best
}

function sameRgb(a: Rgb | null, b: Rgb | null): boolean {
  if (!a || !b) return false
  return a.r === b.r && a.g === b.g && a.b === b.b
}

function hasDirectText(el: HTMLElement): boolean {
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3 && (node.textContent || '').trim().length > 0) return true
  }
  return false
}

/**
 * Post-render dark-mode contrast pass for sanitized email HTML inside Shadow DOM.
 *
 * Fixes both common dark-mode email readability bugs without altering designed light cards:
 * 1. Light surface (e.g. white card/table cell) inheriting light theme text -> flips text dark.
 * 2. Dark surface (e.g. transparent email over dark app canvas) with dark inline/CSS text -> lightens text while preserving hue.
 *
 * Performs a read-only DOM traversal followed by a single write pass to avoid layout thrashing.
 */
export function adaptEmailForDarkMode(root: HTMLElement, canvasBg: Rgb): void {
  const view = root.ownerDocument?.defaultView || window
  if (!view?.getComputedStyle) return

  const pendingWrites: Array<{ el: HTMLElement; color: string }> = []
  let visited = 0

  const walk = (
    el: HTMLElement,
    parentBg: Rgb,
    parentComputedFg: Rgb | null,
    parentOverriddenFg: Rgb | null
  ): void => {
    if (visited >= MAX_ELEMENTS) return
    if (SKIP_TAGS.has(el.tagName)) return
    visited += 1

    const cs = view.getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') return

    const bgParsed = parseCssColor(cs.backgroundColor)
    const effectiveBg = bgParsed && bgParsed.a > 0.05 ? blendOver(bgParsed, parentBg) : parentBg
    const hasBgImage = Boolean(cs.backgroundImage && cs.backgroundImage !== 'none')

    const computedFgParsed = parseCssColor(cs.color)
    const computedFg: Rgb | null = computedFgParsed ? { r: computedFgParsed.r, g: computedFgParsed.g, b: computedFgParsed.b } : parentComputedFg

    const hasExplicitColor =
      Boolean(el.style?.color || el.getAttribute('color')) ||
      (computedFg !== null && parentComputedFg !== null && !sameRgb(computedFg, parentComputedFg))

    const effectiveFg = !hasExplicitColor && parentOverriddenFg ? parentOverriddenFg : computedFg

    let nextOverriddenFg: Rgb | null = hasExplicitColor ? null : parentOverriddenFg

    if (!hasBgImage && effectiveFg) {
      const bgLum = relativeLuminance(effectiveBg)
      const fgLum = relativeLuminance(effectiveFg)
      const ratio = contrastRatio(effectiveFg, effectiveBg)

      if (bgLum >= 0.5) {
        // Light surface (white card, pale callout, light badge)
        const isLink = el.tagName === 'A'
        if (ratio < MIN_CONTRAST && (fgLum > 0.35 || (isLink && fgLum > 0.22))) {
          const target: Rgb = isLink ? { r: 29, g: 78, b: 216 } : { r: 26, g: 31, b: 41 }
          const finalTarget =
            contrastRatio(target, effectiveBg) >= MIN_CONTRAST ? target : { r: 17, g: 24, b: 39 }
          pendingWrites.push({ el, color: rgbToHex(finalTarget) })
          nextOverriddenFg = finalTarget
        }
      } else if (bgLum < 0.35) {
        // Dark surface (transparent over dark canvas, or dark banner)
        if (ratio < MIN_CONTRAST && fgLum < 0.55) {
          const lightened = lightenForDarkBg(effectiveFg, effectiveBg)
          pendingWrites.push({ el, color: rgbToHex(lightened) })
          nextOverriddenFg = lightened
        }
      }

      // If this element inherited a parent override but its own computed color (e.g. from a
      // <style> selector like `p { color: #222 }`) would still fail contrast, apply the
      // override directly on the text-bearing element so CSS specificity cannot undo it.
      if (
        !hasExplicitColor &&
        parentOverriddenFg &&
        nextOverriddenFg === parentOverriddenFg &&
        computedFg &&
        contrastRatio(computedFg, effectiveBg) < MIN_CONTRAST &&
        hasDirectText(el)
      ) {
        pendingWrites.push({ el, color: rgbToHex(parentOverriddenFg) })
      }
    }

    for (const child of Array.from(el.children)) {
      if (child instanceof HTMLElement) {
        walk(child, effectiveBg, computedFg, nextOverriddenFg)
      }
    }
  }

  const rootStyle = view.getComputedStyle(root)
  const rootFgParsed = parseCssColor(rootStyle.color)
  const rootFg: Rgb | null = rootFgParsed ? { r: rootFgParsed.r, g: rootFgParsed.g, b: rootFgParsed.b } : null

  for (const child of Array.from(root.children)) {
    if (child instanceof HTMLElement) {
      walk(child, canvasBg, rootFg, null)
    }
  }

  for (const { el, color } of pendingWrites) {
    el.style.setProperty('color', color, 'important')
  }
}
