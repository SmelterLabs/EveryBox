export interface RGB {
  r: number
  g: number
  b: number
}

export interface RGBA extends RGB {
  a: number
}

export interface DarkModePalette {
  /** Effective dark background of the reading pane (--bg-main) */
  bg: RGB
  /** Primary light text color (--text-primary) */
  text: RGB
  /** Secondary/muted light text color (--text-secondary) */
  mutedText: RGB
  /** Default link color on dark surfaces (--accent-text) */
  accentText: RGB
  /** Subtle visible border color on dark surfaces */
  border: RGB
}

export const DARK_THEMES = new Set(['dark', 'black', 'graphite'])

export function isDarkTheme(theme: string | null | undefined): boolean {
  if (!theme) return true
  return theme !== 'light' && theme !== 'paper'
}

const DEFAULT_DARK_PALETTES: Record<string, DarkModePalette> = {
  dark: {
    bg: { r: 24, g: 30, b: 41 }, // #181e29
    text: { r: 238, g: 242, b: 249 }, // #eef2f9
    mutedText: { r: 154, g: 167, b: 188 }, // #9aa7bc
    accentText: { r: 96, g: 165, b: 250 }, // #60a5fa
    border: { r: 82, g: 96, b: 120 }
  },
  black: {
    bg: { r: 11, g: 13, b: 17 }, // #0b0d11
    text: { r: 244, g: 247, b: 251 }, // #f4f7fb
    mutedText: { r: 154, g: 165, b: 182 }, // #9aa5b6
    accentText: { r: 96, g: 165, b: 250 }, // #60a5fa
    border: { r: 78, g: 88, b: 108 }
  },
  graphite: {
    bg: { r: 28, g: 34, b: 44 }, // #1c222c
    text: { r: 238, g: 242, b: 248 }, // #eef2f8
    mutedText: { r: 154, g: 167, b: 186 }, // #9aa7ba
    accentText: { r: 96, g: 165, b: 250 }, // #60a5fa
    border: { r: 86, g: 99, b: 122 }
  }
}

const DARK_INK: RGB = { r: 26, g: 31, b: 44 } // #1a1f2c — crisp dark ink for light cards
const LIGHT_INK: RGB = { r: 241, g: 245, b: 249 } // #f1f5f9

const NAMED_COLORS: Record<string, string> = {
  aliceblue: '#f0f8ff',
  antiquewhite: '#faebd7',
  aqua: '#00ffff',
  aquamarine: '#7fffd4',
  azure: '#f0ffff',
  beige: '#f5f5dc',
  bisque: '#ffe4c4',
  black: '#000000',
  blanchedalmond: '#ffebcd',
  blue: '#0000ff',
  blueviolet: '#8a2be2',
  brown: '#a52a2a',
  burlywood: '#deb887',
  cadetblue: '#5f9ea0',
  chartreuse: '#7fff00',
  chocolate: '#d2691e',
  coral: '#ff7f50',
  cornflowerblue: '#6495ed',
  cornsilk: '#fff8dc',
  crimson: '#dc143c',
  cyan: '#00ffff',
  darkblue: '#00008b',
  darkcyan: '#008b8b',
  darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9',
  darkgreen: '#006400',
  darkgrey: '#a9a9a9',
  darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b',
  darkolivegreen: '#556b2f',
  darkorange: '#ff8c00',
  darkorchid: '#9932cc',
  darkred: '#8b0000',
  darksalmon: '#e9967a',
  darkseagreen: '#8fbc8f',
  darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f',
  darkslategrey: '#2f4f4f',
  darkturquoise: '#00ced1',
  darkviolet: '#9400d3',
  deeppink: '#ff1493',
  deepskyblue: '#00bfff',
  dimgray: '#696969',
  dimgrey: '#696969',
  dodgerblue: '#1e90ff',
  firebrick: '#b22222',
  floralwhite: '#fffaf0',
  forestgreen: '#228b22',
  fuchsia: '#ff00ff',
  gainsboro: '#dcdcdc',
  ghostwhite: '#f8f8ff',
  gold: '#ffd700',
  goldenrod: '#daa520',
  gray: '#808080',
  green: '#008000',
  greenyellow: '#adff2f',
  grey: '#808080',
  honeydew: '#f0fff0',
  hotpink: '#ff69b4',
  indianred: '#cd5c5c',
  indigo: '#4b0082',
  ivory: '#fffff0',
  khaki: '#f0e68c',
  lavender: '#e6e6fa',
  lavenderblush: '#fff0f5',
  lawngreen: '#7cfc00',
  lemonchiffon: '#fffacd',
  lightblue: '#add8e6',
  lightcoral: '#f08080',
  lightcyan: '#e0ffff',
  lightgoldenrodyellow: '#fafad2',
  lightgray: '#d3d3d3',
  lightgreen: '#90ee90',
  lightgrey: '#d3d3d3',
  lightpink: '#ffb6c1',
  lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa',
  lightskyblue: '#87cefa',
  lightslategray: '#778899',
  lightslategrey: '#778899',
  lightsteelblue: '#b0c4de',
  lightyellow: '#ffffe0',
  lime: '#00ff00',
  limegreen: '#32cd32',
  linen: '#faf0e6',
  magenta: '#ff00ff',
  maroon: '#800000',
  mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd',
  mediumorchid: '#ba55d3',
  mediumpurple: '#9370db',
  mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee',
  mediumspringgreen: '#00fa9a',
  mediumturquoise: '#48d1cc',
  mediumvioletred: '#c71585',
  midnightblue: '#191970',
  mintcream: '#f5fffa',
  mistyrose: '#ffe4e1',
  moccasin: '#ffe4b5',
  navajowhite: '#ffdead',
  navy: '#000080',
  oldlace: '#fdf5e6',
  olive: '#808000',
  olivedrab: '#6b8e23',
  orange: '#ffa500',
  orangered: '#ff4500',
  orchid: '#da70d6',
  palegoldenrod: '#eee8aa',
  palegreen: '#98fb98',
  paleturquoise: '#afeeee',
  palevioletred: '#db7093',
  papayawhip: '#ffefd5',
  peachpuff: '#ffdab9',
  peru: '#cd853f',
  pink: '#ffc0cb',
  plum: '#dda0dd',
  powderblue: '#b0e0e6',
  purple: '#800080',
  rebeccapurple: '#663399',
  red: '#ff0000',
  rosybrown: '#bc8f8f',
  royalblue: '#4169e1',
  saddlebrown: '#8b4513',
  salmon: '#fa8072',
  sandybrown: '#f4a460',
  seagreen: '#2e8b57',
  seashell: '#fff5ee',
  sienna: '#a0522d',
  silver: '#c0c0c0',
  skyblue: '#87ceeb',
  slateblue: '#6a5acd',
  slategray: '#708090',
  slategrey: '#708090',
  snow: '#fffafa',
  springgreen: '#00ff7f',
  steelblue: '#4682b4',
  tan: '#d2b48c',
  teal: '#008080',
  thistle: '#d8bfd8',
  tomato: '#ff6347',
  turquoise: '#40e0d0',
  violet: '#ee82ee',
  wheat: '#f5deb3',
  white: '#ffffff',
  whitesmoke: '#f5f5f5',
  yellow: '#ffff00',
  yellowgreen: '#9acd32'
}

const SKIP_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
  'TEMPLATE',
  'META',
  'LINK',
  'TITLE',
  'IMG',
  'BR',
  'WBR',
  'COL',
  'COLGROUP'
])

const MIN_TEXT_CONTRAST = 4.5
const TARGET_DARK_SURFACE_CONTRAST = 5.5
const TARGET_LIGHT_SURFACE_CONTRAST = 5.5
const LIGHT_SURFACE_LUMINANCE = 0.55

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)))
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n))
}

function parseHexColor(hex: string): RGBA | null {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
      a: 1
    }
  }
  if (/^[0-9a-f]{4}$/i.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
      a: parseInt(clean[3] + clean[3], 16) / 255
    }
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
      a: 1
    }
  }
  if (/^[0-9a-f]{8}$/i.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
      a: parseInt(clean.slice(6, 8), 16) / 255
    }
  }
  return null
}

// Colours in a longer style value. The length limit keeps a run of unclosed `rgb(` from being read again
// from every one of them.
const COLOR_TOKENS = /#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^()]{1,100}\)|\b[a-z]{3,20}\b/gi

function parseRgbChannel(token: string): number | null {
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = parseFloat(t.slice(0, -1))
    return Number.isFinite(pct) ? clampByte((pct / 100) * 255) : null
  }
  const num = parseFloat(t)
  return Number.isFinite(num) ? clampByte(num) : null
}

function parseAlpha(token: string | undefined): number {
  if (!token) return 1
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = parseFloat(t.slice(0, -1))
    return Number.isFinite(pct) ? clamp01(pct / 100) : 1
  }
  const num = parseFloat(t)
  return Number.isFinite(num) ? clamp01(num) : 1
}

export function parseCssColor(raw: string | null | undefined, allowBareHex = false): RGBA | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  if (!value || value === 'inherit' || value === 'initial' || value === 'unset' || value === 'currentcolor' || value.startsWith('var(')) {
    return null
  }
  if (value === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 }
  }
  if (value.startsWith('#')) {
    return parseHexColor(value)
  }
  const named = Object.hasOwn(NAMED_COLORS, value) ? NAMED_COLORS[value] : undefined
  if (named) {
    return parseHexColor(named)
  }
  if (allowBareHex && /^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(value)) {
    return parseHexColor(value)
  }

  const rgbMatch = value.match(/^rgba?\(([^)]+)\)$/)
  if (rgbMatch) {
    const body = rgbMatch[1].trim()
    let parts: string[]
    let alphaPart: string | undefined
    if (body.includes(',')) {
      parts = body.split(',').map((p) => p.trim())
      alphaPart = parts[3]
    } else {
      const [rgbSide, alphaSide] = body.split('/').map((p) => p.trim())
      parts = rgbSide.split(/\s+/)
      alphaPart = alphaSide
    }
    if (parts.length >= 3) {
      const r = parseRgbChannel(parts[0])
      const g = parseRgbChannel(parts[1])
      const b = parseRgbChannel(parts[2])
      if (r !== null && g !== null && b !== null) {
        return { r, g, b, a: parseAlpha(alphaPart) }
      }
    }
  }

  const hslMatch = value.match(/^hsla?\(([^)]+)\)$/)
  if (hslMatch) {
    const body = hslMatch[1].trim()
    let parts: string[]
    let alphaPart: string | undefined
    if (body.includes(',')) {
      parts = body.split(',').map((p) => p.trim())
      alphaPart = parts[3]
    } else {
      const [hslSide, alphaSide] = body.split('/').map((p) => p.trim())
      parts = hslSide.split(/\s+/)
      alphaPart = alphaSide
    }
    if (parts.length >= 3) {
      const h = parseFloat(parts[0])
      const s = parseFloat(parts[1])
      const l = parseFloat(parts[2])
      if (Number.isFinite(h) && Number.isFinite(s) && Number.isFinite(l)) {
        const rgb = hslToRgb(((h % 360) + 360) % 360, clamp01(s / 100), clamp01(l / 100))
        return { ...rgb, a: parseAlpha(alphaPart) }
      }
    }
  }

  return null
}

export function compositeOver(fg: RGBA, bg: RGB): RGB {
  if (fg.a >= 1) return { r: fg.r, g: fg.g, b: fg.b }
  if (fg.a <= 0) return bg
  const inv = 1 - fg.a
  return {
    r: clampByte(fg.r * fg.a + bg.r * inv),
    g: clampByte(fg.g * fg.a + bg.g * inv),
    b: clampByte(fg.b * fg.a + bg.b * inv)
  }
}

export function relativeLuminance(rgb: RGB): number {
  const linear = (channel: number) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * linear(rgb.r) + 0.7152 * linear(rgb.g) + 0.0722 * linear(rgb.b)
}

export function contrastRatio(a: RGB, b: RGB): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

export function rgbToHsl(rgb: RGB): { h: number; s: number; l: number } {
  const r = rgb.r / 255
  const g = rgb.g / 255
  const b = rgb.b / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0, l }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60
  else if (max === g) h = ((b - r) / d + 2) * 60
  else h = ((r - g) / d + 4) * 60
  return { h, s, l }
}

export function hslToRgb(h: number, s: number, l: number): RGB {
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
    r: clampByte((r + m) * 255),
    g: clampByte((g + m) * 255),
    b: clampByte((b + m) * 255)
  }
}

export function rgbToCss(rgb: RGB): string {
  return `rgb(${clampByte(rgb.r)}, ${clampByte(rgb.g)}, ${clampByte(rgb.b)})`
}

/**
 * Resolves the active dark-mode palette from CSS custom properties on `host`,
 * falling back to the theme's canonical RGB values (important for jsdom tests
 * and initial render before styles resolve).
 */
export function resolveDarkModePalette(host: HTMLElement, theme: string | null | undefined): DarkModePalette {
  const fallback = DEFAULT_DARK_PALETTES[theme || 'dark'] || DEFAULT_DARK_PALETTES.dark
  const view = host.ownerDocument.defaultView
  if (!view) return fallback
  const cs = view.getComputedStyle(host)
  const bg = parseCssColor(cs.getPropertyValue('--bg-main'))
  const text = parseCssColor(cs.getPropertyValue('--text-primary'))
  const mutedText = parseCssColor(cs.getPropertyValue('--text-secondary'))
  const accentText = parseCssColor(cs.getPropertyValue('--accent-text'))
  const borderRaw = parseCssColor(cs.getPropertyValue('--border-strong'))
  const resolvedBg = bg && bg.a > 0 ? compositeOver(bg, fallback.bg) : fallback.bg
  return {
    bg: resolvedBg,
    text: text && text.a > 0 ? compositeOver(text, resolvedBg) : fallback.text,
    mutedText: mutedText && mutedText.a > 0 ? compositeOver(mutedText, resolvedBg) : fallback.mutedText,
    accentText: accentText && accentText.a > 0 ? compositeOver(accentText, resolvedBg) : fallback.accentText,
    border: borderRaw && borderRaw.a > 0 ? compositeOver(borderRaw, resolvedBg) : fallback.border
  }
}

/**
 * Extracts a representative average color from CSS gradient(...) strings
 * so buttons/banners styled solely with gradients are recognized as light or dark surfaces.
 */
function parseGradientColor(bgImage: string): RGBA | null {
  if (!bgImage || !/gradient\s*\(/i.test(bgImage)) return null
  const tokens = bgImage.match(COLOR_TOKENS)
  if (!tokens) return null
  const colors: RGBA[] = []
  for (const token of tokens) {
    const parsed = parseCssColor(token)
    if (parsed && parsed.a > 0) colors.push(parsed)
  }
  if (colors.length === 0) return null
  const sum = colors.reduce(
    (acc, c) => ({ r: acc.r + c.r, g: acc.g + c.g, b: acc.b + c.b, a: acc.a + c.a }),
    { r: 0, g: 0, b: 0, a: 0 }
  )
  return {
    r: clampByte(sum.r / colors.length),
    g: clampByte(sum.g / colors.length),
    b: clampByte(sum.b / colors.length),
    a: clamp01(sum.a / colors.length)
  }
}

/**
 * Adjusts `fg` so that it achieves WCAG AA contrast against `bg`, preserving hue
 * for chromatic colors and snapping neutral dark/light text cleanly to crisp ink.
 */
export function adjustColorForContrast(fg: RGB, bg: RGB, palette: DarkModePalette): RGB {
  if (contrastRatio(fg, bg) >= MIN_TEXT_CONTRAST) return fg

  const isLightSurface = contrastRatio(DARK_INK, bg) >= contrastRatio(LIGHT_INK, bg)
  const { h, s, l } = rgbToHsl(fg)

  if (!isLightSurface) {
    // Dark surface: we need light, readable text
    if (s < 0.14 || l < 0.08) {
      // Neutral dark text (e.g. #000, #222, #333) -> crisp theme primary text;
      // mid-dark gray (e.g. #555, #666) -> theme muted text if it clears contrast
      const preferred = l < 0.28 ? palette.text : palette.mutedText
      if (contrastRatio(preferred, bg) >= MIN_TEXT_CONTRAST) return preferred
      return contrastRatio(palette.text, bg) >= MIN_TEXT_CONTRAST ? palette.text : LIGHT_INK
    }

    // Chromatic dark color (e.g. #0000ee link blue, #1f497d Outlook navy): preserve hue, lift lightness
    const sAdj = Math.min(s, 0.85)
    let lo = Math.max(l, 0.5)
    let hi = 0.96
    let best = hslToRgb(h, sAdj, hi)
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2
      const candidate = hslToRgb(h, sAdj, mid)
      if (contrastRatio(candidate, bg) >= TARGET_DARK_SURFACE_CONTRAST) {
        best = candidate
        hi = mid
      } else {
        lo = mid
      }
    }
    return contrastRatio(best, bg) >= MIN_TEXT_CONTRAST ? best : palette.text
  }

  // Light surface: we need dark, readable text
  if (s < 0.22 && l > 0.72) {
    // Inherited light theme text (e.g. #eef2f9 on white card) -> crisp dark ink
    return DARK_INK
  }

  // Chromatic light color (e.g. inherited dark-mode link blue #60a5fa on white card)
  // or light gray (e.g. #aaaaaa on white): preserve hue, lower lightness
  const sAdj = s >= 0.15 ? Math.min(Math.max(s, 0.55), 0.88) : s
  let lo = 0.12
  let hi = Math.min(l, 0.52)
  let best = hslToRgb(h, sAdj, lo)
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) / 2
    const candidate = hslToRgb(h, sAdj, mid)
    if (contrastRatio(candidate, bg) >= TARGET_LIGHT_SURFACE_CONTRAST) {
      best = candidate
      lo = mid
    } else {
      hi = mid
    }
  }
  return contrastRatio(best, bg) >= MIN_TEXT_CONTRAST ? best : DARK_INK
}

const REAL_BG_IMAGE_URL_RE = /url\((?!['"]?blocked:)/i

function hasElementBackgroundImage(el: HTMLElement, computed: CSSStyleDeclaration | null): boolean {
  const bgAttr = el.getAttribute('background')
  if (bgAttr && bgAttr.trim() && !/^blocked:/i.test(bgAttr.trim())) return true

  const candidates = [computed?.backgroundImage, el.style.backgroundImage, el.style.background]
  for (const val of candidates) {
    if (val && val !== 'none' && REAL_BG_IMAGE_URL_RE.test(val)) {
      return true
    }
  }
  return false
}

function readElementOwnBackground(el: HTMLElement, computed: CSSStyleDeclaration | null): RGBA | null {
  const fromComputed = parseCssColor(computed?.backgroundColor)
  if (fromComputed && fromComputed.a > 0) return fromComputed

  const fromInlineBgColor = parseCssColor(el.style.backgroundColor)
  if (fromInlineBgColor && fromInlineBgColor.a > 0) return fromInlineBgColor

  // Legacy HTML bgcolor attribute (e.g. <table bgcolor="#ffffff"> or bgcolor="ffffff")
  const bgcolorAttr = el.getAttribute('bgcolor')
  if (bgcolorAttr) {
    const fromAttr = parseCssColor(bgcolorAttr, true)
    if (fromAttr && fromAttr.a > 0) return fromAttr
  }

  // Fallback for shorthand `style="background: #fff ..."` in environments where
  // getComputedStyle may not expand the shorthand (e.g. jsdom)
  if (el.style.background) {
    const tokens = el.style.background.match(COLOR_TOKENS)
    if (tokens) {
      for (const token of tokens) {
        const parsed = parseCssColor(token)
        if (parsed && parsed.a > 0) return parsed
      }
    }
  }

  const bgImage = computed?.backgroundImage || el.style.backgroundImage || el.style.background
  if (bgImage && bgImage !== 'none') {
    const grad = parseGradientColor(bgImage)
    if (grad && grad.a > 0) return grad
  }

  return null
}

function readElementForeground(
  el: HTMLElement,
  computed: CSSStyleDeclaration | null,
  inheritedColor: RGB,
  palette: DarkModePalette
): RGBA {
  // Legacy <font color="..."> attribute
  if (el.tagName === 'FONT') {
    const fontColorAttr = el.getAttribute('color')
    if (fontColorAttr) {
      const fromFont = parseCssColor(fontColorAttr, true)
      if (fromFont) return fromFont
    }
  }

  const fromInline = parseCssColor(el.style.color)
  if (fromInline) return fromInline

  const fromComputed = parseCssColor(computed?.color)
  if (fromComputed) return fromComputed

  // Fallback when computed color is unresolved (e.g. CSS var() in jsdom)
  if (el.tagName === 'A') {
    return { ...palette.accentText, a: 1 }
  }
  return { ...inheritedColor, a: 1 }
}

const BORDER_CONTAINER_TAGS = new Set(['TABLE', 'TD', 'TH', 'DIV'])

type BorderSide = 'Top' | 'Right' | 'Bottom' | 'Left'
const BORDER_SIDES: Array<{ side: BorderSide; cssProp: string }> = [
  { side: 'Top', cssProp: 'border-top-color' },
  { side: 'Right', cssProp: 'border-right-color' },
  { side: 'Bottom', cssProp: 'border-bottom-color' },
  { side: 'Left', cssProp: 'border-left-color' }
]

function hasVisibleBorderOnSide(el: HTMLElement, computed: CSSStyleDeclaration | null, side: BorderSide): boolean {
  const styleKey = `border${side}Style` as keyof CSSStyleDeclaration
  const widthKey = `border${side}Width` as keyof CSSStyleDeclaration
  const colorKey = `border${side}Color` as keyof CSSStyleDeclaration

  const inlineStyle = (el.style[styleKey] as string) || ''
  const inlineColor = (el.style[colorKey] as string) || ''
  const inlineWidth = (el.style[widthKey] as string) || ''
  if (inlineStyle === 'none' || inlineStyle === 'hidden') return false
  if (inlineColor && (!inlineWidth || parseFloat(inlineWidth) > 0)) return true

  if (computed) {
    const csStyle = (computed[styleKey] as string) || ''
    const csWidth = parseFloat((computed[widthKey] as string) || '0')
    if (csStyle && csStyle !== 'none' && csStyle !== 'hidden' && (Number.isNaN(csWidth) || csWidth > 0)) {
      return true
    }
  }
  return false
}

function fixLowContrastBorder(
  el: HTMLElement,
  computed: CSSStyleDeclaration | null,
  effectiveBg: RGB,
  palette: DarkModePalette
): void {
  const isLightSurface = contrastRatio(DARK_INK, effectiveBg) >= contrastRatio(LIGHT_INK, effectiveBg)
  if (isLightSurface) return

  if (el.tagName === 'BLOCKQUOTE') {
    const borderLeft = parseCssColor(computed?.borderLeftColor || el.style.borderLeftColor)
    if (borderLeft && borderLeft.a > 0) {
      const composited = compositeOver(borderLeft, effectiveBg)
      if (contrastRatio(composited, effectiveBg) < 1.6) {
        el.style.setProperty('border-left-color', rgbToCss(palette.border), 'important')
      }
    }
    return
  }

  if (el.tagName === 'HR') {
    const borderTop = parseCssColor(computed?.borderTopColor || el.style.borderTopColor)
    if (borderTop && borderTop.a > 0) {
      const composited = compositeOver(borderTop, effectiveBg)
      if (contrastRatio(composited, effectiveBg) < 1.5) {
        el.style.setProperty('border-top-color', rgbToCss(palette.border), 'important')
      }
    }
    return
  }

  if (BORDER_CONTAINER_TAGS.has(el.tagName)) {
    for (const { side, cssProp } of BORDER_SIDES) {
      if (!hasVisibleBorderOnSide(el, computed, side)) continue
      const colorKey = `border${side}Color` as keyof CSSStyleDeclaration
      const rawColor = (computed?.[colorKey] as string) || (el.style[colorKey] as string)
      const parsed = parseCssColor(rawColor)
      if (!parsed || parsed.a <= 0) continue
      const composited = compositeOver(parsed, effectiveBg)
      const ratio = contrastRatio(composited, effectiveBg)
      const lum = relativeLuminance(composited)
      // Lift invisible dark borders and soften glaring near-white gridlines on dark surfaces
      if (ratio < 1.5 || lum > 0.65) {
        el.style.setProperty(cssProp, rgbToCss(palette.border), 'important')
      }
    }
  }
}

function parseColorFromInlineStyleText(styleText: string | undefined): RGBA | null {
  if (!styleText) return null
  const bgColorMatch = styleText.match(/background-color\s*:\s*([^;]+)/i)
  if (bgColorMatch) {
    const parsed = parseCssColor(bgColorMatch[1].replace(/!important/i, '').trim())
    if (parsed && parsed.a > 0) return parsed
  }
  const bgShortMatch = styleText.match(/(?:^|;)\s*background\s*:\s*([^;]+)/i)
  if (bgShortMatch) {
    const tokens = bgShortMatch[1].match(COLOR_TOKENS)
    if (tokens) {
      for (const token of tokens) {
        const parsed = parseCssColor(token)
        if (parsed && parsed.a > 0) return parsed
      }
    }
  }
  return null
}

function parsePixelWidth(el: HTMLElement): number {
  const widthAttr = el.getAttribute('width')
  if (widthAttr && /^\d+(?:\.\d+)?(?:px)?$/i.test(widthAttr.trim())) {
    return parseFloat(widthAttr)
  }
  const inline = el.style.maxWidth || el.style.width
  if (inline && /^\d+(?:\.\d+)?px$/i.test(inline.trim())) {
    return parseFloat(inline)
  }
  return 0
}

/**
 * Detects whether an email is a designed marketing/newsletter/rich HTML template
 * (explicit light page/card layout, background-image hero banners, nested/multi-column
 * presentation tables) that looks best in a softly framed light "paper card" in dark mode,
 * rather than simple correspondence/replies that adapt cleanly to the dark surface.
 */
export function isDesignedMarketingEmail(
  root: HTMLElement,
  bodyAttrs?: Record<string, string>
): boolean {
  const view = root.ownerDocument.defaultView

  // 1. Check document/body explicit light canvas background
  let hasBodyLightBg = false
  if (bodyAttrs?.bgcolor) {
    const c = parseCssColor(bodyAttrs.bgcolor, true)
    if (c && c.a > 0 && relativeLuminance(c) >= LIGHT_SURFACE_LUMINANCE) hasBodyLightBg = true
  }
  if (!hasBodyLightBg && bodyAttrs?.style) {
    const c = parseColorFromInlineStyleText(bodyAttrs.style)
    if (c && relativeLuminance(c) >= LIGHT_SURFACE_LUMINANCE) hasBodyLightBg = true
  }
  if (!hasBodyLightBg) {
    const rootBg = readElementOwnBackground(root, view ? view.getComputedStyle(root) : null)
    if (rootBg && rootBg.a > 0 && relativeLuminance(rootBg) >= LIGHT_SURFACE_LUMINANCE) {
      hasBodyLightBg = true
    }
  }

  let hasHeroBgImage = Boolean(
    (bodyAttrs?.background && bodyAttrs.background.trim() && !/^blocked:/i.test(bodyAttrs.background.trim())) ||
      (bodyAttrs?.style && REAL_BG_IMAGE_URL_RE.test(bodyAttrs.style))
  )

  // Check <style> blocks for explicit light body/.email-root background or url() hero banners
  const styles = root.querySelectorAll('style')
  for (const styleEl of styles) {
    const css = styleEl.textContent || ''
    if (!hasBodyLightBg) {
      const rootRuleMatch = css.match(/(?:\.email-root|\bbody\b)\s*\{([^{}]+)\}/i)
      if (rootRuleMatch) {
        const c = parseColorFromInlineStyleText(rootRuleMatch[1])
        if (c && relativeLuminance(c) >= LIGHT_SURFACE_LUMINANCE) hasBodyLightBg = true
      }
    }
    if (!hasHeroBgImage && REAL_BG_IMAGE_URL_RE.test(css)) {
      hasHeroBgImage = true
    }
  }

  let tableCount = 0
  let hasNestedTables = false
  let hasPresentationOrSizedTable = false
  let hasMultiColumnRow = false
  let lightSurfaceCount = 0
  let imageCount = 0

  const stack: Array<{ el: HTMLElement; tableDepth: number }> = []
  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    if (child instanceof HTMLElement) stack.push({ el: child, tableDepth: 0 })
  }

  while (stack.length > 0) {
    const { el, tableDepth } = stack.pop()!
    const tag = el.tagName
    if (SKIP_TAGS.has(tag)) {
      if (tag === 'IMG') {
        const w = parseInt(el.getAttribute('width') || '0', 10)
        const h = parseInt(el.getAttribute('height') || '0', 10)
        // Ignore 1x1 tracking/spacer pixels
        if (!(w > 0 && w <= 2 && h > 0 && h <= 2)) {
          imageCount++
        }
      }
      continue
    }

    let nextTableDepth = tableDepth
    if (tag === 'TABLE') {
      tableCount++
      if (tableDepth > 0) hasNestedTables = true
      nextTableDepth = tableDepth + 1
      if (
        el.getAttribute('role') === 'presentation' ||
        el.hasAttribute('cellpadding') ||
        el.hasAttribute('cellspacing') ||
        parsePixelWidth(el) >= 400
      ) {
        hasPresentationOrSizedTable = true
      }
    } else if (tag === 'TR') {
      let cellCount = 0
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (c.tagName === 'TD' || c.tagName === 'TH') cellCount++
      }
      if (cellCount >= 2) hasMultiColumnRow = true
    }

    if (!hasHeroBgImage && hasElementBackgroundImage(el, null)) {
      hasHeroBgImage = true
    }

    if (tag === 'TABLE' || tag === 'TD' || tag === 'TH' || tag === 'DIV' || tag === 'SECTION' || tag === 'HEADER' || tag === 'FOOTER') {
      const ownBg = readElementOwnBackground(el, null)
      if (ownBg && ownBg.a > 0 && relativeLuminance(ownBg) >= LIGHT_SURFACE_LUMINANCE) {
        lightSurfaceCount++
      }
    }

    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      if (child instanceof HTMLElement) {
        stack.push({ el: child, tableDepth: nextTableDepth })
      }
    }
  }

  if (hasBodyLightBg && (tableCount >= 1 || lightSurfaceCount >= 1 || imageCount >= 1 || hasHeroBgImage)) {
    return true
  }
  if (hasHeroBgImage && (lightSurfaceCount >= 1 || tableCount >= 1)) {
    return true
  }
  if (hasNestedTables && lightSurfaceCount >= 1) {
    return true
  }
  if (hasMultiColumnRow && lightSurfaceCount >= 1 && (hasPresentationOrSizedTable || tableCount >= 2 || imageCount >= 1)) {
    return true
  }
  if (hasPresentationOrSizedTable && lightSurfaceCount >= 2) {
    return true
  }
  return false
}

/**
 * Convenience wrapper that parses sanitized email HTML synchronously so
 * EmailHtmlBody can determine the default dark-mode presentation with zero flicker.
 */
export function detectDesignedMarketingEmailHtml(
  sanitizedHtml: string,
  bodyAttrs?: Record<string, string>
): boolean {
  if (!sanitizedHtml || typeof DOMParser === 'undefined') return false
  const doc = new DOMParser().parseFromString(`<div class="email-root">${sanitizedHtml}</div>`, 'text/html')
  const root = doc.body.firstElementChild as HTMLElement | null
  if (!root) return false
  return isDesignedMarketingEmail(root, bodyAttrs)
}

/**
 * Walks an email's rendered DOM inside its Shadow DOM in dark mode and fixes
 * unreadable foreground/background combinations (both white-on-white cards and
 * dark-on-dark transparent text) while preserving intentional high-contrast
 * styling (dark buttons with white text, brand badges, background-image hero
 * banners, images, etc.).
 *
 * Uses an iterative stack with no arbitrary node cap so long threads stay
 * readable all the way to the bottom.
 *
 * Returns the number of elements whose color was adjusted.
 */
export function normalizeEmailDarkMode(root: HTMLElement, palette: DarkModePalette): number {
  const view = root.ownerDocument.defaultView
  let adjustedCount = 0

  interface WalkFrame {
    el: HTMLElement
    parentBg: RGB
    parentColor: RGB
    parentInsideBgImage: boolean
  }

  const stack: WalkFrame[] = [
    { el: root, parentBg: palette.bg, parentColor: palette.text, parentInsideBgImage: false }
  ]

  while (stack.length > 0) {
    const { el, parentBg, parentColor, parentInsideBgImage } = stack.pop()!
    if (SKIP_TAGS.has(el.tagName)) continue

    const computed = view ? view.getComputedStyle(el) : null
    if (computed && computed.display === 'none') continue

    const ownBg = readElementOwnBackground(el, computed)
    const effectiveBg = ownBg ? compositeOver(ownBg, parentBg) : parentBg

    const ownBgImage = hasElementBackgroundImage(el, computed)
    const effectiveInsideBgImage = ownBgImage
      ? true
      : ownBg && ownBg.a >= 0.85
        ? false
        : parentInsideBgImage

    if (el.tagName === 'HR') {
      fixLowContrastBorder(el, computed, effectiveBg, palette)
      continue
    }

    const fgRgba = readElementForeground(el, computed, parentColor, palette)
    let effectiveColor = parentColor

    // Never invert text over a CSS/HTML background-image hero banner — we cannot know
    // the photo's pixel luminance and inverting light-over-photo text destroys readability.
    if (!effectiveInsideBgImage && fgRgba.a > 0) {
      const fgRgb = compositeOver(fgRgba, effectiveBg)
      if (contrastRatio(fgRgb, effectiveBg) < MIN_TEXT_CONTRAST) {
        const adjusted = adjustColorForContrast(fgRgb, effectiveBg, palette)
        el.style.setProperty('color', rgbToCss(adjusted), 'important')
        effectiveColor = adjusted
        adjustedCount++
      } else {
        effectiveColor = fgRgb
      }
    } else if (fgRgba.a > 0) {
      effectiveColor = compositeOver(fgRgba, effectiveBg)
    }

    if (el.tagName === 'BLOCKQUOTE' || BORDER_CONTAINER_TAGS.has(el.tagName)) {
      fixLowContrastBorder(el, computed, effectiveBg, palette)
    }

    // Push children in reverse order so we process DOM in document order
    const children: HTMLElement[] = []
    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      if (child instanceof HTMLElement) children.push(child)
    }
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({
        el: children[i],
        parentBg: effectiveBg,
        parentColor: effectiveColor,
        parentInsideBgImage: effectiveInsideBgImage
      })
    }
  }

  return adjustedCount
}
