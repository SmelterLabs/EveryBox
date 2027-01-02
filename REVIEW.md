# EveryBox — Code Review Checklist

Every pull request — including quick fixes made in a chat — is checked against this file before merging. Fix every **Blocker** before merging; treat items under **Quality & Craft** as follow-up guidance unless they break user behavior.

## Blockers

### 1. Documentation kept in sync
- **Blocker:** The change adds, changes or removes something a user can see or do, or how the app works, and the guides that describe it are not updated in the same pull request. USER-GUIDE.md covers what users do, FEATURE-MAP.md lists every feature, TECHNICAL-GUIDE.md covers how it works, CHANGELOG.md covers what users will notice. If no guide needs a change, the pull request says why.
- When a change updates public highlights, screenshots, or install/build instructions, update `README.md` in the same pull request.
- When a change alters shortcuts, polling intervals, or mobile layout breakpoints checked by `tests/guides-match-code.test.ts`, keep both the guides and the test passing.

### 2. Public, product-only repository
- No personal names, real email addresses, private hostnames, local machine paths, OAuth client secrets, API keys, databases, or maintainer scratch files (`.local/`, `journal/`) in tracked files, fixtures, commit messages, or pull request descriptions.
- `python scripts/check_private_terms.py` passes cleanly.
- Pull request titles and descriptions are written for any user or contributor of EveryBox.

### 3. Desktop and Android parity
- Every feature, fix, and design change covers both the desktop app (`src/`) and the Android companion (`apps/mobile/`), with shared rules placed in `packages/shared/`.
- If a change cannot apply to one platform (such as window chrome, Classic Outlook COM, or desktop installers), the pull request description states why.

### 4. Mail, calendar, and data durability
- Drafts, attachments, and unsent mail are never silently dropped or sent twice; failure, retry, and undo paths preserve user work.
- Calendar deletions and meeting invite RSVPs honor remote-first behavior and never leak unintended attendee updates when adding received invitations.
- SQLite schema migrations are additive, safe on existing user databases, and do not introduce main-thread freezes.

### 5. Security and privacy boundaries
- Incoming email HTML/CSS/SVG and links remain sanitized through the shared sanitizer, preserving remote-image defaults, lookalike-domain warnings, and sender-spoofing defenses.
- Untrusted email and calendar content sent to AI stays fenced, agent CLIs stay tool-free over mail content, and AI request caps, backoff, and redirect restrictions remain enforced.
- Main-process IPC handlers validate all renderer inputs, preserve `contextIsolation: true` and `nodeIntegration: false`, and never bypass user confirmation for destructive or external actions.
- Secrets (OAuth tokens, mail passwords, API keys, Companion Bridge keys) stay in OS-backed secret storage and are never logged, exposed to the renderer or MCP server, or written to tracked files.
- Phone Sync / Companion Bridge traffic stays authenticated, end-to-end encrypted, QR-bound, and bounded by payload and rate limits.
- The local MCP server stays read-only and preserves its prompt-injection firewall and privacy boundaries.

### 6. Platform support, tests, and CI
- Desktop changes remain compatible with both Windows and Linux (file paths, URLs, permissions, secret storage, packaging, and in-app updates).
- Local checks pass for what changed: `npm run typecheck`, `npm test`, `npm run build`, plus `npm run shared:typecheck` and `npm run mobile:typecheck` when `packages/shared/` or `apps/mobile/` are touched.
- Behavioral changes include tests covering the new or fixed behavior; existing tests are not weakened to make CI pass.
- Every required GitHub check passes before merge (`typecheck & build`, `tests (windows)`, `leaked secrets (gitleaks)`, `security mistakes (semgrep)`, and `production dependency audit (npm audit)`).

## Quality & Craft

- UI changes render cleanly across all Experience Shells and themes (light and dark), remain readable in narrow panes, and do not hijack text-input focus with single-key shortcuts.
- Long threads, large folders, and background sync paths avoid blocking the Electron main thread or the React/React Native UI thread.
- Shared code is reused rather than duplicated across desktop, mobile, and `packages/shared/`.
