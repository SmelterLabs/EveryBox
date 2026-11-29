# EveryBox — Technical Guide

## Overview
EveryBox is an Electron + Vite + React 19 + TypeScript + Tailwind v4 desktop email and combined-calendar application for Windows, built for public/commercial distribution.

## Architecture
- **Main process (`src/main/`):**
  - `index.ts` — Electron lifecycle, window creation, IPC handlers, background sync loop.
  - `db/database.ts` — Local SQLite via built-in `node:sqlite` + FTS5 full-text search. Database lives at `%APPDATA%\everybox\glassmail.sqlite`.
  - `db/seed.ts` — Demo data seeded on first run when no accounts exist (cleared when a real account is connected).
  - `security/secrets.ts` — Windows DPAPI encryption via Electron `safeStorage` (`secrets.dpapi.json`).
  - `mail/` — Multi-Gmail OAuth2 (`gmail-oauth.ts`, `gmail-sync.ts`), IMAP/SMTP (`imap-sync.ts` via `imapflow` + `nodemailer`), `sync-manager.ts`, `classifier.ts` (People vs. Updates, 2FA code extraction, scam/tracker checks).
  - `calendar/` — `calendar-manager.ts` (unified coordinator), `google-calendar.ts` (two-way Google Calendar API), `caldav-sync.ts` (two-way CalDAV via `tsdav`, read-only ICS feeds, recurring ICS parsing via `ical.js`, RFC 5545 `.ics` export, meeting URL extraction), `outlook-import.ts` (Windows Classic Outlook COM/MAPI calendar discovery & deduplicated import via PowerShell `-EncodedCommand`).
  - `ai/` — Dual-tier zero-extra-cost AI layer:
    - **Writing & Assistant tier:** `provider.ts`, `assistant.ts`, `summarizer.ts`, `writer.ts`, `nl-search.ts`, `autopilot.ts` (Ollama / LM Studio / local OpenAI-compatible servers, Claude/Codex/Antigravity CLI subscription bridges, optional cloud API keys).
    - **Decision AI & background triage tier:** `decisions.ts` (fast structured classification across Jev / Gemini / OpenAI / OpenRouter / local fast models), `triage-worker.ts` (debounced Tier-0 fast-reject + Tier-1 background classifier triggered after sync and at startup, persisted in SQLite `thread_ai_meta`), and `extract-event.ts` (Tier-1B conditional extractor for implicit calendar events).
  - `updater.ts` — Lightweight GitHub Releases update checker (`checkForAppUpdates`) querying `SmelterLabs/EveryBox` latest release with semver comparison and 6s timeout, exposed via `app:getVersion` and `app:checkForUpdates` IPC.
  - `mcp/server.ts` — Built-in read-only local MCP server compiled to `out/main/mcp-server.js`.
- **Preload (`src/preload/index.ts`):** Exposes typed `window.glassmail` API via `contextBridge`.
- **Renderer (`src/renderer/src/`):** React 19 + Zustand (`store/useAppStore.ts`) + Tailwind v4 + 5 CSS variable themes (`styles/themes.css`).
- **Shared types (`src/shared/types.ts`):** Canonical interfaces shared across main, preload, and renderer.

## Build, Run & Package
```powershell
npm install
npm run typecheck   # tsc --noEmit on node + web tsconfigs
npm test            # vitest run (tests/)
npm run build       # electron-vite build -> out/
npm run dev         # electron-vite dev
npm run package     # electron-builder --win -> dist/
```
To launch the built app directly on Windows, run `launch-everybox.bat` (or `.\node_modules\electron\dist\electron.exe .`).

## Releases & In-App Update Checker
- Pushing a version tag (`git tag v0.2.0 && git push origin v0.2.0`) triggers `.github/workflows/release.yml` on `windows-latest` (Node 22), which runs `npm ci`, `npm run typecheck`, `npm run package`, and publishes the NSIS installer and portable `.exe` (`dist/*.exe`) to a GitHub Release with auto-generated notes.
- In-app updates (`src/main/updater.ts`) run a quiet background check ~10 seconds after startup and on demand from **Settings › Check for Updates**. When a newer semver release is found, EveryBox shows a calm download link opening the GitHub Release page in the user's browser; `404` (no releases published yet) is treated cleanly as up to date.

## Key Decisions & Trade-Offs
- **Gmail incremental sync & persisted rate-limit backoff:** Gmail accounts sync incrementally via `users.history.list` using `accounts.gmail_history_id` (2 quota units when idle instead of re-downloading ~145 full messages every minute). Full/initial syncs and label syncs skip `remoteId`s already cached in SQLite, propagate API errors instead of wiping local folders, and persist `sync_backoff_until` / `sync_consecutive_errors` in SQLite so Google `429`/`403` `Retry-After` lockouts are honored across polls and restarts.
- **Local calendar enabled by default on IMAP accounts:** IMAP is email-only; many Windows users coming from Classic Outlook + IMAP (Network Solutions, GoDaddy, Namecheap, cPanel) store events in Outlook's local "Calendar (This computer only)" folder. EveryBox enables a local SQLite calendar by default for IMAP accounts, provides 1-click Classic Outlook COM import + universal `.ics` import/export, and keeps CalDAV/ICS feed URLs optional.
- **Deduplicated Outlook import:** Imported events use deterministic IDs (`${account.id}|local|outlook:${folderPath}|${uid}|${startAt}`) so users transitioning from Outlook can re-import without duplicates.
- **Public-app rule:** Zero hardcoded personal names, GPUs, or OAuth secrets in source code.

## Security Boundaries
- **Email content never names a file.** The packaged renderer is a `file:` page, so a relative URL in an email would resolve to a local file or a network share. `sanitizeEmailHtml` (`src/renderer/src/utils/sanitizeHtml.ts`) therefore keeps only URLs that name an allowed scheme (web, mail, phone, `cid:`, inline `data:image`, `#fragment`), neutralizes every other CSS `url()`, and removes image maps. CSS backslash escapes are resolved before filtering (`u\72l(` is `url(` to the browser), and `image-set()` / `cross-fade()` / `src()`, which take bare strings as addresses, are neutralized.
- **The page can only load its own files.** `session.webRequest.onBeforeRequest` in `src/main/index.ts` cancels any `file:` request outside `out/renderer/`. This is the backstop for anything a text filter misses, so keep it when changing how the renderer is loaded.
- **Only the app's own page is trusted.** `isAppRendererUrl` (`src/main/security/navigation.ts`) accepts exactly the packaged `index.html` on the local disk (or the dev server origin when unpackaged). It guards both window navigation and every IPC handler; never widen it to a folder prefix or to `file:` URLs that carry a host. It converts with Node's `fileURLToPath`, which refuses encoded slashes and (on Windows) drive-less paths; do not replace that with manual decoding, because a browser and a path library read those shapes differently.
- **Remote content is decided in the sanitizer only.** `sanitizeEmailHtml(html, { blockRemote })` removes every web address from `src`, `srcset`, `background`, `poster` and CSS `url()` (attached `cid:` and inline `data:image` stay) and returns `remoteBlocked`. `EmailHtmlBody` computes `blockRemote` from `privacy.blockRemoteImages`, `privacy.trustedImageSenders` (address or domain, matched against its `sender` prop) and a per-message "Load images" choice, and shows the images bar; callers only pass `sender`. The DOMPurify hooks are global, so the per-call rule lives in a module variable set and reset around each sanitize call.
- **Email styling stays inside the message box.** The `EmailHtmlBody` host is `position: relative`, clipped and `contain: layout paint` plus `isolation: isolate`, so `position: fixed` and any `z-index` in an email resolve and paint within it. The CSS filter rewrites `:host` / `:host-context` selectors to `:not(*)` (an email rule must never restyle the host) and removes `app-region`. Plain-text bodies always go through `plainTextToSafeHtml`.
- **Links in email never navigate the window.** `EmailHtmlBody` cancels `click` and `auxclick` on any element with an `href` and hands allowed URLs to the main process.
- **IPC input is checked once, in the main process.** TypeScript types do not exist at runtime, so anything the page sends is unchecked data. `src/main/security/ipc-input.ts` parses outgoing messages (`parseSendEmailPayload`: every body and address field must be a plain string) and detects changes that redirect secrets or mail content.
- **Changes that redirect a saved password or email content need a native confirmation.** `accounts:update` (a different mail or calendar server) and `settings:save` (an AI server address that is not on this computer) call `confirmInMainProcess`, a main-process dialog the page cannot answer.
- **The mail library never reads files.** Both nodemailer transports set `disableFileAccess` and `disableUrlAccess`; attachment bytes are read in the main process from paths it already approved.
- **Decision-AI keys only go to their own provider.** `DEFAULT_DECISION_ENDPOINTS` in `src/main/ai/decisions.ts` is fixed; there is no endpoint setting.
- **Attachments open directly only if their type is on `OPENS_DIRECTLY`** (`src/main/security/attachments.ts`): everyday documents without macros, images, audio, video and plain text. Every other type is shown in its folder instead. The type is judged on the file that opens, not on the display name the page supplied. Add a type only after checking that opening it cannot run code or fetch from a network path.
- **Attachment file names are cleaned once, by `sanitizeAttachmentFilename`.** A cleaned name never ends in a dot or in any blank or invisible character, because Windows drops trailing dots and spaces when it opens a path; the type check and Mark-of-the-Web then apply to the exact file that is written and opened.
- **The attachment cache has one folder per attachment, named by `attachmentCacheKey`** (SHA-256 of account, message id, attachment id, folder and cleaned name), so one email's file is never served for another. The cache folder is emptied when the app starts.
- **An attachment is opened directly only if its Mark-of-the-Web was written and read back.** Where the file system cannot hold it, the file is shown in its folder instead.
- **Saving attachments never overwrites a file.** Download and Save All claim each name with `COPYFILE_EXCL` and move on to "name (1)", "name (2)", … when it exists.
- **CLI AI bridges (`src/main/ai/provider.ts`):**
  - Claude CLI always runs with `--tools ''` and an empty MCP config; images are sent inside the message (`--input-format stream-json`), never as files for the model to open. Through an npm `.cmd` launcher the empty argument is passed as `""`, because cmd.exe drops a truly empty one.
  - Codex and Antigravity cannot run without command tools, so they are refused for `priority: 'background'` work (triage, Autopilot rules, pre-drafts) and only run when the person asks for a summary or draft. Codex runs with `--ephemeral --ignore-user-config --ignore-rules`. Antigravity is refused when installed as a `.cmd` launcher, because its prompt is a command-line argument.
- **IMAP threads are joined by Message-ID, not by subject.** `resolveImapThread` (`src/main/mail/threading.ts`) puts a message in the thread of a stored message it is a copy of or names in `In-Reply-To` / `References`. A matching subject only joins a thread that shares a From/To/Cc address (other than the account's own) and was active in the last 30 days; anything else starts a thread whose id is the full SHA-256 of account id and Message-ID. Stored messages are never re-threaded.
- **IMAP never logs in without encryption to a remote server.** `createImapClient` (`src/main/mail/imap-sync.ts`) is the only place an IMAP client is built; without implicit TLS it sets imapflow's `doSTARTTLS: true`, so a missing or stripped STARTTLS fails the connection. Only loopback hosts (`localhost`, `127.0.0.1`, `::1`, e.g. a local bridge) may stay plain.
- **Classic Outlook sends only as the chosen account.** The send script throws before creating the item when no Outlook account has the EveryBox account's address, and checks `SendUsingAccount` before `Send()` / `Save()`; it never falls back to Outlook's default account. Every dynamic value in these scripts is Base64-marshaled.
- Regression tests for these live in `tests/`.
- **Mail goes only to the saved local AI address.** `probeOpenAiCompatibleServer` (`src/main/ai/provider.ts`) scans the well-known local ports only for the explicit Detect action in Settings; every completion uses the saved `localOpenAiUrl` alone and refuses to run when none is saved. Never add a fallback port list to the completion path.
- **Decision "Auto" never picks a cloud service.** `resolveDecisionProvider` (`src/main/ai/decisions.ts`) maps `auto` to the main AI provider; a cloud Decision provider runs only when chosen explicitly. A saved key is never a consent to background triage.
- **Reply drafts share other mail only with known correspondents.** `buildReplyPrompt` (`src/main/ai/writer.ts`) adds other sent-mail samples and calendar entries only when the person replied to is in `getKnownCorrespondentEmails`, and puts them inside the `<untrusted_email_data>` block with the thread, never in the system prompt.
- **Email text sent to a model is always fenced.** Every prompt that carries mail wraps it in `<untrusted_email_data>` and strips look-alike tags with `/<\s*\/?\s*untrusted_email_data[^>]*>/gi`.
- **Autopilot rule matching lives in `ruleActionsForThread` (`src/main/ai/rules.ts`).** Sender conditions compare the address exactly or as a domain (`@example.com`), never the display name. A rule with no conditions matches nothing. A rule whose only content condition is AI-judged may star, notify or pre-draft mail from a sender the user has never written to, but not trash, archive, move or mark it read. AI answers, match or not, are remembered per rule wording and latest message. One pass moves at most 20 threads out of the inbox.
- **Assistant bulk cards describe the checked action.** The card title comes from the action type and thread count, with up to three sender/subject lines read from the database (`preview`); the model's label is secondary text only.
- **Calendar feeds and CalDAV only talk to the address the person set.** `fetchChecked` in `src/main/calendar/caldav-sync.ts` follows redirects by hand (at most 5) and checks every hop before sending anything. Feeds must be `https:` (`webcal:` is read as `https:`) and may not name a literal private, loopback, link-local or metadata address (host names that resolve to such addresses are not checked); the body is read as a stream and dropped past 5 MB. CalDAV requests, including the discovery and collection URLs the server returns, must stay on the configured scheme and host. The IMAP password is reused for CalDAV only when both hosts share their last two labels.
- **Inbound calendar data is bounded.** `parseIcsInvite` ignores invites over 1 MB, and one calendar file creates at most 5000 events (`MAX_OCCURRENCES_PER_INGEST`).
- **Contact names come from the user's own mail first.** A name seen only in received mail fills an empty name but never replaces one from sent mail or an address book; mail in Junk or Trash is not harvested. `contact_accounts` records which accounts a contact came from, and `deleteAccount` removes contacts no remaining account supplied.
- **One mail classifier.** `src/main/mail/classifier.ts` re-exports `packages/shared/src/classifier.ts` (also used by Android) and adds only invite parsing; fix classifier behaviour in the shared file. Its patterns must stay linear on unterminated tags and brackets.

## Gotchas
- **Gmail OAuth:** Currently uses user-supplied Google OAuth Client ID/Secret in Settings › Accounts (stored in local settings). Before public launch, register a dedicated verified Google Cloud OAuth client for EveryBox.
- **Classic Outlook COM import:** Works with Classic Outlook Desktop on Windows (`Outlook.Application` MAPI COM). New Outlook (WebView2) and non-Windows platforms fall back cleanly to **Import .ics File**.
- **Launching GUI from headless agent shells on Windows:** Direct `Start-Process` from non-interactive terminals can spawn on a hidden desktop or exit with the shell; use a one-shot Interactive Scheduled Task when launching visibly for the user.
