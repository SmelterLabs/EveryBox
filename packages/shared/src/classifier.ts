import { decodeHtmlEntities } from './html-entities'
import type { EmailAddress } from './types'

const AUTOMATED_LOCAL_PARTS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'notifications',
  'notification',
  'updates',
  'newsletter',
  'news',
  'digest',
  'billing',
  'receipts',
  'invoice',
  'invoices',
  'support',
  'alerts',
  'alert',
  'security',
  'automated',
  'mailer-daemon',
  'hello@',
  'team@',
  'marketing',
  'promo',
  'deals'
]

const TRUSTED_BRAND_DOMAINS: Record<string, string[]> = {
  paypal: ['paypal.com'],
  chase: ['chase.com', 'chase.co.uk', 'jpmorgan.com'],
  'bank of america': ['bankofamerica.com'],
  apple: ['apple.com'],
  google: ['google.com', 'accounts.google.com'],
  microsoft: ['microsoft.com', 'microsoftonline.com'],
  amazon: ['amazon.com', 'amazon.com.be'],
  stripe: ['stripe.com'],
  coinbase: ['coinbase.com'],
  schwab: ['schwab.com'],
  fidelity: ['fidelity.com']
}

// Where a brand's own site and mail live under a country's ending (amazon.de, amazon.co.uk). Endings sold as
// general ones (.co, .me, .io) or open to anyone (com.de) are left out: a stranger may hold the name there.
const COUNTRY_ENDINGS = new Set(
  (
    'ae at be bg ca ch cl cn cz de dk ee es fi fr gr hk hr hu ie in is it jp kr lt lu lv mx nl no nz pl pt ro rs ru sa se sg ' +
    'si sk tr tw ua uk us vn za co.id co.il co.in co.jp co.ke co.kr co.nz co.th co.uk co.za com.ar com.au com.br ' +
    'com.cn com.co com.eg com.hk com.mx com.my com.pe com.ph com.pl com.sa com.sg com.tr com.tw com.ua com.vn'
  ).split(' ')
)

// The brands that hold their name there. For others a country's site is somebody else's
const BRANDS_WITH_COUNTRY_SITES = new Set(['amazon', 'apple', 'google', 'microsoft', 'paypal'])

// Mail services that belong to a brand. Anyone can open a mailbox there, except the one the service writes from.
const BRAND_MAIL_SERVICES: Record<string, string[]> = {
  apple: ['icloud.com', 'me.com', 'mac.com'],
  microsoft: ['outlook.com', 'live.com', 'hotmail.com', 'msn.com']
}

// Brands that are ordinary words or names, and so turn up inside others: "Purchase Orders", "Jane Appleton"
const ORDINARY_WORD_BRANDS = new Set(['chase', 'apple', 'amazon', 'stripe', 'schwab', 'fidelity'])

// What a sender posing as a company puts beside its name
const COMPANY_WORDS = new Set(
  (
    'account accounts admin alert alerts auto bank banking billing business card cards care center centre checking claims client ' +
    'commercial consumer contact credit customer customers debit department deposit dept desk digital disputes email fraud freedom help ' +
    'helpdesk helpline home id inc info invoice jpmorgan loan loans login mail manhattan message messages mobile morgan mortgage ' +
    'notice notification notifications notify offer offers official online pay payment payments prime private quickpay refund refunds ' +
    'relief reward rewards sapphire savings secure security service services sign slate statement statements store support team transfer travel update updates usa ' +
    'verification verify visa web wire zelle'
  )
    .split(' ')
    .map(foldAsciiLookalikes)
)

const KNOWN_TRACKER_HOST_PREFIXES = ['trk.', 'track.', 'click.', 'open.', 'pixel.']

const KNOWN_TRACKER_URL_PATTERNS = [
  'mailtrack',
  'sendgrid.net/wf/open',
  'mandrillapp.com/track/open',
  'list-manage.com/track/open',
  'hubspotemail.net',
  'customeriomail.com',
  'postmarkapp.com',
  'klaviyomail.com',
  'awstrack.me',
  'mixmax.com',
  'superhuman.com/r/',
  'sparkpostmail.com',
  'sg-links',
  'google-analytics.com/collect'
]

const MEETING_URL_REGEX =
  /https?:\/\/(?:(?:[\w-]+\.)*zoom\.us\/j\/[^\s<>"]+|meet\.google\.com\/[a-z-]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"]+|(?:[\w-]+\.)*webex\.com\/[^\s<>"]+)/i

const AUTOMATED_SUBDOMAIN_RE =
  /^(?:email|em|e|mg|send|notify|news|newsletter|marketing|comms|alerts|updates|notifications|messages|promo|campaigns?)\.[a-z0-9-]+\.[a-z]{2,}$/i

export function classifyCategory(opts: {
  from: EmailAddress
  subject: string
  hasListUnsubscribe: boolean
  isAutoSubmitted: boolean
  isSent: boolean
}): 'people' | 'updates' {
  if (opts.isSent) return 'people'
  if (opts.hasListUnsubscribe || opts.isAutoSubmitted) return 'updates'
  const emailLower = (opts.from.email || '').toLowerCase()
  const [local = '', domain = ''] = emailLower.split('@')
  if (domain && AUTOMATED_SUBDOMAIN_RE.test(domain)) return 'updates'
  if (/^(?:email|mail|messages|notify|reminders)$/.test(local)) return 'updates'
  for (const pat of AUTOMATED_LOCAL_PARTS) {
    if (pat.endsWith('@')) {
      if (emailLower.startsWith(pat)) return 'updates'
    } else if (local === pat || local.includes(pat)) {
      return 'updates'
    }
  }
  const subj = (opts.subject || '').toLowerCase()
  if (
    /\b(receipt|order confirm|your invoice|shipping update|out for delivery|verification code|sign-in code|security alert|digest|weekly summary|newsletter|you have \d+ new (?:update|notification|alert|message)s?|upcoming transaction|budget update|account summary|statement is ready)\b/.test(
      subj
    )
  ) {
    return 'updates'
  }
  return 'people'
}

function scrubNonCodeTokens(text: string): string {
  return (
    text
      // URLs & query params (e.g., ?id=760769 or /orders/760769)
      .replace(/https?:\/\/\S+/gi, ' ')
      // Bracketed ticket / helpdesk tags like [## 760769 ##], [#760769], [Case #760769]
      .replace(/\[[^\]#]*#[^\]]*\]/g, ' ')
      // Explicit ticket/order/invoice/case/ref/tracking/account numbers (same-line only)
      .replace(
        /\b(?:ticket|case|order|invoice|receipt|ref(?:erence)?|tracking|claim|request|issue|incident|account|member|policy|confirmation[ \t]+(?:number|no\.?|id|#))(?:[ \t]+(?:no\.?|num(?:ber)?|id))?[ \t]*[#:\-]?[ \t]*\d[\d -]{2,}\b/gi,
        ' '
      )
      // CSS hex colors (#123456) and bare hashed IDs (#760769)
      .replace(/#[0-9a-f]{6}\b/gi, ' ')
      .replace(/#[ \t]*\d{4,8}\b/g, ' ')
      // US phone numbers (e.g., 555-123-4567)
      .replace(/\b\d{3}[-.]\d{3}[-.]\d{4}\b/g, ' ')
  )
}

function formatSignInCode(raw: string): string | undefined {
  const clean = raw.replace(/[\s-]/g, '')
  if (clean.length < 4 || clean.length > 8) return undefined
  if (/^(?:19|20)\d{2}$/.test(clean)) return undefined
  return clean.length === 6 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean
}

export function extractSignInCode(subject: string, bodyText: string): string | undefined {
  const safeSubject = (subject || '').slice(0, 500)
  // Real 2FA / OTP emails are never replies or forwards
  if (/^\s*(?:re|fwd?|fw)\s*:/i.test(safeSubject)) return undefined

  const headBody = (bodyText || '').slice(0, 1400)
  const combinedRaw = `${safeSubject}\n${headBody}`

  // Require explicit 2FA / OTP intent rather than generic "login" or "security" mentions
  const strongContextRegex =
    /\b(?:verification\s+code|verify\s+(?:your\s+)?(?:email|account|identity|login|sign[- ]?in)|sign[- ]?in\s+code|login\s+code|log[- ]?in\s+code|security\s+code|auth(?:entication)?\s+code|confirmation\s+code|one[- ]?time\s+(?:code|passcode|password|pin)|passcode|2fa|two[- ]?factor|multi[- ]?factor|otp|enter\s+(?:this|the)\s+(?:code|pin)|use\s+(?:this|the)\s+(?:code|pin)|your\s+(?:code|pin)\s+is|code\s+expires?\s+in)\b/i
  if (!strongContextRegex.test(combinedRaw)) return undefined

  const cleanSubject = scrubNonCodeTokens(safeSubject)
  const cleanBody = scrubNonCodeTokens(headBody)
  const cleanCombined = `${cleanSubject}\n${cleanBody}`

  // 1. Leading-code pattern: "481207 is your verification code"
  const leadingMatch = cleanCombined.match(
    /\b(\d{3}[\s-]\d{3}|\d{6,8}|\d{4})\s+is\s+your\s+(?:[a-z0-9-]+\s+){0,2}(?:code|pin|otp|passcode)\b/i
  )
  if (leadingMatch?.[1]) {
    const formatted = formatSignInCode(leadingMatch[1])
    if (formatted) return formatted
  }

  // 2. Keyword-adjacent pattern: "verification code is: 481 207" / "enter 481207"
  const nearMatch = cleanCombined.match(
    /\b(?:code|pin|otp|passcode|token)\s*(?:is\s*[:\-–—]?|[:\-–—])?\s*[*`"']?(\d{3}[\s-]\d{3}|\d{6,8}|\d{4})[*`"']?(?:\s|[.,!?)]|$)/i
  )
  if (nearMatch?.[1]) {
    const formatted = formatSignInCode(nearMatch[1])
    if (formatted) return formatted
  }

  // 3. Standalone code on its own line in the body (common centered 2FA block)
  for (const line of cleanBody.split(/\r?\n/)) {
    const lineMatch = line.match(/^\s*[*`"']?(\d{3}[\s-]\d{3}|\d{6}|\d{4})[*`"']?\s*$/)
    if (lineMatch?.[1]) {
      const formatted = formatSignInCode(lineMatch[1])
      if (formatted) return formatted
    }
  }

  // 4. Subject-line 6-digit code only when the subject itself has explicit 2FA intent
  if (strongContextRegex.test(cleanSubject)) {
    const subjMatch = cleanSubject.match(/\b(\d{3}[\s-]\d{3}|\d{6})\b/)
    if (subjMatch?.[1]) {
      const formatted = formatSignInCode(subjMatch[1])
      if (formatted) return formatted
    }
  }

  return undefined
}

// An attribute size wins over a CSS size; only a plain pixel number counts as a size
const CSS_DIMENSION = {
  width: /(?:^|;)\s*width\s*:\s*([^;]+)/i,
  height: /(?:^|;)\s*height\s*:\s*([^;]+)/i
}
const TAG_SPACE = /[\s/]/

/**
 * Reads the attributes of the tag whose name ends at `at`, the way a browser does: quoted values are
 * units, the first of two equal names counts, entities are decoded. `end` is the index after the
 * closing `>`, or -1 when the tag never closes. One pass, whatever the sender wrote.
 */
function readTagAttributes(html: string, at: number): { end: number; attributes: Map<string, string> } {
  const attributes = new Map<string, string>()
  let i = at
  while (i < html.length) {
    while (i < html.length && TAG_SPACE.test(html[i])) i++
    if (html[i] === '>') return { end: i + 1, attributes }
    const nameStart = i
    // A name may start with an equals sign
    if (html[i] === '=') i++
    while (i < html.length && html[i] !== '=' && html[i] !== '>' && !TAG_SPACE.test(html[i])) i++
    const name = html.slice(nameStart, i).toLowerCase()
    while (i < html.length && /\s/.test(html[i])) i++
    let value = ''
    if (html[i] === '=') {
      i++
      while (i < html.length && /\s/.test(html[i])) i++
      const quote = html[i]
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1)
        if (close === -1) break
        value = html.slice(i + 1, close)
        i = close + 1
      } else {
        const valueStart = i
        while (i < html.length && html[i] !== '>' && !/\s/.test(html[i])) i++
        value = html.slice(valueStart, i)
      }
    }
    if (name && !attributes.has(name)) attributes.set(name, decodeHtmlEntities(value))
  }
  return { end: -1, attributes }
}

const TRACKER_1X1_URL_RE =
  /(?:\/(?:track|tracking|open|opens|pixel|pixels|beacon|collect|imp|impression|telemetry|analytics|spy|e\/o|wf\/open|[otpx]\.gif)(?:[/?#.]|$)|[?&](?:uid|mid|eid|rid|cid|tid|sid|id|user_?id|msg_?id|email|recipient|campaign|utm_|token|hash|sig)=)/i

// Only static CDN/asset spacer filenames with no query string and no opaque or single-letter path segments
const STATIC_SPACER_FILENAME_RE =
  /\/(?:spacer|blank|clear|trans(?:parent)?|shim|divider|border|line|empty)\.(?:gif|png|jpe?g|webp|svg)$/i

const OPAQUE_PATH_SEGMENT_RE =
  /(?:^[0-9a-f]{8,}$|^[a-z0-9_-]{16,}$|(?=[a-z0-9_-]*\d)(?=[a-z0-9_-]*[a-z])[a-z0-9_-]{6,}$)/i

function isStaticLayoutSpacerUrl(src: string): boolean {
  if (src.includes('?')) return false
  const clean = src.split('#')[0]
  if (!STATIC_SPACER_FILENAME_RE.test(clean)) return false
  if (TRACKER_1X1_URL_RE.test(clean)) return false
  const pathMatch = clean.match(/^(?:https?:)?\/\/[^/]+(\/.*)$/)
  if (!pathMatch) return false
  const segments = pathMatch[1].split('/').filter(Boolean).slice(0, -1)
  return segments.every((seg) => seg.length >= 2 && seg.length <= 24 && !OPAQUE_PATH_SEGMENT_RE.test(seg))
}

export function stripTrackingPixels(html: string): { html: string; trackersBlocked: number } {
  if (!html) return { html: '', trackersBlocked: 0 }
  let count = 0
  // Whether the picture whose tag has these attributes only tells the sender that the email was opened
  const isTracker = (attributes: Map<string, string>): boolean => {
    // Real values are short; capping what the patterns read bounds their work
    const style = (attributes.get('style') ?? '').slice(0, 4096)
    const [width, height] = (['width', 'height'] as const).map((prop) => {
      const attr = attributes.get(prop)?.trim().slice(0, 64)
      const css = attr === undefined ? style.match(CSS_DIMENSION[prop])?.[1].replace(/!important/i, '').trim() : undefined
      if (attr === undefined && css === undefined) return { present: false, px: null }
      // Browsers read the number an attribute starts with, unless it is a percentage
      const numMatch =
        attr !== undefined ? attr.match(/^\+?(\d+(?:\.\d+)?)(?![\d.]*%)/) : css!.match(/^(\d+(?:\.\d+)?)(?:px)?$/i)
      return { present: true, px: numMatch ? Number(numMatch[1]) : null }
    })
    const widthIsTiny = width.px !== null && width.px <= 1
    const heightIsTiny = height.px !== null && height.px <= 1
    const is1x1 = (widthIsTiny && (!height.present || heightIsTiny)) || (heightIsTiny && !width.present)
    const isHidden = /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\D|$)/i.test(style)
    // Browsers drop line breaks and tabs inside an address and read a backslash as a slash
    const addresses = [
      (attributes.get('src') ?? '').slice(0, 4096),
      ...((attributes.get('srcset') ?? '').slice(0, 16_384).match(/[^\s,][^\s]*/g) ?? [])
    ].map((a) => a.replace(/[\t\r\n]/g, '').trim().toLowerCase())
    return (
      isHidden ||
      addresses.some((address) => {
        if (/^(?:cid|data):/.test(address)) return false
        const src = address.replace(/^[^?#]*/, (path) => path.replace(/\\/g, '/'))
        if (KNOWN_TRACKER_URL_PATTERNS.some((p) => src.includes(p))) return true
        // Tracker prefixes are matched against the host only, so /open.png on an ordinary site is kept.
        // The host is read with a pattern because the Android runtime's URL has no hostname.
        const host = src.match(/^(?:https?:)?\/\/(?:[^/?#@]*@)?([^/?#:]+)/)?.[1] ?? ''
        if (host && KNOWN_TRACKER_HOST_PREFIXES.some((prefix) => host.startsWith(prefix) || host.includes('.' + prefix))) return true
        // An entity that is still there could spell the start of a web address
        const isRemote = /^(?:https?:)?\/\//.test(src) || src.split(/[/?#]/, 1)[0].includes('&')
        return is1x1 && isRemote && !isStaticLayoutSpacerUrl(src)
      })
    )
  }

  let cleaned = ''
  let kept = 0
  // Browsers read <image> as <img>
  const openTag = /<(?:img|image)(?=[\s/>])/gi
  for (let match = openTag.exec(html); match; match = openTag.exec(html)) {
    const { end, attributes } = readTagAttributes(html, openTag.lastIndex)
    // Without a closing > the rest of the message is part of this tag
    if (end === -1) break
    if (isTracker(attributes)) {
      count += 1
      cleaned += html.slice(kept, match.index)
      kept = end
    }
    openTag.lastIndex = end
  }
  return { html: cleaned + html.slice(kept), trackersBlocked: count }
}

// Direction overrides and isolates can make the text beside them read backwards
// ("invoice<RLO>fdp.exe" reads as "invoiceexe.pdf"), and invisible characters can hide what is
// really there, so sender-written names lose them before they are stored or shown.
export function stripHiddenCharacters(text: string): string {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]/g,
    ''
  )
}

// Cyrillic and Greek letters that look like the Latin letter they are paired with
const LOOKALIKE_FROM =
  '\u0430\u0432\u0441\u0501\u0435\u04bb\u043d\u0456\u0458\u043a\u04cf\u043c\u043f\u043e\u0440\u051b\u0433\u0455\u0442\u0443\u0475\u051d\u0445' +
  '\u0410\u0412\u0421\u0415\u041d\u0406\u0408\u041a\u04c0\u041c\u041e\u0420\u051a\u0405\u0422\u0423\u0474\u051c\u0425' +
  '\u03b1\u03b2\u03b5\u03b7\u03b9\u03ba\u03bd\u03bf\u03c1\u03c4\u03c5\u03c7\u03b3\u03c9' +
  '\u0391\u0392\u0395\u0396\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a5\u03a7\u0131\u0237\u0251'
const LOOKALIKE_TO =
  'abcdehhijklmnopqrstyvwx' + 'abcehijklmopqstyvwx' + 'abenikvoptuxyw' + 'abezhikmnoptyxija'
const LATIN_LOOKALIKES: Record<string, string> = Object.fromEntries(
  Array.from(LOOKALIKE_FROM, (c, i) => [c, LOOKALIKE_TO[i]])
)

// RFC 3492 encoding of one domain label that holds a character outside ASCII
function punycodeLabel(label: string): string {
  const points = Array.from(label.toLowerCase(), (c) => c.codePointAt(0) as number)
  const basicCount = points.filter((p) => p < 0x80).length
  const digit = (d: number) => String.fromCharCode(d < 26 ? d + 97 : d + 22)
  let output = String.fromCharCode(...points.filter((p) => p < 0x80)) + (basicCount ? '-' : '')
  let n = 0x80
  let delta = 0
  let bias = 72
  let handled = basicCount
  while (handled < points.length) {
    let next = Infinity
    for (const p of points) if (p >= n && p < next) next = p
    delta += (next - n) * (handled + 1)
    n = next
    for (const p of points) {
      if (p < n) delta++
      if (p !== n) continue
      let q = delta
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
        if (q < t) break
        output += digit(t + ((q - t) % (36 - t)))
        q = Math.floor((q - t) / (36 - t))
      }
      output += digit(q)
      delta = handled === basicCount ? Math.floor(delta / 700) : Math.floor(delta / 2)
      delta += Math.floor(delta / (handled + 1))
      let k = 0
      for (; delta > 455; k += 36) delta = Math.floor(delta / 35)
      bias = k + Math.floor((36 * delta) / (delta + 38))
      delta = 0
      handled++
    }
    delta++
    n++
  }
  return 'xn--' + output
}

// An internationalised domain in its ASCII (xn--) form, so a look-alike cannot pass for the
// real name. Only labels with a character outside ASCII change, and hidden characters stay in
// the label (and so in its xn-- form) instead of being dropped. A real domain is at most 253
// characters in its ASCII form, which can be up to 500 once decoded; what is longer than that
// names no server and is cut, with every character that could mislead shown as a question mark.
export function asciiDomain(domain: string): string {
  if (domain.length > 600) return domain.slice(0, 253).replace(/[^\x21-\x7e]/g, '?') + '?'
  return domain
    .split('.')
    .map((label) => (/[^\u0000-\u007f]/.test(label) ? punycodeLabel(label) : label))
    .join('.')
}

// The domain follows the last @: what stands before an earlier one is only the mailbox name
function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1)
}

// Letters that look alike in most fonts, folded together: PayPaI, Goog1e, Arnazon
function foldAsciiLookalikes(text: string): string {
  return text.toLowerCase().replace(/[i1|]/g, 'l').replace(/0/g, 'o').replace(/rn/g, 'm')
}

// A participant as it is stored: no character in the name or address can reorder or hide the
// text beside it, and the domain is in its ASCII form
export function cleanEmailAddress(address: EmailAddress): EmailAddress {
  const email = address.email || ''
  const at = email.lastIndexOf('@')
  return {
    ...address,
    name: address.name && stripHiddenCharacters(address.name),
    email:
      at < 0
        ? stripHiddenCharacters(email)
        : stripHiddenCharacters(email.slice(0, at)) + '@' + asciiDomain(email.slice(at + 1))
  }
}

// Whether text is nothing but company words, one or several written as one: "customerservice"
function isCompanyText(text: string): boolean {
  if (text.length > 60) return false
  const ends = [true]
  for (let i = 1; i <= text.length; i++) {
    ends[i] = ends.some((ok, from) => ok && COMPANY_WORDS.has(text.slice(from, i)))
  }
  return ends[text.length]
}

// Whether a sender name, folded to the letters it looks like, claims to be a brand
function namesBrand(nameFolded: string, brand: string): boolean {
  const folded = foldAsciiLookalikes(brand)
  if (!ORDINARY_WORD_BRANDS.has(brand)) return nameFolded.includes(folded)
  const words = nameFolded.split(/[^a-z]+/).filter(Boolean)
  // "Chase" is also a first name: a full name with it and no company word is a person
  if (brand === 'chase' && words.includes(brand)) {
    const plain = nameFolded.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    const isCompanyWord = (word: string): boolean => COMPANY_WORDS.has(word.replace(/[^a-z]/g, ''))
    if (/^[a-z]+,? (?:[a-z]\.? )?[a-z'\u2019-]+$/.test(plain) && !plain.split(' ').some(isCompanyWord)) return false
  }
  return words.some((word) => {
    const at = word.indexOf(folded)
    return at >= 0 && isCompanyText(word.slice(0, at)) && isCompanyText(word.slice(at + folded.length))
  })
}

function isBrandAddress(email: string, domain: string, brand: string, brandDomains: string[]): boolean {
  if (brandDomains.some((d) => domain === d || domain.endsWith('.' + d))) return true
  const labels = domain.split('.')
  const at = labels.lastIndexOf(brand)
  if (at >= 0 && BRANDS_WITH_COUNTRY_SITES.has(brand) && COUNTRY_ENDINGS.has(labels.slice(at + 1).join('.'))) return true
  return /^no-?reply@[^@]*$/.test(email) && Boolean(BRAND_MAIL_SERVICES[brand]?.includes(domain))
}

export function detectScamWarning(from: EmailAddress, subject: string): string | undefined {
  // The name is read as it looks: compatibility forms folded, invisible characters removed and
  // Cyrillic or Greek look-alikes read as the Latin letters they imitate
  const visibleName = stripHiddenCharacters((from.name || '').normalize('NFKC').replace(/[\t\r\n]/g, ' ')).replace(/\s+/g, ' ')
  const nameFolded = foldAsciiLookalikes(Array.from(visibleName, (c) => LATIN_LOOKALIKES[c] ?? c).join(''))
  const emailLower = (from.email || '').toLowerCase()
  if (!emailLower.includes('@')) return undefined
  const domain = asciiDomain(domainOf(emailLower))
  if (!domain) return undefined

  // Check brand impersonation: display name claims major brand, domain doesn't match
  for (const [brand, allowedDomains] of Object.entries(TRUSTED_BRAND_DOMAINS)) {
    if (namesBrand(nameFolded, brand) && !isBrandAddress(emailLower, domain, brand, allowedDomains)) {
      return `Sender name mentions "${brand}" but was sent from ${domain}. Verify before clicking links.`
    }
  }

  // Punycode / IDN lookalike domain warning (a Unicode domain is in its xn-- form by now)
  if (domain.includes('xn--')) {
    return `Sender uses an internationalized punycode domain (${domain}), which can mimic a trusted address.`
  }
  if (domain.endsWith('?')) {
    return `Sender address has a domain that is too long to be real (${domain.slice(0, 60)}...).`
  }
  if (emailLower.indexOf('@') !== emailLower.lastIndexOf('@')) {
    return `Sender address has more than one @. It was sent from ${domain}.`
  }

  // Urgent wire / account suspension phishing heuristic from free webmail
  const subj = (subject || '').toLowerCase()
  const isFreeWebmail = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com'].includes(domain)
  if (
    isFreeWebmail &&
    /\b(account suspended|verify your bank|wire transfer urgent|immediate action required|unusual sign-in)\b/.test(subj)
  ) {
    return `Urgent security/financial subject sent from a personal webmail address (${domain}).`
  }

  return undefined
}

export function parseListUnsubscribe(headerValue?: string): { url?: string; mailto?: string } {
  if (!headerValue) return {}
  const bounded = headerValue.slice(0, 2000)
  const urls = Array.from(bounded.matchAll(/<([^<>]+)>/g)).map((m) => m[1].trim())
  const url = urls.find((u) => u.startsWith('http://') || u.startsWith('https://'))
  const mailto = urls.find((u) => u.startsWith('mailto:'))
  return { url, mailto }
}

export function extractMeetingUrl(text: string): string | undefined {
  if (!text) return undefined
  const match = text.match(MEETING_URL_REGEX)
  return match ? match[0] : undefined
}
