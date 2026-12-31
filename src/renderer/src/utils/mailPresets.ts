export interface MailProviderPreset {
  id: string
  label: string
  domains: string[]
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
  caldavUrl?: string
  hint?: string
  appPasswordUrl?: string
}

export const MAIL_PROVIDER_PRESETS: MailProviderPreset[] = [
  {
    id: 'gmail-imap',
    label: 'Gmail (IMAP)',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    hint: 'Your normal Gmail password does not work here. Google needs an App Password: turn on 2-Step Verification in your Google Account, create an App Password, and paste its 16 letters below.',
    appPasswordUrl: 'https://myaccount.google.com/apppasswords'
  },
  {
    id: 'icloud',
    label: 'iCloud Mail',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    caldavUrl: 'https://caldav.icloud.com',
    hint: 'Use an App-Specific Password from account.apple.com → Sign-In and Security.'
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    domains: ['yahoo.com', 'ymail.com', 'rocketmail.com'],
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 465,
    hint: 'Generate an App Password in Yahoo Account Security → Other App Passwords.'
  },
  {
    id: 'fastmail',
    label: 'Fastmail',
    domains: ['fastmail.com', 'fastmail.fm', 'fastmail.net', 'fastmail.org'],
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    caldavUrl: 'https://caldav.fastmail.com/dav/',
    hint: 'Create an App Password in Fastmail Settings → Privacy & Security → Integrations.'
  },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    domains: ['zoho.com', 'zohomail.com'],
    imapHost: 'imap.zoho.com',
    imapPort: 993,
    smtpHost: 'smtp.zoho.com',
    smtpPort: 465,
    hint: 'Enable IMAP in Zoho Mail settings; use an App Password if 2FA is enabled.'
  },
  {
    id: 'aol',
    label: 'AOL Mail',
    domains: ['aol.com', 'aim.com'],
    imapHost: 'imap.aol.com',
    imapPort: 993,
    smtpHost: 'smtp.aol.com',
    smtpPort: 465,
    hint: 'Generate an App Password in AOL Account Security.'
  },
  {
    id: 'proton',
    label: 'Proton Bridge',
    domains: ['proton.me', 'protonmail.com', 'pm.me'],
    imapHost: '127.0.0.1',
    imapPort: 1143,
    smtpHost: '127.0.0.1',
    smtpPort: 1025,
    hint: 'Requires Proton Mail Bridge running locally — use the Bridge password shown in the Bridge app.'
  },
  {
    id: 'godaddy',
    label: 'GoDaddy',
    domains: [],
    imapHost: 'imap.secureserver.net',
    imapPort: 993,
    smtpHost: 'smtpout.secureserver.net',
    smtpPort: 465,
    hint: 'For GoDaddy Workspace Email accounts (use Sign in with Microsoft if hosted on Microsoft 365).'
  },
  {
    id: 'netsol',
    label: 'Network Solutions',
    domains: [],
    imapHost: 'imap.netsolmail.com',
    imapPort: 993,
    smtpHost: 'smtp.netsolmail.com',
    smtpPort: 465
  },
  {
    id: 'custom',
    label: 'Custom IMAP',
    domains: [],
    imapHost: '',
    imapPort: 993,
    smtpHost: '',
    smtpPort: 465
  }
]

export const GOOGLE_CONSUMER_DOMAINS = ['gmail.com', 'googlemail.com'] as const
export const MICROSOFT_CONSUMER_DOMAINS = ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'] as const

export type EmailRouteHint =
  | { kind: 'google'; domain: string; gmailImapPreset: MailProviderPreset }
  | { kind: 'microsoft'; domain: string }
  | { kind: 'preset'; domain: string; preset: MailProviderPreset }
  | { kind: 'lookup'; domain: string }

export function detectPresetByEmail(email: string): MailProviderPreset | undefined {
  const domain = email.trim().toLowerCase().split('@')[1]
  if (!domain) return undefined
  return MAIL_PROVIDER_PRESETS.find((p) => p.domains.includes(domain))
}

export function getGmailImapPreset(): MailProviderPreset {
  return MAIL_PROVIDER_PRESETS.find((p) => p.id === 'gmail-imap')!
}

/**
 * Classifies a typed email address into the next onboarding step before any network/DNS lookup.
 * Returns null when the input is not a syntactically plausible email address.
 */
export function classifyEmailAddress(rawEmail: string): EmailRouteHint | null {
  const trimmed = rawEmail.trim().toLowerCase()
  const atIndex = trimmed.lastIndexOf('@')
  if (atIndex <= 0 || atIndex === trimmed.length - 1 || /\s/.test(trimmed)) return null
  const domain = trimmed.slice(atIndex + 1)
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return null

  if ((GOOGLE_CONSUMER_DOMAINS as readonly string[]).includes(domain)) {
    return { kind: 'google', domain, gmailImapPreset: getGmailImapPreset() }
  }
  if ((MICROSOFT_CONSUMER_DOMAINS as readonly string[]).includes(domain)) {
    return { kind: 'microsoft', domain }
  }
  const preset = MAIL_PROVIDER_PRESETS.find((p) => p.domains.includes(domain))
  if (preset) {
    return { kind: 'preset', domain, preset }
  }
  return { kind: 'lookup', domain }
}
