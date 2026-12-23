# Changelog

All notable changes to EveryBox are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and EveryBox follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Folders on Android:** A folder pane with accounts, built-in folders and your own folders (create, rename, delete) for accounts synced through EveryBox Desktop, a searchable Move-to-Folder picker for one conversation or a selection (including moves between accounts), and a per-message folder tag in conversations that span folders.
- **Tablet layouts in the Android app:** One build adapts to the window width: folders, list and reader side by side on a wide screen, list and reader on a medium one, and a single pane with a slide-out folder drawer on a phone.
- **Propose a new time and forward an invite:** A meeting invite in the reader can be answered with a different time for the organizer to consider, and forwarded to other people as a real calendar invite they can add to their own calendar.
- **Meeting invites on Android:** Invite cards in a conversation with Accept, Maybe and Decline, a warning when the meeting overlaps something on your calendar, Remove from calendar for a cancelled meeting, Propose new time and Forward invite, for accounts synced through EveryBox Desktop.
- **Week and Month views, and event editing, on Android:** The calendar adds a week grid and a month view beside Agenda and 3-Day, sized for phones and tablets, and events can be edited as well as created and deleted. Meetings EveryBox found in your email appear as one-tap suggestions.
- **Attachments on Android:** Tap an attached file in a conversation to open it in the app that handles it, or share it to another app. In the composer, attach files or photos, see each one's size and remove it before sending. Works for accounts synced through EveryBox Desktop (up to 25 MB a message) and Google accounts signed in on the device (up to 10 MB).
- **Picture controls on Android:** A message with hidden remote pictures offers **Load images** for that message and **Always load from this sender**. Trusted senders are listed in Settings and shared with EveryBox Desktop when the phone is paired.
- **Recipient suggestions, send later and snippets on Android:** To, Cc and Bcc suggest people as you type. The clock in the composer picks a send time from quick choices or any day and time, and Settings lists the messages waiting to send so one can be cancelled. Snippets insert reusable text and are managed in Settings; a paired phone uses the same snippets as the desktop.
- **Search filters on Android:** Chips under the search box filter by folder, date range, attachments, sender and account. With a paired desktop, the search also covers all the mail on the computer, not only what has synced to the device.
- **Snooze and follow-up reminders on Android:** Snooze a conversation from the reader, a selection or Triage, with quick choices or any day and time; it leaves the Inbox and comes back on time. **Remind me** sets a follow-up on a conversation. Rows show a clock or bell marker, a banner says when follow-ups are due, and **Snoozed and reminders** lists both.
- **Saved workspaces on Android:** Save a named set of accounts and switch to it from the folder pane, the Mail header or Settings. Mail, the Brief and the Calendar then show only those accounts. Workspaces made of desktop-synced accounts are the same ones EveryBox Desktop shows.
- **Triage and Subscriptions on Android:** Triage goes through the Inbox one conversation at a time with Archive, Trash, Snooze and Keep. Subscriptions lists mailing-list senders with **Unsubscribe** and **Archive all**.
- **Inbox Assistant and Autopilot rules on Android:** Ask questions about your mail in a multi-turn chat answered by the private AI set up in EveryBox Desktop, with conversation cards and actions for mail, calendar events and reply drafts. Settings lists your Autopilot rules to switch on or off, edit, create (from a plain description or by hand) and delete. Both need a paired desktop.
- **Phone Sync workflow and AI support:** The desktop bridge snoozes conversations, keeps follow-up reminders, lists, saves and deletes workspaces, lists subscriptions with unsubscribe and archive-all, answers Inbox Assistant questions with the desktop's own AI, and lists, drafts, saves, toggles and deletes Autopilot rules for a paired phone.
- **Phone Sync attachment, composing and search support:** The desktop bridge hands a paired phone received attachments in pieces, accepts files the phone attaches, schedules, lists and cancels send-later messages, looks up contacts, saves and deletes snippets, shares the trusted picture senders list, and searches mail with structured filters.
- **Phone Sync invite and calendar support:** The desktop bridge answers invites, checks for conflicts, removes cancelled meetings, proposes a new time, forwards an invite and updates a calendar event for a paired phone.
- **Phone Sync folder and move support:** The desktop bridge lists, creates, renames and deletes custom folders for a paired phone, moves conversations to any folder or another shared account, and includes each message's folder in synced conversations.
- **Dates and weeks that follow your region:** The calendar, Today view, mail list and assistant write dates and times the way your Windows region does, and weeks start on your region's first day. **Settings › Appearance** has the date format and the first day of the week; the Android app has the first day and the hour style under **Settings → Calendar**. If you already use EveryBox, your dates and Sunday week start stay as they are until you change them.
- **Working days and hours:** Choose which days and times the assistant offers when you ask for free time, in **Settings › Appearance**. It starts as Monday to Friday, 9 to 5.

### Fixed
- **Deleting an email in its own window closes the window:** Undo moves to the main window and puts the email back in its original folder. The window stays open if the delete fails or a reply is in progress there. Deleting an email opened from Trash in its own window now asks first, as the main window does.
- **Claude with your own API key works again:** The default model, Claude Sonnet 4.5, was retired by Anthropic. EveryBox now uses Claude Sonnet 5.6, and a saved setting that still names the retired model is moved automatically.
- **No more blank or cut-off answers from newer Claude models:** EveryBox reads the answer correctly when Claude thinks first, leaves room for it, and shows a clear message if Claude declines or returns nothing.

### Changed
- **Claude Haiku 5.5 for quick Claude API work:** Fast background checks on desktop, and the Android app's default for a newly chosen Anthropic provider, move from Claude Haiku 4.5 to Claude Haiku 5.5.
- **Android calendar navigation:** The day strip shows the week that holds the selected day, and deleting an event asks first.
- **Android inbox header:** The folder switcher sheet is replaced by the folder pane, and the static "Swipe to triage" label is removed.
- **Android search scope:** The "Search all accounts" switch is replaced by an account filter chip, and the hidden-pictures notice in a message now explains why they are hidden.
- **Android account lists:** While a workspace is in use, the account strip and the folder pane list only that workspace's accounts.
- **Android send later:** The clock in the composer opens a time picker instead of only offering tomorrow at 8:00 AM. For an account synced through EveryBox Desktop the computer keeps the message and sends it on time, so the phone can be off.

## [0.3.0] - 2026-12-16

### Added
- **In-app updater with Stable & Main channels:** Added channel selection (`Stable` default, `Main` for maintainers on a local git checkout) in **Settings › Updates**, quiet startup + 45-minute background checks, always-visible `RunningVersionBadge` (`EveryBox vX.Y.Z` / `vX.Y.Z+N · <short-sha>`), bright `Update available` button across all three shells, pre-update confirmation modal, and automated installer/rebuild apply with slim progress banner.
- **Fast mail arrival & sync health:** Added per-account IMAP IDLE push watchers, configurable Gmail polling cadence, immediate sync on app launch & OS sleep/wake, per-account sync pause/resume, and structured sync error classification with 1-click **Reconnect** / **Retry** in the Sidebar.
- **Persistent remote mutation outbox & draft durability:** Enqueued archive, trash, move, read/unread, star, and delete mutations in SQLite (`remote_mutation_outbox`) with retry/backoff, IMAP `UIDVALIDITY` reconciliation, in-place draft upsert, SQLite composer autosaves, and persisted draft attachment authorization.
- **Combined Calendar real RSVPs, event editor & conflict detection:** Added unified `EventEditorModal` with undoable multi-account deletion and remote-first delete error surfacing, real Accept/Maybe/Decline RSVPs (Google Calendar & CalDAV/iTIP) with inline cross-account conflict warnings, cancelled-meeting removal, and selection-to-event date/time parsing.
- **Private AI streaming, failover, Autopilot & Assistant:** Added live token streaming, multi-turn Assistant memory, structured error cards with Retry/Settings, explicit background provider failover with HTTP retries/backoff, Review & Preview Matches for Autopilot rules, and persisted AI rule verdicts across restarts.
- **Email formatting, composer & selection upgrades:** Overhauled HTML email reader and rich composer fidelity, added Gmail-style minimize-to-bottom composer dock, `Ctrl/Cmd+Click` / `Shift+Click` / `Shift+Arrow` multi-select, `Shift+Delete` permanent delete, customizable Send shortcut, cross-account drag-and-drop moves, Smart Intent Bar, native Windows attachment file icons, and inline `cid:` image resolution.
- **Encrypted Mobile Companion Bridge & Android sync parity:** Sealed LAN/VPN desktop-to-phone sync with XChaCha20-Poly1305, single-use QR pairing, dedicated Phone Sync settings tab with per-device/bulk revocation, port-conflict retry, and Android IMAP IDLE / WorkManager / opt-in Instant Mail sync.
- **5-theme visual craft, modular Settings & Experience Shells parity:** Refined Dark, Black (OLED), Graphite, Light, and Paper themes with WCAG-calibrated tokens, visual palette swatches in modular Settings, skeleton loaders, matched Windows titlebar chrome, and full parity across EveryBox, Classic Outlook, and Gmail shells.
- **Feature map:** Added `FEATURE-MAP.md` indexing all user-facing capabilities and verification links.

### Changed
- **Major startup & rendering performance:** Cut cold startup from ~15s to ~1s with deferred background passes and single-instance enforcement; reordered SQLite `messages` columns so bodies sit last (eliminating disk body reads during folder listing); added virtualized `ThreadList`, granular `glassmail:data-updated` topic refreshes, per-pane React `ErrorBoundary` recovery, and unthrottled background renderer freshness on Windows.
- **Demo mode & onboarding defaults:** Added a persistent Demo Mode banner, guided Gmail OAuth setup, and graceful unconfigured AI defaults.

### Fixed
- **Keyboard shortcuts, Triage, Undo & search:** Refined directional navigation, Triage flow, `Ctrl+Z` undo across IMAP/Gmail, unopened/unmodified draft handling, people-matching search, and dark-mode HTML email readability.
- **Mobile sync parity:** Fixed Sent-in-Inbox handling, folder role recomputation, Gmail History API reconciliation, and companion bridge parity with desktop.

### Security
- **Commercial security & MCP privacy hardening:** Hardened read-only local MCP server filtering (per-account, folder, and sender/domain/subdomain rules across all queries) with native confirmation on visibility widening, enforced default remote-image blocking with **Settings › Privacy › Trusted Image Senders** revocation, added `Opens <host>` link tooltips and `userinfo@host` anti-phishing blocking, narrowed Gmail OAuth scopes, added native main-process confirmation gates for irreversible actions and cloud/CLI AI switches, locked down AI CLI bridges with tools disabled, and encrypted Android SQLCipher storage.

## [0.2.1] - 2026-11-28

### Security
- Hardened email HTML/CSS sanitization, attachment cache isolation and Mark-of-the-Web checks, sender-verification rules for trusted remote images, and lookalike domain/display-name warnings.
- Hardened IPC input validation and main-process native confirmation dialogs for irreversible actions, server redirects, and enabling the Mobile Companion Bridge.
- Locked down CLI AI bridges (Claude CLI, Codex CLI, Antigravity CLI) with tools disabled and stream verification, plus encrypted Android SQLCipher storage and sealed XChaCha20-Poly1305 companion bridge transport.

## [0.2.0] - 2026-11-27

### Added
- **Decision AI & background triage tier:** Added fast structured classification (`thread_ai_meta`), post-ingest triage worker, implicit calendar event extraction, and Autopilot rule automation with habit-learning suggestions.
- **In-app update checker:** Added initial GitHub Releases version check and Windows NSIS/portable release workflow.
- **Mobile Companion Bridge & Android app:** Added encrypted LAN/VPN desktop-to-phone sync with QR code pairing.
- **Classic Outlook & Gmail UI themes:** Added full Classic Outlook and Gmail desktop shells alongside the default EveryBox shell.

## [0.1.0] - 2026-10-01

### Added
- Initial public desktop release of EveryBox for Windows (Electron + Vite + React + TypeScript + SQLite FTS5).
- Multi-account unified Inbox and Combined Calendar with Gmail OAuth2, IMAP/SMTP, CalDAV, ICS import/export, and Classic Outlook COM import.
- Multi-account focus toggles, saved Workspaces (`Ctrl+1`–`9`), full-window Triage mode, Command Palette (`Ctrl+K`), Snippets, and zero-extra-cost private local AI (Ollama, LM Studio, local OpenAI-compatible servers, and CLI bridges).
- Built-in read-only local MCP server for AI agents.
