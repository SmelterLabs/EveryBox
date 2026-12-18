# EveryBox — User Guide

EveryBox brings all of your email accounts and calendars into one calm Windows desktop app, with multi-account focus toggles and private local AI.

## Getting Started

### Connecting Email & Calendars
Open **Settings › Accounts** (gear icon in the sidebar):
- **Gmail + Google Calendar:** Click **Sign in with Google** to link both Gmail and two-way Google Calendar in one step (requesting only mail and calendar event/read permissions, never full account administration). Repeat for as many Gmail accounts as you like. On pre-GA or custom builds without a bundled verified Google Cloud OAuth client, click **Import Google OAuth JSON** (or enter your Desktop OAuth Client ID and Secret, stored encrypted with Windows DPAPI) in **Settings › Accounts** first.
- **IMAP / SMTP (Network Solutions, GoDaddy, Fastmail, cPanel, etc.):** Enter your email, password (or app password), and IMAP/SMTP host. Every IMAP account automatically gets a **built-in local calendar** in EveryBox — you can optionally add a CalDAV URL (two-way sync) or a read-only ICS feed URL if your provider hosts one. Feed URLs must start with `https://` or `webcal://`. EveryBox reuses your mail password for CalDAV only when the CalDAV server is in the same domain as your IMAP server; otherwise enter a separate CalDAV password.

### "Updating your mail database"
After some updates, EveryBox reorganizes the mail stored on your computer the first time it starts. A small window shows the progress and the app opens by itself when it is done. It happens once, usually in seconds (longer for a large mailbox on a busy computer), and the mail file on disk may grow during it. If you close the window, nothing is lost and the update starts over at the next launch.

### How Quickly New Mail Arrives
- **IMAP accounts:** new mail shows up within a few seconds of reaching your mail server, because the server tells EveryBox the moment it lands.
- **Gmail accounts:** EveryBox asks Gmail for new mail every 15 seconds. Change this in **Settings › Appearance › Check Gmail for New Mail** (5 to 60 seconds). A shorter time shows sign-in codes sooner and uses a little more network data.
- **Classic Outlook accounts:** checked about once a minute.

**On the Android app:**
- **Folders:** tap the menu button at the top left of Mail (or swipe in from the left edge) to open the folder pane: your accounts, the built-in folders (Inbox, Starred, Sent, Drafts, Archive, Trash, Junk, All Mail) and your own folders. Your own folders appear for accounts synced through EveryBox on your computer (Phone Sync). Tap the folder-plus button beside an account to make a folder; touch and hold a folder to rename it, make a folder inside it, or delete it. Deleting a folder keeps its mail: it moves to Archive (on Gmail the label is removed). A folder that contains other folders is deleted from the computer.
- **Move to folder:** open a conversation and tap the folder button in the toolbar, or touch and hold conversations in the list to select them and tap the folder button there. Search the list by typing, or pick a folder of another account to move mail between accounts (EveryBox asks first; that move cannot be undone from the phone). Moves inside one account can be undone for a few seconds. Accounts signed in on the device directly can be moved between Inbox, Archive and Trash.
- **Where each message is:** in a conversation with messages in more than one folder, each message that is not in the folder you are viewing shows a small tag naming its folder, as on the computer.
- **Tablets:** the same app adapts to the screen. A wide screen (landscape tablet) shows folders, the conversation list and the open conversation side by side; the menu button hides or shows the folder pane. A medium screen (portrait tablet) shows the list and the open conversation, with folders in the slide-out pane. Rotating or resizing the window switches between them.
- **While the app is open:** IMAP mail shows up about ten seconds after it reaches your mail server; other accounts are checked every 15 seconds.
- **While the app is closed:** every account is checked about every 15 minutes (Android may wait longer when the phone has been sitting idle), and you get a notification for new mail and sign-in codes. Tapping a notification opens that email. Turn this off under **Accounts & Settings › Advanced › New Mail While EveryBox Is Closed**.
- **Instant notifications (optional, same place):** keeps a connection open so IMAP mail is announced in about ten seconds and other accounts within a minute or two. It uses more battery, and Android shows a small permanent notification while it is on.
- Allow notifications when the app asks, or nothing will be shown.

### Importing Your Calendar from Classic Outlook or `.ics`
Open the **Calendar** tab and click **Import / Export**:
1. Choose which EveryBox account should own the imported events.
2. **Import from Classic Outlook (Windows):** Click **Scan Outlook** to detect your local Outlook Desktop calendars (including *"Calendar (This computer only)"*), then click **Import** next to any calendar. You can re-run this anytime — existing events update without creating duplicates.
3. **Import `.ics` File:** Import any `.ics` calendar export from Outlook, Apple Calendar, Thunderbird, Google Calendar, or webmail.
4. **Export `.ics` Backup:** Save your currently visible calendar(s) to a standard `.ics` file.

## Multi-Account Focus & Workspaces
- Use the sidebar account toggles to view **All accounts**, solo a single account, or select any subset.
- Both **Mail** and **Combined Calendar** obey the active account selection.
- Switch saved **Workspaces** from the top bar switcher or with `Ctrl+1`, `Ctrl+2`, `Ctrl+3`.

## Themes, Color Palettes & Experience Shells
- **5 Curated Color Palettes:** Open **Settings › Appearance** to pick from **Dark**, **Black (OLED)**, **Graphite**, **Light**, and **Paper** using visual mini-preview swatches.
- **3 Experience Shells:** Open **Settings › Themes** to switch between **EveryBox** (default 3-pane calm workspace), **Outlook Classic** (Office ribbon, Favorites & folder tree, right reading pane, bottom status bar), and **Gmail** (floating Compose pill, category tabs, full-width or resizable split-pane reading). All three shells share your accounts, AI Draft cards, Autopilot, Combined Calendar, and `Ctrl+scroll` pane zoom.

## Reading & Composing Email
- **Clean incoming rendering:** Emails render at crisp native 100% scale inside a sandboxed reader. In dark themes, heavily designed newsletters automatically display on a clean light paper card so colors and logos stay legible, and any message can be switched between light and dark canvas with the per-message toggle button.
- **Collapsed quoted replies:** Previous messages in a reply chain are folded behind a `···` button so you can read the latest reply first and expand earlier context on demand.
- **Where each message lives:** A conversation gathers its messages from every folder. When a message is not in the folder you are looking at, a small grey tag beside it names where it is (for example **Archive**, **Sent**, **Trash** or one of your own folders). Messages in the current folder have no tag; in search results and other views that span folders, anything outside the Inbox is tagged.
- **Rich-text Composer & clean drafts:** Write with paragraphs, bold/italic/underline, bullet and numbered lists, links, and clean paste handling. Reopening a saved draft keeps your editable text separate from your signature and quoted thread so nothing gets flattened or duplicated.
- **Per-account Signatures:** Configure an optional signature for each account (and toggle it on or off per account) under **Settings › Accounts › Email Signatures**. Both Composer replies and one-click AI Draft replies use your configured signature and formatting.
- **Consistent outgoing formatting:** Sent messages ship as standards-compliant `multipart/alternative` (both a cleanly formatted plain-text version with real paragraph breaks and bullets, and a clean sans-serif HTML version) so recipients in Gmail, Outlook, Apple Mail, and mobile clients see exactly what you wrote.

## Keyboard Shortcuts
- `Ctrl+K` — Command Palette
- `T` / **Start triage** — One-by-one full-window Triage (`E` Archive, `H` Snooze, `R` Reply, `J` Next, `Esc` Exit)
- `Alt+Ctrl+S` — Insert Snippet while composing

## Private AI ($0 Extra API Cost)
Open **Settings › AI** to choose your preferred engine:
- **Ollama / LM Studio** (100% local on your PC)
- **Claude CLI / Codex CLI / Antigravity CLI** (uses your existing subscription). EveryBox runs these tools with their command, file, web and app tools switched off, so an email cannot make them do anything on your PC. If one reaches for a tool anyway, EveryBox stops it and tells you instead of showing its answer; that usually means the email contains instructions aimed at the AI. Codex CLI and Antigravity CLI run when you ask for something (a summary, a draft, the AI Assistant), not on mail that just arrives.
- Optional **Anthropic / Gemini / OpenAI** API keys

For a local OpenAI-compatible server (llama.cpp, vLLM), click **Detect** or enter its address. EveryBox sends mail only to the address you saved; with no address saved, background AI does not run.

**Decision Provider › Auto** uses your main AI engine. A cloud key you saved for drafting never turns on cloud triage by itself; pick a cloud Decision provider explicitly if you want one. Switching your main AI provider, background failover provider, or Decision AI provider to a cloud or CLI service (or pointing local AI at another computer) always asks for confirmation in a native Windows dialog first. The text under the selector says where mail is sent for your current choice.

**Finding mail by person:** in the search bar or the assistant you can write "from maya", "to:maya" or "emails I sent to maya". The name is matched against your contacts, so a slightly misspelt name still finds the person, and "I sent to" shows only mail you sent. Search covers the mail stored on this computer; EveryBox keeps the most recent messages of each folder, so older mail may not appear, and the assistant tells you from which date sent mail is stored.

**Autopilot rules:** a "from" condition matches the sender's address exactly, or a whole domain when it starts with `@` (for example `@example.com`); the display name is never used. When you create a plain-English rule in **Autopilot**, EveryBox compiles it and shows a **Review & Preview Matches** card with currently matching inbox emails (and notes if keyword fallback was used) before you turn it on. You can edit any saved rule inline, preview matches again, undo multi-action Autopilot runs in one click, and test any learned Voice Profile on a sample email directly from the Voice Profiles section. A rule that relies only on an AI question can star, notify or pre-draft mail from people you have never written to, but it will not trash, archive, move or mark that mail read. Reply drafts include your other sent mail and calendar only when you are replying to someone you have written to before.

**AI Assistant, streaming & cloud-failover confirmation:** the AI Assistant remembers prior turns in the current chat so follow-ups ("Archive those", "What about next week?") resolve cleanly, streams answers and reply drafts live as tokens arrive, offers one-click cards to add calendar events, book free slots, or open draft replies, and routes bulk archive/trash through undoable toasts. Interactive Assistant questions and manual AI reply drafts never silently switch to cloud AI. Automatic local-to-cloud failover runs only for background AI work (such as Autopilot pre-drafts) when you explicitly choose and confirm a cloud background provider in **Settings › AI**, and any resulting AI Draft card displays a **Cloud failover** badge. When AI is unconfigured, clicking **Draft Reply with AI** opens the compact AI setup card inline; when Codex CLI or Antigravity CLI is active without a background provider, EveryBox pauses background AI and displays a one-line status banner with a direct link to AI Settings.

## Updates & Version
Open **Settings › Updates** to see your running version and manage updates:
- **Version display:** Always visible on the main screen (top bar in EveryBox and Gmail layouts; bottom-right status bar in Classic Outlook) and in **Settings › Updates**. Tagged releases show as `EveryBox vX.Y.Z`; builds running ahead of the latest tagged release show as `EveryBox vX.Y.Z+N · <short-sha>`. Clicking the version badge opens **Settings › Updates**. Connected services (such as the Mobile Companion Bridge) are shown separately.
- **Update channels:**
  - **Stable (default):** Tracks tested GitHub Releases with ready-to-run Windows installers. Recommended for everyday use.
  - **Main:** Tracks the latest commits on `main` for contributors running EveryBox from a local git checkout.
- **Updating safely:** EveryBox checks quietly at startup and every 45 minutes. When an update is ready for your selected channel, a bright **Update available** button appears in the top bar. Clicking it opens a confirmation dialog before anything downloads or restarts, showing the version change, what happens next (installer download on Stable, or pull + rebuild + relaunch on a clean Main git checkout), whether the Mobile Companion Bridge will restart, and whether any unsent drafts or active syncs are open.

## Safety & Privacy Notes

**Local storage at rest & Windows BitLocker:** EveryBox encrypts your saved passwords, Google OAuth tokens, AI API keys, and phone-pairing keys using Windows DPAPI (`secrets.dpapi.json`), tied to your Windows sign-in. Your synced messages, search index, and calendar cache live locally on your PC in a SQLite database under `%APPDATA%\everybox\` (with deleted messages zeroed inside database pages; on Android, the companion app encrypts its mail database with SQLCipher). Because the desktop SQLite database itself is not separately encrypted on disk, protect your PC against physical loss or theft by keeping **Windows Device Encryption** or **BitLocker** turned on (**Windows Settings › Privacy & security › Device encryption** or **BitLocker Drive Encryption**) and using a password- or PIN-protected Windows user account.

**Phone Sync** is encrypted between EveryBox Desktop and the paired phone. Scanning the QR code (or opening the pairing link) only fills in the pairing screen and shows which address it will contact; tap **Pair with Desktop** to connect. For manual setup, copy the pairing link from **Settings › Phone Sync** and paste it on the phone. An account already paired with another desktop is left alone until you remove it from the phone. Right after the desktop app starts, a phone with a slow clock may see one refused sync; the next one works.

**Remote images & Trusted Image Senders:** Fresh installs block remote web images and external CSS backgrounds by default (existing upgraded installations keep their saved preference) and strip `1×1` tracking pixels so senders cannot tell when you open an email. Click **Load images** on a message to view images once, or **Always load from…** to trust that sender. Trusted-sender auto-load applies only when your mail provider verified the sender (`Authentication-Results`) and never in Junk or Trash. Manage your allowlist anytime under **Settings › Privacy › Trusted Image Senders** — click **Remove** next to any sender or **Revoke all** to block their remote images again. Because Classic Outlook COM cannot expose `Authentication-Results` headers, Classic Outlook accounts match trusted senders by the `From:` address outside Junk and Trash and show an inline note in **Settings › Privacy** and above affected messages.

**Lookalike senders & deceptive links:** A sender whose domain uses non-Latin letters is shown with its ASCII (`xn--`) form and a warning, and a display name that spells a known brand with look-alike or invisible characters gets the same warning as the plain spelling. Mail that merely claims to come from your own address is not treated as sent by you. Hovering any link in an email or calendar invite previews `Opens <host>` (showing ASCII `xn--` hostnames on internationalized domains), and deceptive `userinfo@host` links (such as `https://bank.example@evil.example`) stay unlinked in plain text, display a deceptive-link warning in HTML emails, invites, and right-click menus, and are blocked from opening.

**Local AI Agent (MCP) privacy:** EveryBox's built-in local MCP server (**Settings › MCP**) is off by default and strictly read-only. Turning MCP on or widening what agents can read (unhiding an account, folder, or sender) requires confirmation in a native Windows dialog; tightening privacy saves immediately. Hidden sender rules accept an exact address, `@domain`, or `domain` (including subdomains like `alerts@mail.company.com`) and hide any conversation or scheduled email where a hidden sender appears in `From`, `To`, `Cc`, or `Bcc` — excluding hidden items from `read_thread`, search, overview, waiting lists, and mailbox unread counts alike.

**Assistant and Autopilot:** assistant cards list every conversation they will touch and act on exactly that list; an assistant trash always moves to Trash. Rules that archive, trash or move skip a conversation that also holds mail from a different sender (your own replies do not count), and sign-in-code clean-up leaves a conversation alone unless every message in it is a code. Habit suggestions show the sender's address next to the name. A rule runs again when new mail joins a conversation it already handled, for example when a sender mails the same promotion twice; a conversation you moved back yourself is left alone until new mail arrives in it. A rule that says "delete" moves mail to Trash, where it can still be recovered; Autopilot never deletes mail for good.

**Calendar:** On `.ics` email invites, **Accept**, **Maybe**, and **Decline** send real calendar RSVPs (Google Calendar or CalDAV/iTIP) and **Reply** opens an optional email reply to the organizer; **Add to calendar** adds a received invite locally without inviting its guests. Invite cards and AI-detected meeting banners check all connected accounts and warn you inline if a meeting conflicts with another event, and AI-detected meetings offer **Review & Add** to pick the account and edit details before saving. Highlighting text in an email and choosing **Create calendar event from selection** extracts dates, times, and meeting links automatically. Deleting a remote Google Calendar or CalDAV event (or removing a cancelled remote/Outlook meeting) asks for a native confirmation first, noting when a recurring CalDAV series will be removed. When an organizer cancels a meeting, the email's card offers **Remove from calendar**: it takes that meeting (one date of a repeating meeting, or the whole series, whichever was cancelled) off your calendar and moves the notice to Trash. Nothing is sent to the organizer. If an invite's link or organizer differs from the event already on your calendar, a warning replaces "On your calendar". A subscribed feed shows what the feed currently contains, so events removed from it disappear on the next sync. A repeating event whose rule can never produce a date is left out.

**Replies and Classic Outlook:** quoted text keeps its colours, fonts, tables and images, but positioned or overlapping layout is flattened, and a very wide quote scrolls inside its own block. A Classic Outlook message too large to show says so and can be opened in Outlook.
