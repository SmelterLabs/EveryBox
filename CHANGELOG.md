# Changelog

All notable changes to EveryBox are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and EveryBox follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **In-app updater with Stable and Main channels:** Added channel selection (`Stable` default, `Main` for maintainers on a local git checkout) in **Settings › Updates**, backed by quiet startup and 45-minute background update checks.
- **Version & commit-delta display:** EveryBox now displays its running build identity as `EveryBox vX.Y.Z` on tagged releases or `EveryBox vX.Y.Z+N · <short-sha>` when ahead of the latest tag, clearly separated from connected services (such as the Mobile Companion Bridge).
- **Bright `Update available` button & pre-update confirmation dialog:** Surfaces a high-contrast clickable `Update available` button across all three desktop shells (EveryBox, Classic Outlook, Gmail) only when an update is ready, opening a pre-update modal showing the version transition, next steps, connected service restarts, and any active work (unsent drafts, active syncs, scheduled sends) before applying.
- **Automated update apply & progress banner:** Supports downloading and launching Windows installers on `Stable`, `git pull --ff-only` + rebuild + relaunch on clean `Main` checkouts, and a slim top banner reserved exclusively for active download/build/restart progress or errors.
- **Unified calendar event editor & remote-first deletes:** Added an integrated event editor modal with undoable multi-account deletion and remote-first delete error surfacing.
- **Background AI failover & composer minimize dock:** Added explicit background provider failover with HTTP retries/backoff and a Gmail-style minimize-to-bottom composer dock.
- **Feature map:** Added `FEATURE-MAP.md` indexing all user-facing capabilities and verification links.

### Changed
- **Faster mail listing & database layout:** Reordered `messages` table columns so small metadata columns precede bodies, eliminating disk body reads during folder listing, and added attachment indexes plus trigger-maintained mobile FTS5 rowid lookups.
- **Background sync freshness on Windows:** Kept background sync cadence and occluded-window renderer updates fresh on Windows.
- **Demo mode & onboarding defaults:** Added a persistent demo mode banner, guided Gmail OAuth setup, and graceful unconfigured AI defaults.

### Fixed
- **Dark-mode email readability & theme tokens:** Improved HTML email readability in dark mode and standardized `--accent-btn` tokens.
- **Mobile sync parity:** Fixed Sent-in-Inbox handling, folder role recomputation, and companion bridge parity with desktop.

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
