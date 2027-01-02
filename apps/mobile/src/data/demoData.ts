import {
  classifyCategory,
  extractSignInCode,
  type Account,
  type CalendarEvent,
  type InboxCategory,
  type Message
} from '@everybox/shared'

export type VoiceToneKey = 'colleague' | 'executive' | 'personal'

export type MobileSystemFolderRole = 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'junk'
/** Where a message or conversation is filed: a system folder, or a folder the person made. */
export type MobileFolderRole = MobileSystemFolderRole | 'custom'
/** The built-in mail views; an open custom folder is tracked beside this (see the store). */
export type MobileFolderView = MobileSystemFolderRole | 'starred' | 'all'

/** A folder of one account, as listed in the folder pane and the Move-to-Folder picker. */
export interface MobileFolder {
  /** Unique on this device: the account id and the folder's id on its server or desktop. */
  id: string
  accountId: string
  remoteId: string
  /** Full name, parents included ("Projects/Atlas"); this is what a move names. */
  name: string
  path: string
  role: MobileFolderRole
  parentPath: string | null
  delimiter: string
  unreadCount: number
  totalCount: number
  color: string | null
  sortOrder: number
  isPinned: boolean
}

/** A meeting invite carried by one message, as the reader's invite card shows it. */
export interface MobileInvite {
  uid: string
  summary: string
  description: string
  location: string
  meetingUrl?: string
  startIso: string
  endIso: string
  allDay: boolean
  organizerEmail?: string
  organizerName?: string
  attendees: Array<{ name?: string; email: string; status?: string }>
  attendeeCount: number
  method?: string
  status?: string
  /** The desktop's id of the calendar entry this invite matches, when it is on the calendar. */
  calendarEventId?: string
  calendarMismatch: boolean
  canRsvp: boolean
  canRemoveCancelled: boolean
  canProposeNewTime: boolean
  canForward: boolean
  /** What this person last answered from this device, shown until the next sync confirms it. */
  myResponse?: 'accepted' | 'tentative' | 'declined'
  /** Set once a cancelled meeting was taken off the calendar from this device. */
  removedFromCalendar?: boolean
}

/** A meeting the desktop's AI found in a conversation's text. */
export interface MobileImplicitEvent {
  title: string
  startIso: string
  endIso?: string
  location?: string
  confidence: number
  /** Set once the event was added to the calendar. */
  addedEventId?: string
}

export interface MobileThreadItem {
  id: string
  accountId: string
  accountColor: string
  accountIcon: Account['icon']
  accountEmail: string
  accountName: string
  group: 'Today' | 'Yesterday' | 'Earlier'
  subject: string
  snippet: string
  latestFrom: { name: string; email: string }
  initials: string
  lastMessageAt: number
  timeLabel: string
  messageCount: number
  isRead: boolean
  isStarred: boolean
  isReplied: boolean
  hasAttachments: boolean
  category: Exclude<InboxCategory, 'all'>
  folderRole: MobileFolderRole
  /** The custom folder's name when `folderRole` is `custom`. */
  folderName?: string
  /** Labels on the conversation (a Gmail label files mail without changing its folder). */
  labels?: string[]
  /** Names of every custom folder one of this conversation's messages is filed in. */
  customFolders?: string[]
  signInCode?: string
  scamWarning?: string
  listUnsubscribe?: string
  trackersBlocked: number
  implicitEvent?: MobileImplicitEvent
  aiDrafts?: Record<VoiceToneKey, string>
  messages: Array<{
    id: string
    fromName: string
    fromEmail: string
    initials: string
    toLabel: string
    toAddresses?: Array<{ name?: string; email: string }>
    ccAddresses?: Array<{ name?: string; email: string }>
    bccAddresses?: Array<{ name?: string; email: string }>
    timeLabel: string
    dateLabel: string
    sentAt?: number
    snippet: string
    body: string
    bodyHtml?: string
    isSelf?: boolean
    /** Whether the receiving mail server vouched for the sender's domain */
    senderVerified?: boolean
    folderRole?: MobileFolderRole
    folderName?: string
    labels?: string[]
    messageIdHeader?: string
    isRead?: boolean
    isStarred?: boolean
    listUnsubscribe?: string
    invite?: MobileInvite
    attachment?: { filename: string; sizeLabel: string }
    attachments?: Array<{ id?: string; filename: string; sizeLabel: string; size?: number; mimeType?: string }>
  }>
}

export interface MobileCalendarItem extends CalendarEvent {
  dayKey: 'thu' | 'fri' | 'sat'
  dayLabel: string
  startLabel: string
  endLabel: string
  durationLabel: string
}

const now = Date.now()
const hour = 3600_000
const day = 24 * hour

export const DEMO_ACCOUNTS: Account[] = [
  {
    id: 'acc-work',
    provider: 'gmail',
    name: 'Work',
    email: 'alex@northwind.example.com',
    color: '#3B82F6',
    icon: 'briefcase',
    signatureHtml: '<p>Thanks,<br/>Alex</p>',
    isEnabled: true,
    isDemo: true,
    calendarEnabled: true,
    lastSyncAt: now - 60_000,
    syncStatus: 'idle'
  },
  {
    id: 'acc-studio',
    provider: 'imap',
    name: 'Studio',
    email: 'alex@foundry.example.com',
    color: '#34C77B',
    icon: 'rocket',
    signatureHtml: '<p>— Alex</p>',
    isEnabled: true,
    isDemo: true,
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    smtpSecure: true,
    calendarEnabled: true,
    lastSyncAt: now - 120_000,
    syncStatus: 'idle'
  },
  {
    id: 'acc-personal',
    provider: 'imap',
    name: 'Personal',
    email: 'alex.rivera@example.org',
    color: '#E87A48',
    icon: 'home',
    signatureHtml: '<p>Best,<br/>Alex</p>',
    isEnabled: true,
    isDemo: true,
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    calendarEnabled: true,
    lastSyncAt: now - 180_000,
    syncStatus: 'idle'
  }
]

function buildDemoThreads(): MobileThreadItem[] {
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const demoDayStart = midnight.getTime()
  const otpBody =
    'Enter this one-time verification code to finish signing in on your Android device: 482 917. This code expires in 10 minutes.'
  const otpCode = extractSignInCode('Your sign-in verification code', otpBody) ?? '482 917'

  const mayaCategory = classifyCategory({
    from: { name: 'Maya Okafor', email: 'maya@northwind.example.com' },
    subject: 'Q4 roadmap: final review before Thursday',
    hasListUnsubscribe: false,
    isAutoSubmitted: false,
    isSent: false
  })
  const otpCategory = classifyCategory({
    from: { name: 'CloudVault Security', email: 'noreply@cloudvault.example.com' },
    subject: 'Your sign-in verification code',
    hasListUnsubscribe: false,
    isAutoSubmitted: true,
    isSent: false
  })
  const stripeCategory = classifyCategory({
    from: { name: 'Stripe Payouts', email: 'billing@payouts.example.com' },
    subject: 'Monthly payout summary — November',
    hasListUnsubscribe: true,
    isAutoSubmitted: true,
    isSent: false
  })

  return [
    {
      id: 't-roadmap',
      accountId: 'acc-work',
      accountColor: '#3B82F6',
      accountIcon: 'briefcase',
      accountEmail: 'alex@northwind.example.com',
      accountName: 'Work',
      group: 'Today',
      subject: 'Q4 roadmap: final review before Thursday',
      snippet: 'My recommendation is to ship the importer first and move migration two weeks later…',
      latestFrom: { name: 'Maya Okafor', email: 'maya@northwind.example.com' },
      initials: 'MO',
      lastMessageAt: now - 25 * 60_000,
      timeLabel: '9:18 AM',
      messageCount: 2,
      isRead: false,
      isStarred: true,
      isReplied: false,
      hasAttachments: true,
      category: mayaCategory,
      folderRole: 'inbox',
      trackersBlocked: 3,
      aiDrafts: {
        colleague:
          "Hi Maya — splitting the importer and migration makes sense. I'll review section 3 today before our 10:30 Thursday review.\n\nThanks,\nAlex",
        executive:
          "Maya — agreed on splitting importer and migration to protect the freeze. I'll sign off on section 3 today ahead of Thursday 10:30.\n\n— Alex",
        personal:
          "Hey Maya! Splitting the importer first sounds super smart — I'll read section 3 this afternoon so we're ready for Thursday!\n\nBest,\nAlex"
      },
      messages: [
        {
          id: 'm-roadmap-1',
          fromName: 'Alex Rivera',
          fromEmail: 'alex@northwind.example.com',
          initials: 'AR',
          toLabel: 'to Maya Okafor',
          timeLabel: '3:42 PM',
          dateLabel: 'Nov 24',
          snippet: 'Sharing the updated Q4 milestone table ahead of design & support review…',
          body: "Hi Maya,\n\nSharing the updated Q4 milestone table ahead of design and support review. Let me know if the migration timeline feels tight around the holiday freeze.\n\nThanks,\nAlex",
          isSelf: true
        },
        {
          id: 'm-roadmap-2',
          fromName: 'Maya Okafor',
          fromEmail: 'maya@northwind.example.com',
          initials: 'MO',
          toLabel: 'to Alex',
          timeLabel: '9:18 AM',
          dateLabel: 'Today',
          snippet: 'I folded in feedback from design and support…',
          body: "Hi Alex,\n\nI folded in feedback from design and support. My recommendation is to ship the importer first and move the migration window two weeks later to stay clear of the release freeze.\n\nCan you confirm section 3 before Thursday's 10:30 AM review?\n\nThanks,\nMaya",
          attachment: { filename: 'Q4-roadmap-v7.pdf', sizeLabel: '689 KB' }
        }
      ]
    },
    {
      id: 't-invite',
      accountId: 'acc-work',
      accountColor: '#3B82F6',
      accountIcon: 'briefcase',
      accountEmail: 'alex@northwind.example.com',
      accountName: 'Work',
      group: 'Today',
      subject: 'Invitation: Importer launch sync',
      snippet: 'Maya Okafor invited you to Importer launch sync.',
      latestFrom: { name: 'Maya Okafor', email: 'maya@northwind.example.com' },
      initials: 'MO',
      lastMessageAt: now - 40 * 60_000,
      timeLabel: '9:03 AM',
      messageCount: 1,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: true,
      category: 'people',
      folderRole: 'inbox',
      trackersBlocked: 0,
      messages: [
        {
          id: 'm-invite-1',
          fromName: 'Maya Okafor',
          fromEmail: 'maya@northwind.example.com',
          initials: 'MO',
          toLabel: 'to Alex, Devon',
          timeLabel: '9:03 AM',
          dateLabel: 'Today',
          snippet: 'Maya Okafor invited you to Importer launch sync.',
          body: 'Hi both,\n\nLet\'s walk through the importer launch checklist together before the release freeze. Agenda and notes are in the shared doc.\n\nMaya',
          attachment: { filename: 'invite.ics', sizeLabel: '2 KB' },
          invite: {
            uid: 'demo-importer-launch-sync',
            summary: 'Importer launch sync',
            description: 'Walk through the importer launch checklist before the release freeze.',
            location: 'Video call',
            meetingUrl: 'https://meet.example.com/importer-launch',
            startIso: new Date(demoDayStart + day + 11 * hour).toISOString(),
            endIso: new Date(demoDayStart + day + 11.75 * hour).toISOString(),
            allDay: false,
            organizerEmail: 'maya@northwind.example.com',
            organizerName: 'Maya Okafor',
            attendees: [
              { name: 'Alex Rivera', email: 'alex@northwind.example.com', status: 'NEEDS-ACTION' },
              { name: 'Devon Park', email: 'devon@foundry.example.com', status: 'ACCEPTED' }
            ],
            attendeeCount: 2,
            method: 'REQUEST',
            status: 'NEEDS-ACTION',
            calendarMismatch: false,
            canRsvp: true,
            canRemoveCancelled: false,
            canProposeNewTime: true,
            canForward: true
          }
        }
      ]
    },
    {
      id: 't-invite-cancelled',
      accountId: 'acc-studio',
      accountColor: '#34C77B',
      accountIcon: 'rocket',
      accountEmail: 'alex@foundry.example.com',
      accountName: 'Studio',
      group: 'Today',
      subject: 'Cancelled: Vendor pricing call',
      snippet: 'Devon Park cancelled Vendor pricing call.',
      latestFrom: { name: 'Devon Park', email: 'devon@foundry.example.com' },
      initials: 'DP',
      lastMessageAt: now - 95 * 60_000,
      timeLabel: '8:08 AM',
      messageCount: 1,
      isRead: true,
      isStarred: false,
      isReplied: false,
      hasAttachments: true,
      category: 'people',
      folderRole: 'inbox',
      trackersBlocked: 0,
      messages: [
        {
          id: 'm-invite-cancelled-1',
          fromName: 'Devon Park',
          fromEmail: 'devon@foundry.example.com',
          initials: 'DP',
          toLabel: 'to Alex',
          timeLabel: '8:08 AM',
          dateLabel: 'Today',
          snippet: 'Devon Park cancelled Vendor pricing call.',
          body: 'The vendor asked to move this to next month, so I am cancelling for now. I will send a new invite once they confirm a date.\n\nDevon',
          attachment: { filename: 'invite.ics', sizeLabel: '1 KB' },
          invite: {
            uid: 'demo-vendor-pricing-call',
            summary: 'Vendor pricing call',
            description: '',
            location: 'Conference room B',
            startIso: new Date(demoDayStart + 2 * day + 10 * hour).toISOString(),
            endIso: new Date(demoDayStart + 2 * day + 10.5 * hour).toISOString(),
            allDay: false,
            organizerEmail: 'devon@foundry.example.com',
            organizerName: 'Devon Park',
            attendees: [{ name: 'Alex Rivera', email: 'alex@foundry.example.com', status: 'ACCEPTED' }],
            attendeeCount: 1,
            method: 'CANCEL',
            status: 'CANCELLED',
            calendarEventId: 'cal-vendor-call',
            calendarMismatch: false,
            canRsvp: false,
            canRemoveCancelled: true,
            canProposeNewTime: false,
            canForward: false
          }
        }
      ]
    },
    {
      id: 't-2fa',
      accountId: 'acc-personal',
      accountColor: '#E87A48',
      accountIcon: 'home',
      accountEmail: 'alex.rivera@example.org',
      accountName: 'Personal',
      group: 'Today',
      subject: 'Your sign-in verification code',
      snippet: 'Enter this one-time verification code to finish signing in on your Android device.',
      latestFrom: { name: 'CloudVault Security', email: 'noreply@cloudvault.example.com' },
      initials: 'CV',
      lastMessageAt: now - 50 * 60_000,
      timeLabel: '8:54 AM',
      messageCount: 1,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: otpCategory,
      folderRole: 'inbox',
      signInCode: otpCode,
      trackersBlocked: 1,
      messages: [
        {
          id: 'm-2fa-1',
          fromName: 'CloudVault Security',
          fromEmail: 'noreply@cloudvault.example.com',
          initials: 'CV',
          toLabel: 'to alex.rivera@example.org',
          timeLabel: '8:54 AM',
          dateLabel: 'Today',
          snippet: otpBody,
          body: `${otpBody}\n\nIf you did not request this code, you can safely ignore this message.`
        }
      ]
    },
    {
      id: 't-brand',
      accountId: 'acc-studio',
      accountColor: '#34C77B',
      accountIcon: 'rocket',
      accountEmail: 'alex@foundry.example.com',
      accountName: 'Studio',
      group: 'Today',
      subject: 'Brand guidelines PDF & Android icon grid',
      snippet: "You: Looks crisp — let's lock the 48dp adaptive mask before Friday.",
      latestFrom: { name: 'Devon Park', email: 'devon@foundry.example.com' },
      initials: 'DP',
      lastMessageAt: now - 1.5 * hour,
      timeLabel: '8:12 AM',
      messageCount: 4,
      isRead: true,
      isStarred: false,
      isReplied: true,
      hasAttachments: true,
      category: 'people',
      folderRole: 'inbox',
      trackersBlocked: 0,
      messages: [
        {
          id: 'm-brand-1',
          fromName: 'Devon Park',
          fromEmail: 'devon@foundry.example.com',
          initials: 'DP',
          toLabel: 'to Alex',
          timeLabel: '7:48 AM',
          dateLabel: 'Today',
          snippet: 'Exported the updated Nordic Prism adaptive icon mask and monochrome layer.',
          body: "Hey Alex,\n\nExported the updated Nordic Prism adaptive icon mask and monochrome themed layer for Android 13+. Attached the latest spec PDF so you can verify safe-zone padding.\n\n— Devon",
          attachment: { filename: 'Android-Icon-Grid.pdf', sizeLabel: '1.2 MB' }
        },
        {
          id: 'm-brand-2',
          fromName: 'Alex Rivera',
          fromEmail: 'alex@foundry.example.com',
          initials: 'AR',
          toLabel: 'to Devon Park',
          timeLabel: '8:12 AM',
          dateLabel: 'Today',
          snippet: "Looks crisp — let's lock the 48dp adaptive mask before Friday.",
          body: "Looks crisp — let's lock the 48dp adaptive mask before Friday so we can ship it in the first APK build.\n\n— Alex",
          isSelf: true
        }
      ]
    },
    {
      id: 't-onboarding',
      accountId: 'acc-work',
      accountColor: '#3B82F6',
      accountIcon: 'briefcase',
      accountEmail: 'alex@northwind.example.com',
      accountName: 'Work',
      group: 'Today',
      subject: 'Customer onboarding checklist updates',
      snippet: 'Added the IMAP preset auto-detection flow for Fastmail and iCloud accounts.',
      latestFrom: { name: 'Priya Nair', email: 'priya@northwind.example.com' },
      initials: 'PN',
      lastMessageAt: now - 2.2 * hour,
      timeLabel: '7:40 AM',
      messageCount: 3,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      trackersBlocked: 2,
      aiDrafts: {
        colleague:
          "Thanks Priya — the Fastmail & iCloud preset auto-detect looks super smooth. Ready to publish this checklist once QA signs off.\n\nAlex",
        executive: "Looks solid, Priya. Approved to ship with the Phase 1 onboarding flow.\n\n— Alex",
        personal: "Awesome work Priya! That auto-detect step is going to save folks so much time.\n\nBest,\nAlex"
      },
      messages: [
        {
          id: 'm-onb-1',
          fromName: 'Priya Nair',
          fromEmail: 'priya@northwind.example.com',
          initials: 'PN',
          toLabel: 'to Alex',
          timeLabel: '7:40 AM',
          dateLabel: 'Today',
          snippet: 'Added the IMAP preset auto-detection flow for Fastmail and iCloud accounts.',
          body: "Hi Alex,\n\nAdded the IMAP preset auto-detection flow for Fastmail, iCloud, and Gmail App Password accounts into the onboarding checklist. Can you give it a quick look before we finalize docs?\n\nBest,\nPriya"
        }
      ]
    },
    {
      id: 't-pickup',
      accountId: 'acc-personal',
      accountColor: '#E87A48',
      accountIcon: 'home',
      accountEmail: 'alex.rivera@example.org',
      accountName: 'Personal',
      group: 'Yesterday',
      subject: 'Weekend dinner & airport pickup timing',
      implicitEvent: {
        title: 'Dinner with Jordan',
        startIso: new Date(demoDayStart + 2 * day + 18.5 * hour).toISOString(),
        endIso: new Date(demoDayStart + 2 * day + 20 * hour).toISOString(),
        location: 'Thai food, on the way back from the airport',
        confidence: 0.82
      },
      snippet: 'Flight lands at 4:25 PM Terminal B — text me when you head over!',
      latestFrom: { name: 'Jordan Morales', email: 'jordan@family.example.org' },
      initials: 'JM',
      lastMessageAt: now - 1 * day,
      timeLabel: 'Nov 25',
      messageCount: 2,
      isRead: false,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: 'people',
      folderRole: 'inbox',
      trackersBlocked: 0,
      messages: [
        {
          id: 'm-pick-1',
          fromName: 'Jordan Morales',
          fromEmail: 'jordan@family.example.org',
          initials: 'JM',
          toLabel: 'to Alex',
          timeLabel: '6:10 PM',
          dateLabel: 'Nov 25',
          snippet: 'Flight lands at 4:25 PM Terminal B — text me when you head over!',
          body: "Hey Alex!\n\nFlight lands at 4:25 PM Saturday at Terminal B — text me when you head over! Thinking we can grab Thai food on the way back.\n\n— Jordan"
        }
      ]
    },
    {
      id: 't-stripe',
      listUnsubscribe: '<https://payouts.example.com/unsubscribe>',
      accountId: 'acc-studio',
      accountColor: '#34C77B',
      accountIcon: 'rocket',
      accountEmail: 'alex@foundry.example.com',
      accountName: 'Studio',
      group: 'Yesterday',
      subject: 'Monthly payout summary — November',
      snippet: 'Your transfer of $4,820.00 is scheduled to arrive in your checking account.',
      latestFrom: { name: 'Stripe Payouts', email: 'billing@payouts.example.com' },
      initials: 'SP',
      lastMessageAt: now - 1.2 * day,
      timeLabel: 'Nov 25',
      messageCount: 1,
      isRead: true,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: stripeCategory,
      folderRole: 'inbox',
      trackersBlocked: 4,
      messages: [
        {
          id: 'm-str-1',
          fromName: 'Stripe Payouts',
          fromEmail: 'billing@payouts.example.com',
          initials: 'SP',
          toLabel: 'to alex@foundry.example.com',
          timeLabel: '2:05 PM',
          dateLabel: 'Nov 25',
          snippet: 'Your transfer of $4,820.00 is scheduled to arrive in your checking account.',
          body: "Hello Foundry Studio,\n\nYour November payout of $4,820.00 has been initiated and is expected to arrive in your checking account within 1–2 business days.",
          // A formatted message with a remote picture, so the picture controls can be tried in the demo
          bodyHtml:
            '<div style="font-family:sans-serif"><img src="https://images.example.com/payouts/header.png" width="240" height="48" alt="Payouts"><p>Hello Foundry Studio,</p><p>Your November payout of <b>$4,820.00</b> has been initiated and is expected to arrive in your checking account within 1–2 business days.</p></div>'
        }
      ]
    },
    {
      id: 't-trash-promo',
      accountId: 'acc-personal',
      accountColor: '#E87A48',
      accountIcon: 'home',
      accountEmail: 'alex.rivera@example.org',
      accountName: 'Personal',
      group: 'Earlier',
      subject: 'Flash clearance sale — 40% off luggage',
      snippet: 'Limited-time holiday travel deals ending midnight Sunday.',
      latestFrom: { name: 'Roam Goods', email: 'deals@roamgoods.example' },
      initials: 'RG',
      lastMessageAt: now - 3 * day,
      timeLabel: 'Nov 23',
      messageCount: 1,
      isRead: true,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: 'updates',
      folderRole: 'trash',
      trackersBlocked: 6,
      messages: [
        {
          id: 'm-tr-1',
          fromName: 'Roam Goods',
          fromEmail: 'deals@roamgoods.example',
          initials: 'RG',
          toLabel: 'to alex.rivera@example.org',
          timeLabel: '11:00 AM',
          dateLabel: 'Nov 23',
          snippet: 'Limited-time holiday travel deals ending midnight Sunday.',
          body: 'Limited-time holiday travel deals ending midnight Sunday.'
        }
      ]
    },
    {
      id: 't-folder-lisbon',
      accountId: 'acc-personal',
      accountColor: '#E87A48',
      accountIcon: 'home',
      accountEmail: 'alex.rivera@example.org',
      accountName: 'Personal',
      group: 'Earlier',
      subject: 'Lisbon in March — flights and the apartment',
      snippet: 'You: Booked. Sending the confirmation over now.',
      latestFrom: { name: 'Noor Haddad', email: 'noor@haddad.example' },
      initials: 'NH',
      lastMessageAt: now - 2 * day,
      timeLabel: 'Nov 24',
      messageCount: 3,
      isRead: true,
      isStarred: false,
      isReplied: true,
      hasAttachments: false,
      category: 'people',
      folderRole: 'custom',
      folderName: 'Travel',
      customFolders: ['Travel'],
      trackersBlocked: 0,
      messages: [
        {
          id: 'm-lis-1',
          fromName: 'Noor Haddad',
          fromEmail: 'noor@haddad.example',
          initials: 'NH',
          toLabel: 'to alex.rivera@example.org',
          timeLabel: '9:12 AM',
          dateLabel: 'Nov 23',
          snippet: 'Found two flights that land before noon. Which one works for you?',
          body: 'Found two flights that land before noon. Which one works for you?\n\nThe apartment in Alfama is still free for the whole week.',
          folderRole: 'custom',
          folderName: 'Travel'
        },
        {
          id: 'm-lis-2',
          fromName: 'Alex Rivera',
          fromEmail: 'alex.rivera@example.org',
          initials: 'AR',
          toLabel: 'to Noor Haddad',
          timeLabel: '10:40 AM',
          dateLabel: 'Nov 23',
          snippet: 'The earlier one. I can book the apartment tonight.',
          body: 'The earlier one. I can book the apartment tonight.',
          isSelf: true,
          folderRole: 'sent'
        },
        {
          id: 'm-lis-3',
          fromName: 'Noor Haddad',
          fromEmail: 'noor@haddad.example',
          initials: 'NH',
          toLabel: 'to alex.rivera@example.org',
          timeLabel: '6:05 PM',
          dateLabel: 'Nov 24',
          snippet: 'Perfect. Forwarding the airline receipt once it arrives.',
          body: 'Perfect. Forwarding the airline receipt once it arrives.',
          folderRole: 'archive'
        }
      ]
    },
    {
      id: 't-folder-receipt',
      listUnsubscribe: '<mailto:unsubscribe@lumensupply.example>',
      accountId: 'acc-studio',
      accountColor: '#34C77B',
      accountIcon: 'rocket',
      accountEmail: 'alex@foundry.example.com',
      accountName: 'Studio',
      group: 'Earlier',
      subject: 'Receipt for your studio lighting order',
      snippet: 'Thanks for your order. Your receipt is attached below.',
      latestFrom: { name: 'Lumen Supply', email: 'orders@lumensupply.example' },
      initials: 'LS',
      lastMessageAt: now - 4 * day,
      timeLabel: 'Nov 22',
      messageCount: 1,
      isRead: true,
      isStarred: false,
      isReplied: false,
      hasAttachments: false,
      category: 'updates',
      folderRole: 'custom',
      folderName: 'Receipts',
      customFolders: ['Receipts'],
      trackersBlocked: 1,
      messages: [
        {
          id: 'm-rcp-1',
          fromName: 'Lumen Supply',
          fromEmail: 'orders@lumensupply.example',
          initials: 'LS',
          toLabel: 'to alex@foundry.example.com',
          timeLabel: '3:30 PM',
          dateLabel: 'Nov 22',
          snippet: 'Thanks for your order. Your receipt is attached below.',
          body: 'Thanks for your order.\n\nTwo softbox kits — $318.00\nShipping — $12.00\nTotal — $330.00',
          folderRole: 'custom',
          folderName: 'Receipts'
        }
      ]
    }
  ]
}

function demoFolder(accountId: string, name: string, sortOrder: number): MobileFolder {
  const slash = name.lastIndexOf('/')
  return {
    id: `${accountId}|${name}`,
    accountId,
    remoteId: name,
    name,
    path: name,
    role: 'custom',
    parentPath: slash >= 0 ? name.slice(0, slash) : null,
    delimiter: '/',
    unreadCount: 0,
    totalCount: 0,
    color: null,
    sortOrder,
    isPinned: false
  }
}

export const DEMO_FOLDERS: MobileFolder[] = [
  demoFolder('acc-work', 'Clients', 0),
  demoFolder('acc-work', 'Clients/Northwind', 1),
  demoFolder('acc-work', 'Hiring', 2),
  demoFolder('acc-studio', 'Receipts', 0),
  demoFolder('acc-studio', 'Suppliers', 1),
  demoFolder('acc-personal', 'Travel', 0),
  demoFolder('acc-personal', 'Family', 1)
]

export const DEMO_THREADS: MobileThreadItem[] = buildDemoThreads()

const todayMidnight = new Date()
todayMidnight.setHours(0, 0, 0, 0)
const baseDay = todayMidnight.getTime()

export const DEMO_CALENDAR_EVENTS: MobileCalendarItem[] = [
  {
    id: 'cal-vendor-call',
    accountId: 'acc-studio',
    accountColor: '#34C77B',
    accountIcon: 'rocket',
    accountEmail: 'alex@foundry.example.com',
    calendarId: 'studio-caldav',
    calendarName: 'Studio',
    remoteId: 'cd-ev-140',
    title: 'Vendor pricing call',
    description: '',
    location: 'Conference room B',
    startAt: baseDay + 2 * day + 10 * hour,
    endAt: baseDay + 2 * day + 10.5 * hour,
    allDay: false,
    attendees: [{ name: 'Devon Park', email: 'devon@foundry.example.com', status: 'accepted' }],
    status: 'confirmed',
    source: 'caldav',
    readOnly: false,
    dayKey: 'sat',
    dayLabel: 'Sat',
    startLabel: '10:00 AM',
    endLabel: '10:30 AM',
    durationLabel: '30 min'
  },
  {
    id: 'cal-allday-freeze',
    accountId: 'acc-work',
    accountColor: '#3B82F6',
    accountIcon: 'briefcase',
    accountEmail: 'alex@northwind.example.com',
    calendarId: 'work-primary',
    calendarName: 'Work',
    remoteId: 'g-allday-1',
    title: 'Q4 Design Freeze',
    description: 'All visual assets and release milestones locked for Q4.',
    startAt: baseDay,
    endAt: baseDay + day,
    allDay: true,
    attendees: [{ name: 'Alex Rivera', email: 'alex@northwind.example.com', status: 'accepted' }],
    status: 'confirmed',
    source: 'google',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: 'Thu',
    startLabel: 'All day',
    endLabel: '',
    durationLabel: 'All day'
  },
  {
    id: 'cal-roadmap-work',
    accountId: 'acc-work',
    accountColor: '#3B82F6',
    accountIcon: 'briefcase',
    accountEmail: 'alex@northwind.example.com',
    calendarId: 'work-primary',
    calendarName: 'Work',
    remoteId: 'g-ev-101',
    title: 'Q4 Roadmap Final Review',
    description: 'Review importer rollout vs. migration window before release freeze.',
    location: 'Google Meet · 3 guests',
    meetingUrl: 'https://meet.google.com/northwind-q4-review',
    startAt: baseDay + 10.5 * hour,
    endAt: baseDay + 11.25 * hour,
    allDay: false,
    attendees: [
      { name: 'Maya Okafor', email: 'maya@northwind.example.com', status: 'accepted' },
      { name: 'Devon Park', email: 'devon@foundry.example.com', status: 'accepted' },
      { name: 'Alex Rivera', email: 'alex@northwind.example.com', status: 'accepted' }
    ],
    status: 'confirmed',
    source: 'google',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: 'Thu',
    startLabel: '10:30 AM',
    endLabel: '11:15 AM',
    durationLabel: '45 min'
  },
  // Duplicate cross-account invite so Merged vs. Raw toggle works live!
  {
    id: 'cal-roadmap-studio',
    accountId: 'acc-studio',
    accountColor: '#34C77B',
    accountIcon: 'rocket',
    accountEmail: 'alex@foundry.example.com',
    calendarId: 'studio-caldav',
    calendarName: 'Studio',
    remoteId: 'cd-ev-101',
    title: 'Q4 Roadmap Final Review',
    description: 'Review importer rollout vs. migration window before release freeze.',
    location: 'Google Meet · 3 guests',
    meetingUrl: 'https://meet.google.com/northwind-q4-review',
    startAt: baseDay + 10.5 * hour,
    endAt: baseDay + 11.25 * hour,
    allDay: false,
    attendees: [
      { name: 'Maya Okafor', email: 'maya@northwind.example.com', status: 'accepted' },
      { name: 'Devon Park', email: 'devon@foundry.example.com', status: 'accepted' },
      { name: 'Alex Rivera', email: 'alex@foundry.example.com', status: 'accepted' }
    ],
    status: 'confirmed',
    source: 'caldav',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: 'Thu',
    startLabel: '10:30 AM',
    endLabel: '11:15 AM',
    durationLabel: '45 min'
  },
  {
    id: 'cal-icon-pass',
    accountId: 'acc-studio',
    accountColor: '#34C77B',
    accountIcon: 'rocket',
    accountEmail: 'alex@foundry.example.com',
    calendarId: 'studio-caldav',
    calendarName: 'Studio',
    remoteId: 'cd-ev-102',
    title: 'Android Icon & Contrast Pass',
    description: 'Verify WCAG AA tokens and adaptive icon mask across all 5 themes.',
    location: 'Studio Huddle',
    meetingUrl: 'https://meet.foundry.example.com/icon-pass',
    startAt: baseDay + 13 * hour,
    endAt: baseDay + 13.5 * hour,
    allDay: false,
    attendees: [
      { name: 'Devon Park', email: 'devon@foundry.example.com', status: 'accepted' },
      { name: 'Alex Rivera', email: 'alex@foundry.example.com', status: 'accepted' }
    ],
    status: 'confirmed',
    source: 'caldav',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: 'Thu',
    startLabel: '1:00 PM',
    endLabel: '1:30 PM',
    durationLabel: '30 min'
  },
  {
    id: 'cal-dentist',
    accountId: 'acc-personal',
    accountColor: '#E87A48',
    accountIcon: 'home',
    accountEmail: 'alex.rivera@example.org',
    calendarId: 'personal-local',
    calendarName: 'Personal',
    remoteId: 'loc-ev-103',
    title: 'Dentist Checkup',
    description: 'Semi-annual checkup and cleaning.',
    location: '214 Cedar St, Suite 200',
    startAt: baseDay + 16.25 * hour,
    endAt: baseDay + 17 * hour,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'local',
    readOnly: false,
    dayKey: 'thu',
    dayLabel: 'Thu',
    startLabel: '4:15 PM',
    endLabel: '5:00 PM',
    durationLabel: '45 min'
  },
  {
    id: 'cal-sprint-demo',
    accountId: 'acc-work',
    accountColor: '#3B82F6',
    accountIcon: 'briefcase',
    accountEmail: 'alex@northwind.example.com',
    calendarId: 'work-primary',
    calendarName: 'Work',
    remoteId: 'g-ev-201',
    title: 'Sprint Demo',
    location: 'Google Meet',
    meetingUrl: 'https://meet.google.com/northwind-demo',
    startAt: baseDay + day + 11 * hour,
    endAt: baseDay + day + 11.75 * hour,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'google',
    readOnly: false,
    dayKey: 'fri',
    dayLabel: 'Fri',
    startLabel: '11:00 AM',
    endLabel: '11:45 AM',
    durationLabel: '45 min'
  },
  {
    id: 'cal-client-sync',
    accountId: 'acc-studio',
    accountColor: '#34C77B',
    accountIcon: 'rocket',
    accountEmail: 'alex@foundry.example.com',
    calendarId: 'studio-caldav',
    calendarName: 'Studio',
    remoteId: 'cd-ev-202',
    title: 'Client Sync',
    location: 'Studio Room B',
    startAt: baseDay + day + 14.5 * hour,
    endAt: baseDay + day + 15 * hour,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'caldav',
    readOnly: false,
    dayKey: 'fri',
    dayLabel: 'Fri',
    startLabel: '2:30 PM',
    endLabel: '3:00 PM',
    durationLabel: '30 min'
  },
  {
    id: 'cal-airport',
    accountId: 'acc-personal',
    accountColor: '#E87A48',
    accountIcon: 'home',
    accountEmail: 'alex.rivera@example.org',
    calendarId: 'personal-local',
    calendarName: 'Personal',
    remoteId: 'loc-ev-301',
    title: 'Airport Pickup — Jordan',
    location: 'Terminal B Arrivals',
    startAt: baseDay + 2 * day + 16.4 * hour,
    endAt: baseDay + 2 * day + 17.5 * hour,
    allDay: false,
    attendees: [],
    status: 'confirmed',
    source: 'local',
    readOnly: false,
    dayKey: 'sat',
    dayLabel: 'Sat',
    startLabel: '4:25 PM',
    endLabel: '5:30 PM',
    durationLabel: '1 hr 5 min'
  }
]
