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

const MAX_COLOR_CACHE_SIZE = 1024
const MAX_BARE_HEX_COLOR_CACHE_SIZE = 256
const MAX_RGB_CSS_CACHE_SIZE = 512
const MAX_ADJUST_PALETTE_CACHES = 8
const MAX_ADJUST_COLOR_CACHE_SIZE = 512
const MAX_INLINE_STYLE_CACHE_SIZE = 1024
const MAX_ANALYZED_STYLE_RULES = 40

// Precomputed 256-entry sRGB -> linear luminance lookup table (exact match to WCAG formula)
const SRGB_LUMINANCE_LUT = new Float64Array(256)
for (let i = 0; i < 256; i++) {
  const s = i / 255
  SRGB_LUMINANCE_LUT[i] = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

const TRANSPARENT_RGBA: RGBA = { r: 0, g: 0, b: 0, a: 0 }

const cssColorCache = new Map<string, RGBA | null>()
const bareHexColorCache = new Map<string, RGBA | null>()
const rgbCssCache = new Map<number, string>()
const adjustPaletteCaches = new Map<string, Map<number, RGB>>()

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(key, value)
}

function packRgb(rgb: RGB): number {
  return ((rgb.r & 255) << 16) | ((rgb.g & 255) << 8) | (rgb.b & 255)
}

function isByteInt(n: number): boolean {
  return n >= 0 && n <= 255 && (n | 0) === n
}

function getPaletteAdjustCache(palette: DarkModePalette): Map<number, RGB> {
  const key = `${packRgb(palette.text)}:${packRgb(palette.mutedText)}`
  let cache = adjustPaletteCaches.get(key)
  if (!cache) {
    cache = new Map<number, RGB>()
    setBoundedCache(adjustPaletteCaches, key, cache, MAX_ADJUST_PALETTE_CACHES)
  }
  return cache
}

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

function parseCssColorUncached(value: string, allowBareHex: boolean): RGBA | null {
  if (!value || value === 'inherit' || value === 'initial' || value === 'unset' || value === 'currentcolor' || value.startsWith('var(')) {
    return null
  }
  if (value === 'transparent') {
    return TRANSPARENT_RGBA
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

/** Internal read-only cached parser (returned object must not be mutated). */
function parseCssColorInternal(raw: string | null | undefined, allowBareHex = false): RGBA | null {
  if (!raw) return null
  const cache = allowBareHex ? bareHexColorCache : cssColorCache
  const cached = cache.get(raw)
  if (cached !== undefined) return cached

  const value = raw.trim().toLowerCase()
  const parsed = parseCssColorUncached(value, allowBareHex)
  setBoundedCache(
    cache,
    raw,
    parsed,
    allowBareHex ? MAX_BARE_HEX_COLOR_CACHE_SIZE : MAX_COLOR_CACHE_SIZE
  )
  return parsed
}

export function parseCssColor(raw: string | null | undefined, allowBareHex = false): RGBA | null {
  const parsed = parseCssColorInternal(raw, allowBareHex)
  return parsed ? { r: parsed.r, g: parsed.g, b: parsed.b, a: parsed.a } : null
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

function linearizeSrgbChannel(channel: number): number {
  if (isByteInt(channel)) return SRGB_LUMINANCE_LUT[channel]
  const s = channel / 255
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}

export function relativeLuminance(rgb: RGB): number {
  return (
    0.2126 * linearizeSrgbChannel(rgb.r) +
    0.7152 * linearizeSrgbChannel(rgb.g) +
    0.0722 * linearizeSrgbChannel(rgb.b)
  )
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
  const r = clampByte(rgb.r)
  const g = clampByte(rgb.g)
  const b = clampByte(rgb.b)
  const key = (r << 16) | (g << 8) | b
  const cached = rgbCssCache.get(key)
  if (cached !== undefined) return cached
  const css = `rgb(${r}, ${g}, ${b})`
  setBoundedCache(rgbCssCache, key, css, MAX_RGB_CSS_CACHE_SIZE)
  return css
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
  const bg = parseCssColorInternal(cs.getPropertyValue('--bg-main'))
  const text = parseCssColorInternal(cs.getPropertyValue('--text-primary'))
  const mutedText = parseCssColorInternal(cs.getPropertyValue('--text-secondary'))
  const accentText = parseCssColorInternal(cs.getPropertyValue('--accent-text'))
  const borderRaw = parseCssColorInternal(cs.getPropertyValue('--border-strong'))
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
    const parsed = parseCssColorInternal(token)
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

function adjustColorForContrastUncached(fg: RGB, bg: RGB, palette: DarkModePalette): RGB {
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

function adjustColorForContrastInternal(
  fg: RGB,
  bg: RGB,
  palette: DarkModePalette,
  cache: Map<number, RGB>
): RGB {
  if (
    isByteInt(fg.r) &&
    isByteInt(fg.g) &&
    isByteInt(fg.b) &&
    isByteInt(bg.r) &&
    isByteInt(bg.g) &&
    isByteInt(bg.b)
  ) {
    // Exact 48-bit integer key (< Number.MAX_SAFE_INTEGER) with zero string allocation
    const key = packRgb(fg) * 16777216 + packRgb(bg)
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const computed = adjustColorForContrastUncached(fg, bg, palette)
    setBoundedCache(cache, key, computed, MAX_ADJUST_COLOR_CACHE_SIZE)
    return computed
  }
  return adjustColorForContrastUncached(fg, bg, palette)
}

/**
 * Adjusts `fg` so that it achieves WCAG AA contrast against `bg`, preserving hue
 * for chromatic colors and snapping neutral dark/light text cleanly to crisp ink.
 */
export function adjustColorForContrast(fg: RGB, bg: RGB, palette: DarkModePalette): RGB {
  const adjusted = adjustColorForContrastInternal(fg, bg, palette, getPaletteAdjustCache(palette))
  return { r: adjusted.r, g: adjusted.g, b: adjusted.b }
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
  const fromComputed = parseCssColorInternal(computed?.backgroundColor)
  if (fromComputed && fromComputed.a > 0) return fromComputed

  const fromInlineBgColor = parseCssColorInternal(el.style.backgroundColor)
  if (fromInlineBgColor && fromInlineBgColor.a > 0) return fromInlineBgColor

  // Legacy HTML bgcolor attribute (e.g. <table bgcolor="#ffffff"> or bgcolor="ffffff")
  const bgcolorAttr = el.getAttribute('bgcolor')
  if (bgcolorAttr) {
    const fromAttr = parseCssColorInternal(bgcolorAttr, true)
    if (fromAttr && fromAttr.a > 0) return fromAttr
  }

  // Fallback for shorthand `style="background: #fff ..."` in environments where
  // getComputedStyle may not expand the shorthand (e.g. jsdom)
  if (el.style.background) {
    const tokens = el.style.background.match(COLOR_TOKENS)
    if (tokens) {
      for (const token of tokens) {
        const parsed = parseCssColorInternal(token)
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

const BORDER_CONTAINER_TAGS = new Set(['TABLE', 'TD', 'TH', 'DIV'])

type BorderSide = 'Top' | 'Right' | 'Bottom' | 'Left'

interface BorderSideMeta {
  side: BorderSide
  cssProp: string
  styleKey: 'borderTopStyle' | 'borderRightStyle' | 'borderBottomStyle' | 'borderLeftStyle'
  widthKey: 'borderTopWidth' | 'borderRightWidth' | 'borderBottomWidth' | 'borderLeftWidth'
  colorKey: 'borderTopColor' | 'borderRightColor' | 'borderBottomColor' | 'borderLeftColor'
}

const BORDER_SIDES: readonly BorderSideMeta[] = [
  {
    side: 'Top',
    cssProp: 'border-top-color',
    styleKey: 'borderTopStyle',
    widthKey: 'borderTopWidth',
    colorKey: 'borderTopColor'
  },
  {
    side: 'Right',
    cssProp: 'border-right-color',
    styleKey: 'borderRightStyle',
    widthKey: 'borderRightWidth',
    colorKey: 'borderRightColor'
  },
  {
    side: 'Bottom',
    cssProp: 'border-bottom-color',
    styleKey: 'borderBottomStyle',
    widthKey: 'borderBottomWidth',
    colorKey: 'borderBottomColor'
  },
  {
    side: 'Left',
    cssProp: 'border-left-color',
    styleKey: 'borderLeftStyle',
    widthKey: 'borderLeftWidth',
    colorKey: 'borderLeftColor'
  }
]

function hasVisibleBorderOnSide(
  el: HTMLElement,
  computed: CSSStyleDeclaration | null,
  sideMeta: BorderSideMeta
): boolean {
  const { styleKey, widthKey, colorKey } = sideMeta

  const inlineStyle = (el.style[styleKey] as string) || ''
  if (inlineStyle === 'none' || inlineStyle === 'hidden') return false
  const inlineColor = (el.style[colorKey] as string) || ''
  if (inlineColor) {
    const inlineWidth = (el.style[widthKey] as string) || ''
    if (!inlineWidth || parseFloat(inlineWidth) > 0) return true
  }

  if (computed) {
    const csStyle = (computed[styleKey] as string) || ''
    // Check border*Style BEFORE ever reading layout-dependent computed.border*Width
    if (!csStyle || csStyle === 'none' || csStyle === 'hidden') return false
    const csWidth = parseFloat((computed[widthKey] as string) || '0')
    if (Number.isNaN(csWidth) || csWidth > 0) {
      return true
    }
  }
  return false
}

function collectLowContrastBorderWrites(
  el: HTMLElement,
  computed: CSSStyleDeclaration | null,
  effectiveBg: RGB,
  borderCss: string,
  writeEls: HTMLElement[],
  writeProps: string[],
  writeValues: string[]
): void {
  const isLightSurface = contrastRatio(DARK_INK, effectiveBg) >= contrastRatio(LIGHT_INK, effectiveBg)
  if (isLightSurface) return

  if (el.tagName === 'BLOCKQUOTE') {
    const inlineStyle = el.style.borderLeftStyle
    if (inlineStyle === 'none' || inlineStyle === 'hidden') return
    if (computed) {
      const csStyle = computed.borderLeftStyle
      if (csStyle === 'none' || csStyle === 'hidden') return
    }
    const borderLeft = parseCssColorInternal(computed?.borderLeftColor || el.style.borderLeftColor)
    if (borderLeft && borderLeft.a > 0) {
      const composited = compositeOver(borderLeft, effectiveBg)
      if (contrastRatio(composited, effectiveBg) < 1.6) {
        writeEls.push(el)
        writeProps.push('border-left-color')
        writeValues.push(borderCss)
      }
    }
    return
  }

  if (el.tagName === 'HR') {
    const inlineStyle = el.style.borderTopStyle
    if (inlineStyle === 'none' || inlineStyle === 'hidden') return
    if (computed) {
      const csStyle = computed.borderTopStyle
      if (csStyle === 'none' || csStyle === 'hidden') return
    }
    const borderTop = parseCssColorInternal(computed?.borderTopColor || el.style.borderTopColor)
    if (borderTop && borderTop.a > 0) {
      const composited = compositeOver(borderTop, effectiveBg)
      if (contrastRatio(composited, effectiveBg) < 1.5) {
        writeEls.push(el)
        writeProps.push('border-top-color')
        writeValues.push(borderCss)
      }
    }
    return
  }

  if (BORDER_CONTAINER_TAGS.has(el.tagName)) {
    for (let i = 0; i < BORDER_SIDES.length; i++) {
      const sideMeta = BORDER_SIDES[i]
      if (!hasVisibleBorderOnSide(el, computed, sideMeta)) continue
      const rawColor = (computed?.[sideMeta.colorKey] as string) || (el.style[sideMeta.colorKey] as string)
      const parsed = parseCssColorInternal(rawColor)
      if (!parsed || parsed.a <= 0) continue
      const composited = compositeOver(parsed, effectiveBg)
      const ratio = contrastRatio(composited, effectiveBg)
      const lum = relativeLuminance(composited)
      // Lift invisible dark borders and soften glaring near-white gridlines on dark surfaces
      if (ratio < 1.5 || lum > 0.65) {
        writeEls.push(el)
        writeProps.push(sideMeta.cssProp)
        writeValues.push(borderCss)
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
  bodyAttrs?: Record<string, string>,
  extraStyles?: Iterable<HTMLStyleElement>
): boolean {
  const view = root.ownerDocument.defaultView

  // 1. Check document/body explicit light canvas background
  let hasBodyLightBg = false
  if (bodyAttrs?.bgcolor) {
    const c = parseCssColorInternal(bodyAttrs.bgcolor, true)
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

  // Check <style> blocks (including any <head><style> passed from an already-parsed document)
  // for explicit light body/.email-root background or url() hero banners
  const inspectStyleElement = (styleEl: HTMLStyleElement): void => {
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

  if (extraStyles) {
    for (const styleEl of extraStyles) {
      inspectStyleElement(styleEl)
    }
  }
  const styles = root.querySelectorAll('style')
  for (const styleEl of styles) {
    inspectStyleElement(styleEl)
  }

  let tableCount = 0
  let hasNestedTables = false
  let hasPresentationOrSizedTable = false
  let hasMultiColumnRow = false
  let lightSurfaceCount = 0
  let imageCount = 0

  const stack: Array<{ el: HTMLElement; tableDepth: number }> = []
  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    if (child.nodeType === 1) stack.push({ el: child as HTMLElement, tableDepth: 0 })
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
      if (hasBodyLightBg && imageCount >= 1) return true
      continue
    }

    let nextTableDepth = tableDepth
    if (tag === 'TABLE') {
      tableCount++
      if (tableDepth > 0) hasNestedTables = true
      nextTableDepth = tableDepth + 1
      if (
        !hasPresentationOrSizedTable &&
        (el.getAttribute('role') === 'presentation' ||
          el.hasAttribute('cellpadding') ||
          el.hasAttribute('cellspacing') ||
          parsePixelWidth(el) >= 400)
      ) {
        hasPresentationOrSizedTable = true
      }
    } else if (tag === 'TR' && !hasMultiColumnRow) {
      let cellCount = 0
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (c.tagName === 'TD' || c.tagName === 'TH') {
          cellCount++
          if (cellCount >= 2) {
            hasMultiColumnRow = true
            break
          }
        }
      }
    }

    const rawStyle = el.getAttribute('style')
    if (!hasHeroBgImage) {
      const bgAttr = el.getAttribute('background')
      if (bgAttr && bgAttr.trim() && !/^blocked:/i.test(bgAttr.trim())) {
        hasHeroBgImage = true
      } else if (rawStyle && REAL_BG_IMAGE_URL_RE.test(rawStyle)) {
        hasHeroBgImage = true
      }
    }

    if (
      tag === 'TABLE' ||
      tag === 'TD' ||
      tag === 'TH' ||
      tag === 'DIV' ||
      tag === 'SECTION' ||
      tag === 'HEADER' ||
      tag === 'FOOTER'
    ) {
      let ownBg: RGBA | null = null
      if (rawStyle) {
        ownBg = readElementOwnBackground(el, null)
      } else {
        const bgcolorAttr = el.getAttribute('bgcolor')
        if (bgcolorAttr) {
          const fromAttr = parseCssColorInternal(bgcolorAttr, true)
          if (fromAttr && fromAttr.a > 0) ownBg = fromAttr
        }
      }
      if (ownBg && ownBg.a > 0 && relativeLuminance(ownBg) >= LIGHT_SURFACE_LUMINANCE) {
        lightSurfaceCount++
      }
    }

    // All counters/flags are monotonically non-decreasing: short-circuit once any
    // designed-marketing condition is satisfied instead of walking the remaining DOM.
    if (
      (hasBodyLightBg && (tableCount >= 1 || lightSurfaceCount >= 1 || imageCount >= 1 || hasHeroBgImage)) ||
      (hasHeroBgImage && (lightSurfaceCount >= 1 || tableCount >= 1)) ||
      (hasNestedTables && lightSurfaceCount >= 1) ||
      (hasMultiColumnRow && lightSurfaceCount >= 1 && (hasPresentationOrSizedTable || tableCount >= 2 || imageCount >= 1)) ||
      (hasPresentationOrSizedTable && lightSurfaceCount >= 2)
    ) {
      return true
    }

    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      if (child.nodeType === 1) {
        stack.push({ el: child as HTMLElement, tableDepth: nextTableDepth })
      }
    }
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

interface ParsedInlineStyle {
  needsComputed: boolean
  displayNone: boolean
  color: RGBA | null
  bgColor: RGBA | null
  hasBgImage: boolean
}

const NEEDS_COMPUTED_INLINE_STYLE: ParsedInlineStyle = {
  needsComputed: true,
  displayNone: false,
  color: null,
  bgColor: null,
  hasBgImage: false
}

const EMPTY_INLINE_STYLE: ParsedInlineStyle = {
  needsComputed: false,
  displayNone: false,
  color: null,
  bgColor: null,
  hasBgImage: false
}

const inlineStyleCache = new Map<string, ParsedInlineStyle>()

const BG_SHORTHAND_NON_COLOR_KEYWORDS = new Set([
  'none',
  'scroll',
  'fixed',
  'local',
  'repeat',
  'repeat-x',
  'repeat-y',
  'no-repeat',
  'space',
  'round',
  'top',
  'bottom',
  'left',
  'right',
  'center',
  'border-box',
  'padding-box',
  'content-box',
  'auto',
  'cover',
  'contain'
])

const CSS_LENGTH_OR_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%|em|rem|pt|cm|mm|in|pc|vw|vh)?$/i
const COMPLEX_BG_VALUE_RE = /(?:url|gradient|image-set|cross-fade|element|var|calc|color-mix|light-dark)\s*\(/i
const VAR_FUNC_RE = /var\s*\(/i

function tokenizeCssValue(val: string): string[] {
  const tokens: string[] = []
  let depth = 0
  let start = -1
  for (let i = 0; i < val.length; i++) {
    const ch = val[i]
    if (ch === '(') {
      if (start === -1) start = i
      depth++
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (depth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r')) {
      if (start !== -1) {
        tokens.push(val.slice(start, i))
        start = -1
      }
    } else if (start === -1) {
      start = i
    }
  }
  if (start !== -1) tokens.push(val.slice(start))
  return tokens
}

function parseInlineStyleUncached(rawStyle: string): ParsedInlineStyle {
  if (!rawStyle.trim()) return EMPTY_INLINE_STYLE
  // Automatically fall back to read-only getComputedStyle for CSS variables, comments, or escapes
  if (rawStyle.includes('/*') || rawStyle.includes('\\') || VAR_FUNC_RE.test(rawStyle)) {
    return NEEDS_COMPUTED_INLINE_STYLE
  }

  let displayNone = false
  let displayImp = false
  let color: RGBA | null = null
  let colorImp = false
  let bgColor: RGBA | null = null
  let bgColorImp = false
  let hasBgImage = false
  let bgImageImp = false

  let quote = ''
  let parenDepth = 0
  let declStart = 0
  const len = rawStyle.length

  for (let i = 0; i <= len; i++) {
    if (i < len) {
      const ch = rawStyle[i]
      if (quote) {
        if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        continue
      }
      if (ch === '(') {
        parenDepth++
        continue
      }
      if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1)
        continue
      }
      if (ch !== ';' || parenDepth > 0) continue
    }

    const decl = rawStyle.slice(declStart, i)
    declStart = i + 1
    const colonIdx = decl.indexOf(':')
    if (colonIdx <= 0) continue

    const prop = decl.slice(0, colonIdx).trim().toLowerCase()
    const valRaw = decl.slice(colonIdx + 1).trim()
    if (!prop || !valRaw) continue

    // Automatic fallback for border-style / border-width / border shorthands / all
    if (
      prop === 'all' ||
      (prop.startsWith('border') &&
        prop !== 'border-collapse' &&
        prop !== 'border-spacing' &&
        !prop.endsWith('-radius'))
    ) {
      return NEEDS_COMPUTED_INLINE_STYLE
    }

    if (
      prop !== 'display' &&
      prop !== 'color' &&
      prop !== 'background-color' &&
      prop !== 'background-image' &&
      prop !== 'background'
    ) {
      continue
    }

    const impMatch = valRaw.match(/^(.*?)\s*!\s*important\s*$/i)
    const isImportant = Boolean(impMatch)
    const val = (impMatch ? impMatch[1] : valRaw).trim()
    if (!val) continue
    const lower = val.toLowerCase()

    if (prop === 'display') {
      if (isImportant || !displayImp) {
        displayNone = lower === 'none'
        if (isImportant) displayImp = true
      }
    } else if (prop === 'color') {
      if (isImportant || !colorImp) {
        if (lower === 'inherit' || lower === 'unset') {
          color = null
        } else if (
          lower === 'initial' ||
          lower === 'revert' ||
          lower === 'revert-layer' ||
          lower === 'currentcolor'
        ) {
          return NEEDS_COMPUTED_INLINE_STYLE
        } else {
          const parsed = parseCssColorInternal(lower)
          if (!parsed) return NEEDS_COMPUTED_INLINE_STYLE
          color = parsed
        }
        if (isImportant) colorImp = true
      }
    } else if (prop === 'background-color') {
      if (isImportant || !bgColorImp) {
        if (lower === 'transparent') {
          bgColor = TRANSPARENT_RGBA
        } else if (
          lower === 'inherit' ||
          lower === 'initial' ||
          lower === 'unset' ||
          lower === 'revert' ||
          lower === 'revert-layer' ||
          lower === 'currentcolor'
        ) {
          return NEEDS_COMPUTED_INLINE_STYLE
        } else {
          const parsed = parseCssColorInternal(lower)
          if (!parsed) return NEEDS_COMPUTED_INLINE_STYLE
          bgColor = parsed
        }
        if (isImportant) bgColorImp = true
      }
    } else if (prop === 'background-image') {
      if (isImportant || !bgImageImp) {
        if (lower === 'none' || /^url\(\s*['"]?blocked:/i.test(lower)) {
          hasBgImage = false
        } else {
          return NEEDS_COMPUTED_INLINE_STYLE
        }
        if (isImportant) bgImageImp = true
      }
    } else if (prop === 'background') {
      if (COMPLEX_BG_VALUE_RE.test(lower) || lower.includes('/')) {
        return NEEDS_COMPUTED_INLINE_STYLE
      }
      const tokens = tokenizeCssValue(lower)
      if (tokens.length === 0) continue
      let foundColor: RGBA | null = null
      for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t]
        const parsed = parseCssColorInternal(tok)
        if (parsed) {
          if (foundColor) return NEEDS_COMPUTED_INLINE_STYLE
          foundColor = parsed
        } else if (!BG_SHORTHAND_NON_COLOR_KEYWORDS.has(tok) && !CSS_LENGTH_OR_NUMBER_RE.test(tok)) {
          return NEEDS_COMPUTED_INLINE_STYLE
        }
      }
      if (isImportant || !bgColorImp) {
        bgColor = foundColor || TRANSPARENT_RGBA
        if (isImportant) bgColorImp = true
      }
      if (isImportant || !bgImageImp) {
        hasBgImage = false
        if (isImportant) bgImageImp = true
      }
    }
  }

  if (quote || parenDepth !== 0) {
    return NEEDS_COMPUTED_INLINE_STYLE
  }

  return {
    needsComputed: false,
    displayNone,
    color,
    bgColor,
    hasBgImage
  }
}

function parseInlineStyleCached(rawStyle: string): ParsedInlineStyle {
  const cached = inlineStyleCache.get(rawStyle)
  if (cached !== undefined) return cached
  const parsed = parseInlineStyleUncached(rawStyle)
  setBoundedCache(inlineStyleCache, rawStyle, parsed, MAX_INLINE_STYLE_CACHE_SIZE)
  return parsed
}

const RELEVANT_CSS_PROP_RE =
  /(?:^|[;{]\s*)(?:color|display|all|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left|inline|block))?(?:-(?:style|width|color))?)\s*:/i
const COLOR_CSS_PROP_RE = /(?:^|[;{]\s*)(?:color|all)\s*:/i
const UNSUPPORTED_AT_RULE_RE = /@(?:scope|import|container)\b/i

const EMPTY_ELEMENT_SET: ReadonlySet<Element> = new Set()

interface StylesheetAnalysis {
  fallback: boolean
  hasAnyColorRule: boolean
  styledEls: ReadonlySet<Element>
  colorMatchedEls: ReadonlySet<Element>
}

function collectEmailStyleElements(root: HTMLElement): { styles: HTMLStyleElement[]; hasExternalSheet: boolean } {
  const insideDeferredRoot = Boolean(root.closest('[data-eb-quote-deferred="true"]'))
  const rootNode = root.getRootNode()
  if (rootNode && rootNode.nodeType === 11) {
    // ShadowRoot: exclude EmailHtmlBody's own base stylesheet
    const shadow = rootNode as ShadowRoot
    const hasExternalSheet = shadow.querySelector('link[rel="stylesheet"]') !== null
    const allStyles = Array.from(shadow.querySelectorAll('style'))
    const emailStyles: HTMLStyleElement[] = []
    for (let i = 0; i < allStyles.length; i++) {
      const s = allStyles[i]
      if (s.hasAttribute('data-everybox-base-style')) continue
      if (
        s.parentNode === shadow &&
        !root.contains(s) &&
        (s.textContent || '').includes(':host') &&
        (s.textContent || '').includes('.eb-quote-content')
      ) {
        continue
      }
      // Any `<style>` left inside a deferred collapsed quote is scoped to its blockquote and cannot
      // affect visible content outside the quote, so do not let it force the visible pass out of fast path.
      if (!insideDeferredRoot && s.closest('[data-eb-quote-deferred="true"]')) continue
      emailStyles.push(s)
    }
    return { styles: emailStyles, hasExternalSheet }
  }

  if (rootNode === root.ownerDocument) {
    const doc = root.ownerDocument
    const hasExternalSheet = doc.querySelector('link[rel="stylesheet"]') !== null
    const allStyles = Array.from(doc.querySelectorAll('style'))
    return {
      styles: insideDeferredRoot
        ? allStyles
        : allStyles.filter((s) => !s.closest('[data-eb-quote-deferred="true"]')),
      hasExternalSheet
    }
  }

  const allStyles = Array.from(root.querySelectorAll('style'))
  return {
    styles: insideDeferredRoot
      ? allStyles
      : allStyles.filter((s) => !s.closest('[data-eb-quote-deferred="true"]')),
    hasExternalSheet: false
  }
}

function analyzeEmailStylesheets(root: HTMLElement, view: Window | null): StylesheetAnalysis {
  const { styles, hasExternalSheet } = collectEmailStyleElements(root)
  if (hasExternalSheet) {
    return {
      fallback: true,
      hasAnyColorRule: true,
      styledEls: EMPTY_ELEMENT_SET,
      colorMatchedEls: EMPTY_ELEMENT_SET
    }
  }
  if (styles.length === 0) {
    return {
      fallback: false,
      hasAnyColorRule: false,
      styledEls: EMPTY_ELEMENT_SET,
      colorMatchedEls: EMPTY_ELEMENT_SET
    }
  }

  let hasAnyColorRule = false
  let mustFallback = false

  for (let i = 0; i < styles.length; i++) {
    const cssText = styles[i].textContent || ''
    if (!hasAnyColorRule && COLOR_CSS_PROP_RE.test(cssText)) {
      hasAnyColorRule = true
    }
    if (UNSUPPORTED_AT_RULE_RE.test(cssText)) {
      mustFallback = true
    }
    if (cssText.trim().length > 0 && !styles[i].sheet) {
      mustFallback = true
    }
  }

  if (mustFallback) {
    return {
      fallback: true,
      hasAnyColorRule,
      styledEls: EMPTY_ELEMENT_SET,
      colorMatchedEls: EMPTY_ELEMENT_SET
    }
  }

  let totalRules = 0
  const relevantRules: Array<{ selector: string; setsColor: boolean }> = []
  let exceededOrUnsupported = false

  const visitRuleList = (rules: CSSRuleList): void => {
    for (let i = 0; i < rules.length; i++) {
      if (exceededOrUnsupported) return
      totalRules++
      if (totalRules > MAX_ANALYZED_STYLE_RULES) {
        exceededOrUnsupported = true
        return
      }
      const rule = rules[i]
      if ('selectorText' in rule && 'style' in rule) {
        const styleRule = rule as CSSStyleRule
        if ('cssRules' in styleRule && (styleRule as unknown as CSSGroupingRule).cssRules.length > 0) {
          exceededOrUnsupported = true
          return
        }
        const declText = styleRule.style.cssText || ''
        if (RELEVANT_CSS_PROP_RE.test(declText)) {
          const selector = styleRule.selectorText || ''
          if (!selector || selector.includes(':host')) {
            exceededOrUnsupported = true
            return
          }
          relevantRules.push({
            selector,
            setsColor: COLOR_CSS_PROP_RE.test(declText)
          })
        }
      } else if ('media' in rule && 'cssRules' in rule) {
        const mediaRule = rule as CSSMediaRule
        const condition =
          ('conditionText' in mediaRule && typeof mediaRule.conditionText === 'string' && mediaRule.conditionText) ||
          mediaRule.media?.mediaText ||
          ''
        if (condition && view && typeof view.matchMedia === 'function') {
          try {
            if (!view.matchMedia(condition).matches) continue
          } catch {
            // Treat unreadable media query conservatively as active
          }
        }
        visitRuleList(mediaRule.cssRules)
      } else if ('cssRules' in rule) {
        const cssText = rule.cssText || ''
        if (UNSUPPORTED_AT_RULE_RE.test(cssText)) {
          exceededOrUnsupported = true
          return
        }
        visitRuleList((rule as CSSGroupingRule).cssRules)
      } else {
        // Ignore non-matching at-rules like @keyframes, @font-face, @page, @charset, @namespace
        const ruleType = rule.type
        if (ruleType !== 2 && ruleType !== 5 && ruleType !== 6 && ruleType !== 7 && ruleType !== 10) {
          exceededOrUnsupported = true
          return
        }
      }
    }
  }

  for (let i = 0; i < styles.length; i++) {
    const sheet = styles[i].sheet
    if (!sheet) continue
    try {
      visitRuleList(sheet.cssRules)
    } catch {
      exceededOrUnsupported = true
      break
    }
    if (exceededOrUnsupported) break
  }

  if (exceededOrUnsupported) {
    return {
      fallback: true,
      hasAnyColorRule,
      styledEls: EMPTY_ELEMENT_SET,
      colorMatchedEls: EMPTY_ELEMENT_SET
    }
  }

  if (relevantRules.length === 0) {
    return {
      fallback: false,
      hasAnyColorRule: false,
      styledEls: EMPTY_ELEMENT_SET,
      colorMatchedEls: EMPTY_ELEMENT_SET
    }
  }

  const styledEls = new Set<Element>()
  const colorMatchedEls = new Set<Element>()

  for (let i = 0; i < relevantRules.length; i++) {
    const { selector, setsColor } = relevantRules[i]
    try {
      if (root.matches(selector)) {
        styledEls.add(root)
        if (setsColor) colorMatchedEls.add(root)
      }
      const matched = root.querySelectorAll(selector)
      for (let j = 0; j < matched.length; j++) {
        const el = matched[j]
        styledEls.add(el)
        if (setsColor) colorMatchedEls.add(el)
      }
    } catch {
      return {
        fallback: true,
        hasAnyColorRule,
        styledEls: EMPTY_ELEMENT_SET,
        colorMatchedEls: EMPTY_ELEMENT_SET
      }
    }
  }

  return {
    fallback: false,
    hasAnyColorRule,
    styledEls,
    colorMatchedEls
  }
}

// Tags with no UA color, background, border, or display:none rules that can safely
// use the cached inline-style fast path when no <style> rule matches them.
const FAST_PATH_SAFE_TAGS = new Set([
  'DIV',
  'P',
  'SPAN',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'MAIN',
  'NAV',
  'ASIDE',
  'CENTER',
  'ADDRESS',
  'PRE',
  'FIGURE',
  'FIGCAPTION',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'LI',
  'DL',
  'DT',
  'DD',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'CAPTION',
  'B',
  'STRONG',
  'I',
  'EM',
  'U',
  'S',
  'STRIKE',
  'DEL',
  'INS',
  'SMALL',
  'BIG',
  'SUB',
  'SUP',
  'FONT',
  'ABBR',
  'CITE',
  'CODE',
  'KBD',
  'SAMP',
  'VAR',
  'Q',
  'TIME',
  'BDI',
  'BDO',
  'NOBR',
  'TT'
])

// Elements whose UA stylesheet assigns an explicit foreground color rather than inheriting
const UA_COLORED_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'MARK'])

function rgbaEqual(a: RGBA, b: RGBA): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a
}

function rgbMatchesRgba(rgb: RGB, rgba: RGBA): boolean {
  return rgba.a >= 1 && rgb.r === rgba.r && rgb.g === rgba.g && rgb.b === rgba.b
}

function hasLegacyTableBorderAttr(table: HTMLElement): boolean {
  const borderAttr = table.getAttribute('border')
  if (borderAttr !== null) {
    const trimmed = borderAttr.trim()
    if (trimmed !== '' && trimmed !== '0') return true
  }
  return table.hasAttribute('frame') || table.hasAttribute('rules') || table.hasAttribute('bordercolor')
}

function resolveComputedForeground(
  el: HTMLElement,
  computed: CSSStyleDeclaration | null,
  effectiveBg: RGB,
  parentColor: RGB,
  parentRawColor: RGBA | null,
  parentColorMutated: boolean,
  palette: DarkModePalette,
  cssAnalysis: StylesheetAnalysis
): { fgRgba: RGBA; rawColor: RGBA | null } {
  // Legacy <font color="..."> attribute
  if (el.tagName === 'FONT') {
    const fontColorAttr = el.getAttribute('color')
    if (fontColorAttr) {
      const fromFont = parseCssColorInternal(fontColorAttr, true)
      if (fromFont) return { fgRgba: fromFont, rawColor: fromFont }
    }
  }

  const fromInline = parseCssColorInternal(el.style.color)
  if (fromInline) return { fgRgba: fromInline, rawColor: fromInline }

  const fromComputed = computed ? parseCssColorInternal(computed.color) : null
  if (el.tagName === 'A') {
    if (fromComputed) return { fgRgba: fromComputed, rawColor: fromComputed }
    return {
      fgRgba: { r: palette.accentText.r, g: palette.accentText.g, b: palette.accentText.b, a: 1 },
      rawColor: null
    }
  }

  if (!fromComputed) {
    return {
      fgRgba: { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 },
      rawColor: parentRawColor
    }
  }

  // In a strict two-phase pass, parent color mutations have not been written to the DOM yet,
  // so `fromComputed` still reflects the pre-mutation inherited color when `el` has no own
  // color rule. Detect inheritance accurately so children see the parent's post-Phase-2 color.
  if (parentColorMutated && parentRawColor && rgbaEqual(fromComputed, parentRawColor)) {
    if (UA_COLORED_TAGS.has(el.tagName)) {
      return { fgRgba: fromComputed, rawColor: fromComputed }
    }
    if (!cssAnalysis.fallback) {
      if (cssAnalysis.colorMatchedEls.has(el)) {
        return { fgRgba: fromComputed, rawColor: fromComputed }
      }
      return {
        fgRgba: { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 },
        rawColor: fromComputed
      }
    }
    if (!cssAnalysis.hasAnyColorRule) {
      return {
        fgRgba: { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 },
        rawColor: fromComputed
      }
    }
    // Complex stylesheet fallback with at least one `color` rule somewhere:
    // If parent's post-Phase-2 color fails contrast on this element's background (e.g. a dark
    // banner inside a white card), adjust against parentColor; otherwise if rawColor fails
    // contrast, use rawColor so an unmatched stylesheet rule can never leave unreadable text.
    if (contrastRatio(parentColor, effectiveBg) < MIN_TEXT_CONTRAST) {
      return {
        fgRgba: { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 },
        rawColor: fromComputed
      }
    }
    const rawRgb = compositeOver(fromComputed, effectiveBg)
    if (contrastRatio(rawRgb, effectiveBg) < MIN_TEXT_CONTRAST) {
      return { fgRgba: fromComputed, rawColor: fromComputed }
    }
    return {
      fgRgba: { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 },
      rawColor: fromComputed
    }
  }

  return { fgRgba: fromComputed, rawColor: fromComputed }
}

interface OriginalInlineStyleEntry {
  el: HTMLElement
  prop: string
  originalValue: string
  originalPriority: string
}

interface QueuedStyleWrite {
  el: HTMLElement
  prop: string
  value: string
}

interface DeferredQuoteFrame {
  parentBg: RGB
  parentColor: RGB
  parentRawColor: RGBA | null
  parentColorMutated: boolean
  parentInsideBgImage: boolean
  insideBorderedTable: boolean
}

interface WalkFrame extends DeferredQuoteFrame {
  el: HTMLElement
}

interface RootDarkModeState {
  applied: boolean
  paletteKey: string
  originals: OriginalInlineStyleEntry[]
  cachedWrites: QueuedStyleWrite[]
  adjustedCount: number
  firstChild: Element | null
  deferredFrames: WeakMap<HTMLElement, DeferredQuoteFrame>
}

const rootDarkModeState = new WeakMap<HTMLElement, RootDarkModeState>()

function getPaletteSignature(palette: DarkModePalette): string {
  return `${packRgb(palette.bg)}:${packRgb(palette.text)}:${packRgb(palette.mutedText)}:${packRgb(palette.accentText)}:${packRgb(palette.border)}`
}

function isRootDarkModeCacheValid(root: HTMLElement, state: RootDarkModeState): boolean {
  if (state.cachedWrites.length > 0) {
    return root.contains(state.cachedWrites[0].el)
  }
  return root.firstElementChild === state.firstChild
}

/**
 * Drops a cached dark-mode replay plan when overrides are NOT currently applied (e.g., after
 * expanding a previously deferred quote while viewing on a light canvas), ensuring the next
 * Light -> Dark toggle walks the newly expanded subtree.
 */
export function invalidateEmailDarkModeCache(root: HTMLElement): void {
  const state = rootDarkModeState.get(root)
  if (state && !state.applied) {
    rootDarkModeState.delete(root)
  }
}

/**
 * Restores every inline style property modified by `normalizeEmailDarkMode` under `root`
 * back to its exact original inline value and priority. Retains the cached dark-mode
 * writes in a WeakMap keyed by `root` so toggling back to dark mode with the same
 * palette replays instantly without re-walking the DOM or re-reading computed styles.
 *
 * Returns the number of restored style properties.
 */
export function clearEmailDarkModeOverrides(root: HTMLElement): number {
  const state = rootDarkModeState.get(root)
  if (!state || !state.applied) return 0

  const { originals } = state
  for (let i = 0; i < originals.length; i++) {
    const { el, prop, originalValue, originalPriority } = originals[i]
    if (originalValue) {
      el.style.setProperty(prop, originalValue, originalPriority)
    } else {
      el.style.removeProperty(prop)
    }
  }

  state.applied = false
  return originals.length
}

function runDarkModeWalk(
  walkRoot: HTMLElement,
  initialFrame: DeferredQuoteFrame,
  palette: DarkModePalette,
  deferredFrames: WeakMap<HTMLElement, DeferredQuoteFrame>
): {
  originals: OriginalInlineStyleEntry[]
  cachedWrites: QueuedStyleWrite[]
  adjustedCount: number
} {
  const view = walkRoot.ownerDocument.defaultView
  const cssAnalysis = analyzeEmailStylesheets(walkRoot, view)
  const adjustCache = getPaletteAdjustCache(palette)
  const borderCss = rgbToCss(palette.border)

  const writeEls: HTMLElement[] = []
  const writeProps: string[] = []
  const writeValues: string[] = []
  let adjustedCount = 0

  const stack: WalkFrame[] = [
    {
      el: walkRoot,
      ...initialFrame
    }
  ]

  // Phase 1: Read-only DOM traversal (zero DOM mutations)
  while (stack.length > 0) {
    const {
      el,
      parentBg,
      parentColor,
      parentRawColor,
      parentColorMutated,
      parentInsideBgImage,
      insideBorderedTable
    } = stack.pop()!
    const tag = el.tagName
    if (SKIP_TAGS.has(tag)) continue
    // Never mutate EveryBox's own quote-collapse toggle button (styled by the shadow base stylesheet)
    if (el.classList.contains('eb-quote-toggle')) continue

    const isQuoteContent = el.classList.contains('eb-quote-content')
    // Defer walking hidden collapsed quotes marked for on-expand normalization, capturing their
    // exact inherited frame so expanding later produces identical colors to an eager walk.
    if (isQuoteContent && el.hasAttribute('data-eb-quote-deferred')) {
      deferredFrames.set(el, {
        parentBg,
        parentColor,
        parentRawColor,
        parentColorMutated,
        parentInsideBgImage,
        insideBorderedTable
      })
      continue
    }

    const isTable = tag === 'TABLE'
    const nextInsideBorderedTable = isTable ? insideBorderedTable || hasLegacyTableBorderAttr(el) : insideBorderedTable
    const isBorderedTableCell = nextInsideBorderedTable && (isTable || tag === 'TD' || tag === 'TH')

    const canTryFastPath =
      el !== walkRoot &&
      !cssAnalysis.fallback &&
      !cssAnalysis.styledEls.has(el) &&
      FAST_PATH_SAFE_TAGS.has(tag) &&
      !isBorderedTableCell &&
      !el.hasAttribute('hidden') &&
      !isQuoteContent

    let parsedInline: ParsedInlineStyle | null = null
    if (canTryFastPath) {
      const rawStyle = el.getAttribute('style')
      parsedInline = rawStyle ? parseInlineStyleCached(rawStyle) : EMPTY_INLINE_STYLE
    }

    const useFastPath = parsedInline !== null && !parsedInline.needsComputed

    let effectiveBg: RGB
    let effectiveInsideBgImage: boolean
    let fgRgba: RGBA
    let elRawColor: RGBA | null
    let computed: CSSStyleDeclaration | null = null

    if (useFastPath) {
      if (parsedInline!.displayNone) continue

      let ownBg: RGBA | null = parsedInline!.bgColor && parsedInline!.bgColor.a > 0 ? parsedInline!.bgColor : null
      if (!ownBg) {
        const bgcolorAttr = el.getAttribute('bgcolor')
        if (bgcolorAttr) {
          const fromAttr = parseCssColorInternal(bgcolorAttr, true)
          if (fromAttr && fromAttr.a > 0) ownBg = fromAttr
        }
      }
      effectiveBg = ownBg ? compositeOver(ownBg, parentBg) : parentBg

      const bgAttr = el.getAttribute('background')
      const ownBgImage =
        parsedInline!.hasBgImage || Boolean(bgAttr && bgAttr.trim() && !/^blocked:/i.test(bgAttr.trim()))
      effectiveInsideBgImage = ownBgImage
        ? true
        : ownBg && ownBg.a >= 0.85
          ? false
          : parentInsideBgImage

      let ownColor: RGBA | null = null
      if (tag === 'FONT') {
        const fontColorAttr = el.getAttribute('color')
        if (fontColorAttr) {
          ownColor = parseCssColorInternal(fontColorAttr, true)
        }
      }
      if (!ownColor && parsedInline!.color) {
        ownColor = parsedInline!.color
      }

      if (ownColor) {
        fgRgba = ownColor
        elRawColor = ownColor
      } else {
        fgRgba = { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: 1 }
        elRawColor = parentRawColor
      }
    } else {
      computed = view ? view.getComputedStyle(el) : null
      // Collapsed `.eb-quote-content[hidden]` has `display: none !important` solely from our
      // quote-collapse toggle; still walk into it when non-deferred so expanding quotes after
      // a Light->Dark toggle reveals normalized, readable dark-mode text.
      if (computed && computed.display === 'none' && !isQuoteContent) continue

      const ownBg = readElementOwnBackground(el, computed)
      effectiveBg = ownBg ? compositeOver(ownBg, parentBg) : parentBg

      const ownBgImage = hasElementBackgroundImage(el, computed)
      effectiveInsideBgImage = ownBgImage
        ? true
        : ownBg && ownBg.a >= 0.85
          ? false
          : parentInsideBgImage

      if (tag === 'HR') {
        collectLowContrastBorderWrites(el, computed, effectiveBg, borderCss, writeEls, writeProps, writeValues)
        continue
      }

      const resolvedFg = resolveComputedForeground(
        el,
        computed,
        effectiveBg,
        parentColor,
        parentRawColor,
        parentColorMutated,
        palette,
        cssAnalysis
      )
      fgRgba = resolvedFg.fgRgba
      elRawColor = resolvedFg.rawColor
    }

    let effectiveColor = parentColor
    let elWroteColor = false

    // Never invert text over a CSS/HTML background-image hero banner — we cannot know
    // the photo's pixel luminance and inverting light-over-photo text destroys readability.
    if (!effectiveInsideBgImage && fgRgba.a > 0) {
      const fgRgb = compositeOver(fgRgba, effectiveBg)
      if (contrastRatio(fgRgb, effectiveBg) < MIN_TEXT_CONTRAST) {
        const adjusted = adjustColorForContrastInternal(fgRgb, effectiveBg, palette, adjustCache)
        writeEls.push(el)
        writeProps.push('color')
        writeValues.push(rgbToCss(adjusted))
        effectiveColor = adjusted
        elWroteColor = true
        adjustedCount++
      } else {
        effectiveColor = fgRgb
      }
    } else if (fgRgba.a > 0) {
      effectiveColor = compositeOver(fgRgba, effectiveBg)
    }

    if (!useFastPath && (tag === 'BLOCKQUOTE' || BORDER_CONTAINER_TAGS.has(tag))) {
      collectLowContrastBorderWrites(el, computed, effectiveBg, borderCss, writeEls, writeProps, writeValues)
    }

    const nextParentColorMutated = elRawColor !== null
      ? !rgbMatchesRgba(effectiveColor, elRawColor)
      : elWroteColor || parentColorMutated

    // Push children in reverse order so we process DOM in document order
    const firstChild = el.firstElementChild
    if (firstChild) {
      const children: HTMLElement[] = []
      for (let child: Element | null = firstChild; child; child = child.nextElementSibling) {
        if (child instanceof HTMLElement) children.push(child)
      }
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          el: children[i],
          parentBg: effectiveBg,
          parentColor: effectiveColor,
          parentRawColor: elRawColor,
          parentColorMutated: nextParentColorMutated,
          parentInsideBgImage: effectiveInsideBgImage,
          insideBorderedTable: nextInsideBorderedTable
        })
      }
    }
  }

  // Phase 2: Record original inline styles and apply all queued style mutations in one contiguous batch
  const originals: OriginalInlineStyleEntry[] = new Array(writeEls.length)
  const cachedWrites: QueuedStyleWrite[] = new Array(writeEls.length)
  for (let i = 0; i < writeEls.length; i++) {
    const el = writeEls[i]
    const prop = writeProps[i]
    const value = writeValues[i]
    originals[i] = {
      el,
      prop,
      originalValue: el.style.getPropertyValue(prop),
      originalPriority: el.style.getPropertyPriority(prop)
    }
    cachedWrites[i] = { el, prop, value }
    el.style.setProperty(prop, value, 'important')
  }

  return { originals, cachedWrites, adjustedCount }
}

function resolveInheritedDarkModeFrame(
  root: HTMLElement,
  subtree: HTMLElement,
  palette: DarkModePalette
): DeferredQuoteFrame {
  const ancestors: HTMLElement[] = []
  let cur: HTMLElement | null = subtree.parentElement
  while (cur) {
    ancestors.push(cur)
    if (cur === root) break
    cur = cur.parentElement
  }
  ancestors.reverse()

  const view = root.ownerDocument.defaultView
  let effectiveBg = palette.bg
  let effectiveColor = palette.text
  let effectiveInsideBgImage = false
  let insideBorderedTable = false

  for (let i = 0; i < ancestors.length; i++) {
    const el = ancestors[i]
    const computed = view ? view.getComputedStyle(el) : null
    const ownBg = readElementOwnBackground(el, computed)
    effectiveBg = ownBg ? compositeOver(ownBg, effectiveBg) : effectiveBg
    const ownBgImage = hasElementBackgroundImage(el, computed)
    effectiveInsideBgImage = ownBgImage
      ? true
      : ownBg && ownBg.a >= 0.85
        ? false
        : effectiveInsideBgImage
    if (el.tagName === 'TABLE' && hasLegacyTableBorderAttr(el)) {
      insideBorderedTable = true
    }
    const c = parseCssColorInternal(el.style.color) || parseCssColorInternal(computed?.color)
    if (c && c.a > 0) {
      effectiveColor = compositeOver(c, effectiveBg)
    }
  }

  return {
    parentBg: effectiveBg,
    parentColor: effectiveColor,
    parentRawColor: null,
    parentColorMutated: false,
    parentInsideBgImage: effectiveInsideBgImage,
    insideBorderedTable
  }
}

/**
 * Walks an email's rendered DOM inside its Shadow DOM in dark mode and fixes
 * unreadable foreground/background combinations (both white-on-white cards and
 * dark-on-dark transparent text) while preserving intentional high-contrast
 * styling (dark buttons with white text, brand badges, background-image hero
 * banners, images, etc.).
 *
 * Implemented as a strict two-phase read-then-write pass:
 *   Phase 1 performs all reads (computed styles, cached inline styles, luminance/contrast,
 *           and border visibility checks) with ZERO DOM mutations so Blink never triggers
 *           forced synchronous layouts mid-walk.
 *   Phase 2 records each modified element's original inline value/priority into a WeakMap
 *           and applies all queued `!important` style writes in one contiguous batch.
 *
 * Re-applying the same palette after `clearEmailDarkModeOverrides` replays the cached
 * writes directly without re-walking the DOM.
 *
 * Uses an iterative stack with no arbitrary node cap so long threads stay
 * readable all the way to the bottom.
 *
 * Returns the number of elements whose color was adjusted.
 */
export function normalizeEmailDarkMode(root: HTMLElement, palette: DarkModePalette): number {
  const paletteKey = getPaletteSignature(palette)
  const existing = rootDarkModeState.get(root)
  if (existing) {
    if (isRootDarkModeCacheValid(root, existing)) {
      if (existing.applied && existing.paletteKey === paletteKey) {
        return existing.adjustedCount
      }
      if (!existing.applied && existing.paletteKey === paletteKey) {
        const { cachedWrites } = existing
        for (let i = 0; i < cachedWrites.length; i++) {
          const { el, prop, value } = cachedWrites[i]
          el.style.setProperty(prop, value, 'important')
        }
        existing.applied = true
        return existing.adjustedCount
      }
      if (existing.applied) {
        clearEmailDarkModeOverrides(root)
      }
    } else {
      rootDarkModeState.delete(root)
    }
  }

  const deferredFrames = new WeakMap<HTMLElement, DeferredQuoteFrame>()
  const { originals, cachedWrites, adjustedCount } = runDarkModeWalk(
    root,
    {
      parentBg: palette.bg,
      parentColor: palette.text,
      parentRawColor: null,
      parentColorMutated: false,
      parentInsideBgImage: false,
      insideBorderedTable: false
    },
    palette,
    deferredFrames
  )

  rootDarkModeState.set(root, {
    applied: true,
    paletteKey,
    originals,
    cachedWrites,
    adjustedCount,
    firstChild: root.firstElementChild,
    deferredFrames
  })

  return adjustedCount
}

/**
 * Normalizes a previously deferred collapsed quote subtree (`subtree`, typically `.eb-quote-content`)
 * right after it has been made visible, merging its recorded original inline styles and cached
 * writes into `root`'s WeakMap state so subsequent Light <-> Dark toggles restore and replay it
 * seamlessly without rebuilding Shadow DOM.
 */
export function normalizeEmailDarkModeSubtree(
  root: HTMLElement,
  subtree: HTMLElement,
  palette: DarkModePalette
): number {
  const paletteKey = getPaletteSignature(palette)
  const existing = rootDarkModeState.get(root)
  if (
    !existing ||
    !existing.applied ||
    !isRootDarkModeCacheValid(root, existing) ||
    existing.paletteKey !== paletteKey
  ) {
    return normalizeEmailDarkMode(root, palette)
  }

  const savedFrame = existing.deferredFrames.get(subtree)
  existing.deferredFrames.delete(subtree)
  const initialFrame = savedFrame ?? resolveInheritedDarkModeFrame(root, subtree, palette)

  const { originals, cachedWrites, adjustedCount } = runDarkModeWalk(
    subtree,
    initialFrame,
    palette,
    existing.deferredFrames
  )

  for (let i = 0; i < originals.length; i++) {
    existing.originals.push(originals[i])
  }
  for (let i = 0; i < cachedWrites.length; i++) {
    existing.cachedWrites.push(cachedWrites[i])
  }
  existing.adjustedCount += adjustedCount

  return adjustedCount
}
