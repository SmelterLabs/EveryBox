# EveryBox — Feature Map

Lightweight index of user-facing capabilities in EveryBox, grouped by workflow. For architecture and security invariants, see [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md). For end-user instructions, see [USER-GUIDE.md](USER-GUIDE.md).

## Accounts & Mail Sync
- **Gmail OAuth2 & incremental sync:** Connect multiple Gmail accounts with incremental `users.history.list` sync, periodic Inbox reconciliation, and rate-limit backoff. ([TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md#key-decisions--trade-offs), [gmail-sync.ts](src/main/mail/gmail-sync.ts), [gmail-inbox-check.test.ts](tests/gmail-inbox-check.test.ts))
- **IMAP / SMTP & IDLE push:** Connect any IMAP/SMTP provider with mandatory TLS/STARTTLS on remote hosts and per-account IMAP IDLE push. ([imap-sync.ts](src/main/mail/imap-sync.ts), [imap-starttls.test.ts](tests/imap-starttls.test.ts))
- **Classic Outlook local mail & send identity:** Sync and send from Windows Classic Outlook Desktop stores with strict account-identity matching. ([outlook-com-sync.ts](src/main/mail/outlook-com-sync.ts), [outlook-send-identity.test.ts](tests/outlook-send-identity.test.ts))
- **Fast arrival & background freshness:** Configurable Gmail polling cadence, IMAP IDLE push, and Windows unthrottled background renderer refresh. ([sync-manager.ts](src/main/mail/sync-manager.ts), [fast-mail-arrival.test.ts](tests/fast-mail-arrival.test.ts), [background-sync-freshness.test.ts](tests/background-sync-freshness.test.ts))
- **Demo mode & onboarding:** First-run demo accounts with a persistent Demo Mode banner and guided real-account setup. ([seed.ts](src/main/db/seed.ts), [onboarding-and-ai-defaults.test.ts](tests/onboarding-and-ai-defaults.test.ts))

## Reading, Search & Organization
- **Multi-account focus toggles & Workspaces:** Filter Mail and Combined Calendar to All accounts, a single account, a custom subset, or saved Workspaces (`Ctrl+1`–`9`). ([useAppStore.ts](src/renderer/src/store/useAppStore.ts))
- **Three desktop UI shells & 5 color themes:** Switch between EveryBox default, Classic Outlook, and Gmail layouts across Light, Paper, Dark, Black, and Graphite themes. ([App.tsx](src/renderer/src/App.tsx), [OutlookClassicShell.tsx](src/renderer/src/components/themes/OutlookClassicShell.tsx), [GmailShell.tsx](src/renderer/src/components/themes/GmailShell.tsx))
- **Full-text & natural-language local search:** Search across stored mail with people matching, folder/date/attachment filters, and FTS5 indexing. ([search-parser.ts](packages/shared/src/search-parser.ts), [search-people.test.ts](tests/search-people.test.ts))
- **Folder CRUD & cross-account moves:** Create, rename, move, reorder, and delete folders, and drag/move threads across folders or accounts. ([database.ts](src/main/db/database.ts), [cross-account-move.test.ts](tests/cross-account-move.test.ts))
- **One-by-one Triage, Snooze, Reminders & Subscriptions:** Dedicated Triage flow, snoozing, follow-up reminders, and sender subscription management with unsubscribe links. ([TriageView.tsx](src/renderer/src/components/TriageView.tsx), [SubscriptionsView.tsx](src/renderer/src/components/SubscriptionsView.tsx))
- **Safe HTML email reader & attachments:** Shadow-DOM isolated sanitized HTML rendering, dark-mode readability, verified trusted image senders, scam/lookalike warnings, and Mark-of-the-Web protected attachment opening. ([EmailHtmlBody.tsx](src/renderer/src/components/EmailHtmlBody.tsx), [sanitizeEmailHtml.test.ts](tests/sanitizeEmailHtml.test.ts), [attachments.test.ts](tests/attachments.test.ts))

## Composing & Sending
- **Rich composer with minimize-to-bottom dock:** Compose, reply, reply-all, forward, attach files, insert Snippets (`Alt+Ctrl+S`), and minimize drafts to a bottom dock. ([Composer.tsx](src/renderer/src/components/Composer.tsx), [composer-minimize.test.ts](tests/composer-minimize.test.ts))
- **Undo Send & Scheduled Send:** Configurable undo-send delay with countdown fuse and scheduled future delivery. ([useAppStore.ts](src/renderer/src/store/useAppStore.ts))
- **Contact autocomplete & harvesting:** Learned contact ranking prioritizing Sent mail recipients. ([contact-harvester.ts](src/main/mail/contact-harvester.ts), [calendar-contacts-hardening.test.ts](tests/calendar-contacts-hardening.test.ts))

## Combined Calendar
- **Unified multi-account calendar:** View Google Calendar, CalDAV, read-only ICS feeds, and built-in local IMAP calendars together with account focus toggles. ([calendar-manager.ts](src/main/calendar/calendar-manager.ts), [CalendarView.tsx](src/renderer/src/components/CalendarView.tsx))
- **Event editor, remote-first deletes & undo:** Create, edit, and delete events with undo support and surfaced remote sync errors. ([calendar-event-lifecycle.test.ts](tests/calendar-event-lifecycle.test.ts), [calendar-remote-deletes-and-sync-errors.test.ts](tests/calendar-remote-deletes-and-sync-errors.test.ts))
- **Email calendar invites & cancellations:** Accept & Add invites without emailing guests, detect invite-vs-calendar mismatches, and remove cancelled meetings cleanly. ([invite-trust-and-outlook-limits.test.ts](tests/invite-trust-and-outlook-limits.test.ts))
- **Classic Outlook & `.ics` import/export:** One-click deduplicated import from Classic Outlook Desktop plus standard `.ics` import and backup export. ([outlook-import.ts](src/main/calendar/outlook-import.ts), [caldav-sync.ts](src/main/calendar/caldav-sync.ts))

## Private AI, Autopilot & MCP
- **Dual-tier zero-extra-cost AI:** Writing & Assistant tier (Ollama, LM Studio, local OpenAI-compatible servers, sandboxed Claude/Codex/Antigravity CLI bridges, optional cloud keys) plus Decision AI background triage with explicit failover. ([provider.ts](src/main/ai/provider.ts), [decisions.ts](src/main/ai/decisions.ts), [agent-cli-tools-off.test.ts](tests/agent-cli-tools-off.test.ts), [background-provider-failover.test.ts](tests/background-provider-failover.test.ts))
- **Inbox Assistant, Summaries, Voice-Matched Drafts & Pre-Drafts:** Ask questions over mail, summarize threads, learn per-style writing voices, and generate reply pre-drafts. ([assistant.ts](src/main/ai/assistant.ts), [writer.ts](src/main/ai/writer.ts), [ai-prompt-boundaries.test.ts](tests/ai-prompt-boundaries.test.ts))
- **Autopilot rules & Habit Learning:** Natural-language rules with deterministic/AI guardrails, undoable action logs, and learned sender-rule suggestions. ([autopilot.ts](src/main/ai/autopilot.ts), [habits.ts](src/main/ai/habits.ts), [mail-automation-integrity.test.ts](tests/mail-automation-integrity.test.ts))
- **Read-only local MCP server:** Expose filtered mail and calendar context to local AI agents with per-account, folder, and sender privacy controls. ([server.ts](src/main/mcp/server.ts), [mcp-privacy.test.ts](tests/mcp-privacy.test.ts))

## Mobile Companion & Phone Sync
- **Encrypted Mobile Companion Bridge:** Opt-in LAN/VPN desktop bridge sealed with XChaCha20-Poly1305 and single-use QR code pairing. ([bridge.ts](src/main/companion/bridge.ts), [companion-secure-transport.test.ts](tests/companion-secure-transport.test.ts))
- **Android companion app:** Encrypted SQLCipher mail store, IMAP IDLE and background WorkManager/foreground sync, sandboxed HTML reader, and private notifications. ([apps/mobile/](apps/mobile/), [mobile-sync-and-parity.test.ts](tests/mobile-sync-and-parity.test.ts))

## In-App Updater & Versioning
- **Running build identity:** Displays `EveryBox vX.Y.Z` on tagged releases or `EveryBox vX.Y.Z+N · <short-sha>` when ahead of the last tag, clearly separated from connected services (Mobile Companion Bridge). ([TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md#releases--in-app-updater), [updater.ts](src/main/updater.ts), [updater.test.ts](tests/updater.test.ts))
- **Stable / Main channel toggle:** Defaults to `Stable` (tagged GitHub Releases with Windows installers) and optionally tracks `Main` (latest `origin/main` commits) in **Settings › Updates**, re-checking immediately on switch. ([SettingsModal.tsx](src/renderer/src/components/SettingsModal.tsx), [updater-ui.test.ts](tests/updater-ui.test.ts))
- **Quiet availability signal & pre-update confirmation:** Surfaces a bright clickable `Update available` button across all three shells only when an update is ready, opening a pre-update modal with version delta, next steps, connected-service restart notice, and active-work checks before applying. ([UpdateControls.tsx](src/renderer/src/components/UpdateControls.tsx), [UpdateModal.tsx](src/renderer/src/components/UpdateModal.tsx), [updater-ui.test.ts](tests/updater-ui.test.ts))
- **Automated apply & progress banner:** Downloads and launches Windows installers on `Stable`, runs `git pull --ff-only` + rebuild + relaunch on clean `Main` checkouts, and reserves the slim top banner exclusively for active progress or errors. ([updater.ts](src/main/updater.ts), [index.ts](src/main/index.ts), [updater.test.ts](tests/updater.test.ts))
