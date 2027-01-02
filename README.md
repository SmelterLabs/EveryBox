<div align="center">
  <img src="build/icon.png" alt="EveryBox Logo" width="96" height="96" />
  <h1>EveryBox</h1>
  <p><strong>Every inbox and calendar in one calm place — with instant multi-account focus, &#36;0 extra-cost private AI, a built-in MCP prompt-injection firewall for AI agents, and encrypted Android phone &amp; tablet sync.</strong></p>
  <p><em>Windows 10 / 11 Desktop · Linux Desktop (<code>.deb</code>, new) · Android Phone &amp; Tablet Companion (<code>apps/mobile</code>) · macOS &amp; iOS Planned Next</em></p>

  <p>
    <a href="https://github.com/SmelterLabs/EveryBox/releases/latest"><img src="https://img.shields.io/github/v/release/SmelterLabs/EveryBox?style=flat-square&color=2563EB&label=Release" alt="Latest Release" /></a>
    <img src="https://img.shields.io/badge/Android-Phone%20%26%20Tablet%20Companion-059669?style=flat-square&logo=android&logoColor=white" alt="Android Phone & Tablet Companion" />
    <img src="https://img.shields.io/badge/MCP-Prompt--Injection%20Firewall-DC2626?style=flat-square" alt="MCP Prompt-Injection Firewall" />
    <img src="https://img.shields.io/badge/Private%20AI-%240%20Extra%20Cost-6D28D9?style=flat-square" alt="Private AI $0 Extra Cost" />
    <img src="https://img.shields.io/badge/Storage-Local%20SQLite%20%2B%20OS%20Keyring-0F766E?style=flat-square&logo=sqlite&logoColor=white" alt="Local-First SQLite + OS Keyring" />
    <a href="https://github.com/SmelterLabs/EveryBox/actions/workflows/ci.yml"><img src="https://github.com/SmelterLabs/EveryBox/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  </p>

  <p>
    <a href="https://github.com/SmelterLabs/EveryBox/releases/latest"><strong>Download for Windows or Linux</strong></a> ·
    <a href="#why-you-need-everybox">Why EveryBox?</a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="#highlights">Highlights</a> ·
    <a href="#built-in-mcp-prompt-injection-firewall-for-ai-agents">MCP Firewall</a> ·
    <a href="#whats-new-in-080">What's New</a> ·
    <a href="#quick-start">Quick Start</a>
  </p>

  <br />
  <img src="docs/screenshots/inbox.png" alt="EveryBox Unified Inbox and Today Brief" width="100%" />
</div>

---

## Why You Need EveryBox

Your email and calendar shouldn't feel like a second job — and you shouldn't have to pick between four bad options:

1. **Drowning in browser tabs** across 4–6 Gmail, work, and custom-domain IMAP accounts while double-booking meetings across disconnected calendars.
2. **Handing raw Gmail or IMAP credentials straight to AI agents** where a single malicious email or calendar invite can hijack the agent via indirect prompt injection.
3. **Paying a \$20–\$40/month "AI email tax"** just to route your private correspondence through a third-party cloud relay.
4. **Fighting sluggish web-wrapped clients** like New Outlook that strip away local speed, Classic Outlook workflows, and legacy IMAP calendars.

**EveryBox ends the trade-off.** It puts every inbox and every calendar into **one fast, local-first workspace** — with instant multi-account focus toggles, private AI that costs **\$0 extra**, a **read-only local MCP prompt-injection firewall** sitting safely between your mail and your AI agents, and encrypted desktop-to-Android phone and tablet sync.

### What Changes the Day You Switch
- **Calm clarity in seconds:** Open EveryBox and immediately see what actually needs you — *Unread from People*, *Waiting on You*, today's deduplicated combined schedule with 1-click **Join** buttons, and 1-click **2FA sign-in code copy pills**.
- **One click to switch hats:** Running personal mail, a company inbox, and client accounts? Hit `Ctrl+1..9` or click an account toggle and watch **both your inbox and your combined calendar** filter together instantly.
- **Connect AI agents without handing them the keys to your inbox:** Claude Desktop, Cursor, and local agents query EveryBox's **read-only local MCP firewall** instead of holding raw OAuth/IMAP tokens — with per-call randomized `<email_content_…>` prompt-injection boundaries, zero send/delete tools, and fail-closed account, folder, and sender/domain filters.
- **Private AI with zero monthly upcharge and zero cloud middleman:** Run 100% locally on **Ollama / LM Studio**, bridge your existing **Claude / Codex / Antigravity CLI** subscriptions (sandboxed with tools disabled), or bring your own API keys. EveryBox connects straight from your device to your mail providers — and stays 100% functional even with AI turned completely off.
- **Built like real desktop software:** ~1-second cold startup, local SQLite + FTS5 full-text search, IMAP IDLE push arrival, a persistent mutation outbox so actions survive restarts, and your choice of **EveryBox**, **Classic Outlook**, or **Gmail** desktop layouts across 5 calibrated themes.

### EveryBox vs. The Usual Trade-Offs

| What Matters Daily | EveryBox | Browser Webmail Tabs | Web-Wrapped New Outlook | Paid Cloud-AI Mail Apps |
| :--- | :---: | :---: | :---: | :---: |
| **Coupled Mail + Calendar focus toggles (`Ctrl+1..9`)** | Yes | No | No | Rare / limited |
| **Read-only local MCP prompt-injection firewall for agents** | Yes (randomized boundaries + filters) | No | No | No |
| **\$0 extra-cost private AI (Local LLM / CLI / BYOK)** | Yes | No | Paid Copilot add-on | \$20–\$40/mo cloud fee |
| **No third-party cloud mail proxy** | Local SQLite on disk | Provider-siloed | Microsoft cloud sync | Cloud-relayed |
| **Classic Outlook UI mode + 1-click COM calendar import** | Yes | No | Being phased out | No |
| **Built-in local calendar for IMAP accounts** | Yes | No | Limited | No |
| **Encrypted Desktop ↔ Android Phone & Tablet sync** | XChaCha20-Poly1305 LAN/VPN | Separate web apps | Cloud-only | Cloud-only |

---

## How It Works

1. **Connect your accounts.** Type your email address and EveryBox picks the right way in: Google sign-in, Microsoft sign-in, or your provider's own mail servers. It checks that mail arrives, sending works and your calendar connects before you rely on it.
2. **Everything lands in one place.** Your computer talks straight to your mail and calendar providers and keeps a copy on its own disk, so search is instant and your mail is there offline. No EveryBox server sits in between.
3. **Focus on what you need.** Show every account together, or click one account or Workspace and watch mail and calendar follow.
4. **Add AI only if you want it.** Use a model on your own computer, a subscription you already pay for, or your own key. Without AI, everything else works the same.

---

## Highlights

### Built-In MCP Prompt-Injection Firewall for AI Agents

Connecting AI agents directly to Gmail, Microsoft 365, or IMAP is risky: **any stranger can email you hidden instructions**, and an agent holding raw mail credentials can be tricked into leaking data, replying to attackers, or deleting threads.

EveryBox sits locally in front of your accounts as a **read-only MCP firewall** (`everybox-windows` over stdio JSON-RPC 2.0):

- **Per-call randomized prompt-injection boundaries:** Every tool call generates a fresh randomized tag (`<email_content_…>`), strips any attacker-supplied matching tags, and wraps **every untrusted field** — email bodies, subjects, snippets, sender/recipient display names & addresses, attachment filenames & MIME types, and calendar event titles, calendar names, and locations.
- **Structurally read-only by design:** Opens the local SQLite database in `{ readOnly: true }` mode and exposes **zero send, reply, archive, move, or delete tools**. Even if an attacker crafts a prompt injection inside an email, the connected agent cannot mutate or send mail through EveryBox.
- **Zero raw credentials shared with agents:** Claude Desktop, Cursor, or custom local agents never see your Gmail OAuth tokens, IMAP passwords, or Windows DPAPI / Linux keyring secrets.
- **Fail-closed privacy perimeter (accounts, folders, senders & subdomains):** Hide entire accounts, sensitive folders (Junk, Trash, and Drafts are hidden by default), or specific senders, `@domain`, or bare domains (including subdomains) across `from`/`to`/`cc`/`bcc` — enforced uniformly across search, thread reads, overviews, waiting lists, and even mailbox unread counts. If every account is hidden, nothing is exposed.
- **Native confirmation gate on widening visibility:** Enabling MCP or broadening which accounts, folders, or senders agents can read requires an explicit native OS confirmation dialog.

Enable it in **Settings › MCP Agents** (which toggles access, lets you manage shared accounts, hidden folders, and hidden senders/domains, and copies the ready-to-paste client JSON) and point Claude Desktop, Cursor, or any MCP client at the local server:

```json
{
  "mcpServers": {
    "everybox": {
      "command": "node",
      "args": ["<path-to-EveryBox>/out/main/mcp-server.js"]
    }
  }
}
```

**Exposed read-only tools:** `get_context`, `search_mail`, `overview`, `read_thread`, `list_waiting`, `upcoming_calendar`, `get_meeting_prep`, and `find_free_slots`.

---

### Inside EveryBox

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Autopilot Rules, Habit Learning &amp; Voice Personas</strong><br />
      Plain-English AI rules with Match Preview and undo logs, background pre-drafts, 2FA auto-clean, local Habit Learning suggestions, and distinct learned writing voices for Personal, Business (General), Customer, Colleague, and Executive mail.<br /><br />
      <img src="docs/screenshots/autopilot.png" alt="EveryBox Autopilot and Voice Personas" width="100%" />
    </td>
    <td width="50%" valign="top">
      <strong>Combined Multi-Account Calendar &amp; Real RSVPs</strong><br />
      Day / Week / Month views obeying your account focus toggles, cross-account duplicate merging, real Accept / Maybe / Decline RSVPs, Propose New Time, Forward Invite, conflict warnings, implicit email event detection, and 1-click Outlook import.<br /><br />
      <img src="docs/screenshots/calendar.png" alt="EveryBox Combined Calendar" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Classic Outlook &amp; Gmail Shells (1-Click Switch)</strong><br />
      Prefer Classic Outlook's familiar ribbon, Favorites, Focused/Other split, and reading pane — or a clean Gmail layout? Switch UI shells anytime across 5 WCAG-calibrated themes, with private AI built right in.<br /><br />
      <img src="docs/screenshots/outlook-classic.png" alt="EveryBox Classic Outlook UI Shell" width="100%" />
    </td>
    <td width="50%" valign="top">
      <strong>Android Phone &amp; Tablet Companion (<code>apps/mobile</code>)</strong><br />
      One adaptive Android build for phones and tablets (1-, 2-, and 3-pane layouts) with encrypted QR-paired Companion Bridge sync, folders, calendar views, meeting invites, attachments, Workspaces, Triage, Inbox Assistant, and Autopilot.<br /><br />
      <img src="docs/screenshots/mobile-android.png" alt="EveryBox Android Mobile Companion" width="100%" />
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <strong>Write Where You Read</strong><br />
      New messages, replies, forwards and drafts open in the reading pane with your list still in view. Double-click the top bar to move to a floating window and back; your text and cursor stay put.<br /><br />
      <img src="docs/screenshots/compose.png" alt="Writing a reply in the EveryBox reading pane" width="100%" />
    </td>
  </tr>
</table>

---

### Top 10 Features (Ranked by Impact)

Ordered from EveryBox's most transformative everyday advantages to the craft details that make you never want to go back.

#### 1. Unified Multi-Account Focus & Workspaces (`Ctrl+1..9`)
Combine multiple **Gmail**, **Outlook.com / Microsoft 365**, **IMAP/SMTP**, and **Classic Outlook** accounts in one calm inbox (type your email address and EveryBox finds the right way to connect, and **edit any account later without losing its mail**), then slice down to All Accounts, a single inbox, or any saved **Workspace** (`Personal`, `Company A`, `Client B`) in one click or keystroke. Focus toggles filter **Mail, Search, Today Brief, and Combined Calendar together**, while per-account colors, icons, and row tints (`gradient`, `bar`, `dot`) make it effortless to know which identity you're acting from.

#### 2. Private, \$0 Extra-Cost Two-Speed AI & Learned Voice Personas
EveryBox pairs a blazing-fast **Fast Sorter (Decision AI)** tier for post-ingest classification, priority pills, and implicit event extraction with a heavier **Writer & Assistant** tier for live-streamed drafting, vision/image-aware summaries, and multi-turn **Inbox Assistant** chat — all powered by **Ollama / LM Studio / local OpenAI-compatible servers**, your existing **Claude / Codex / Antigravity CLI** subscriptions (sandboxed with tools disabled), or your own API keys (Anthropic, Gemini, OpenAI, Grok). Scan your sent mail locally to build distinct **Voice Personas** (`Personal`, `Business (General)`, `Business · Customer`, `Business · Colleague`, `Business · Executive`) with 1-click sample previews so replies actually sound like you.

#### 3. Built-In MCP Prompt-Injection Firewall for AI Agents
Put a local security boundary between untrusted email/calendar data and AI agents like **Claude Desktop**, **Cursor**, or custom MCP workflows. Runs strictly read-only against local SQLite with **zero send or delete tools**, wraps every untrusted surface (bodies, subjects, senders, attachments, and calendar titles/locations) in per-call randomized `<email_content_…>` tags, enforces fail-closed account, folder, and sender/domain/subdomain redaction across every query and count, keeps raw OAuth/IMAP credentials off your agents, and gates visibility changes behind a native OS confirmation dialog.

#### 4. Combined Multi-Account Calendar, Meeting Prep & Share Availability
See **Google Calendar**, **Outlook calendars**, **CalDAV**, read-only **ICS feeds**, built-in **local SQLite calendars for IMAP accounts**, and **1-click Classic Outlook COM/MAPI imports** on one unified Day / Week / Month grid with optional cross-account duplicate merging (`Merged` vs. `Raw`). Open any event (or Today Brief meeting-context pill) for an instant local **Meeting Prep** dossier of attendee threads, shared files, and prior meetings (no AI needed), press `Ctrl+Shift+T` while composing to **Share Availability** across all accounts with dual timezones and optional tentative **Scheduling Holds** (with reply-slot detection and 1-click **Book** + auto-release across all desktop shells and pop-out windows), and answer invites directly with **real Accept / Maybe / Decline RSVPs**, conflict warnings, **Propose New Time**, **Forward Invite**, cancelled-meeting removal, and AI-detected implicit events.

#### 5. Encrypted Android Phone & Tablet Companion (Desktop Parity, No Cloud Relay)
Bring your desktop workspace to Android without surrendering your mail to a third-party sync cloud. Pair phones and tablets via a single-use QR code over EveryBox's **XChaCha20-Poly1305 encrypted LAN/VPN Companion Bridge** — or sync accounts directly on-device with an encrypted **SQLCipher** store, IMAP IDLE, WorkManager, and opt-in Instant Mail notifications. One adaptive Android build scales seamlessly across phones and tablets (1-, 2-, and 3-pane layouts with a draggable splitter) and brings custom folders & cross-account moves, Agenda / 3-Day / Week / Month calendars, local **Meeting Prep** dossiers, **Share Availability** & **Scheduling Holds**, meeting invites & RSVPs, chunked attachments, Send Later, Snippets, Snooze, follow-up reminders, Workspaces, Triage, Subscriptions, Inbox Assistant, and Autopilot rules right to your pocket.

#### 6. Plain-English Autopilot Rules & Local Habit Learning
Stop filing the same receipts, notifications, and newsletters by hand. Describe automations in plain English, test them safely with **Review & Preview Matches** before turning them on, and roll back any compound rule run from the undo log. EveryBox's local **Habit Learning** engine quietly spots your repetitive archiving and filing patterns and proposes 1-click Autopilot rules — protected by a **Human Safety Lock** so it never auto-archives real people you reply to, VIPs, or security/action threads. Smart 6-point gating also pre-drafts replies only when an email truly expects a human response.

#### 7. Classic Outlook Escape Hatch & Three Native Desktop Shells
Switch between **EveryBox**, **Classic Outlook** (ribbon, Favorites, Focused/Other split), and **Gmail** desktop shells in one click — paired with 5 WCAG-calibrated themes (`Light`, `Paper`, `Dark`, `Black (OLED)`, `Graphite`) and matched Windows titlebar chrome. Bridge live **Classic Outlook Desktop** stores via Windows COM/MAPI, import local *"Calendar (This computer only)"* folders without duplicates, and keep legacy IMAP hosts (Network Solutions, GoDaddy, Fastmail, cPanel) fast and offline-ready.

#### 8. Local-First Speed, Offline Durability & Instant Mail Arrival
Engineered to feel instantaneous even on large, multi-year mailboxes: ~1-second cold startup, local SQLite + FTS5 full-text and natural-language search (`"pdf from maya last week"`), dedicated `message_bodies` table (keeping message bodies off folder-listing scans), zero-dependency virtualized `ThreadList`, granular UI topic updates, and isolated per-pane React error boundaries (`Reload pane` recovery). **IMAP IDLE push** and configurable Gmail and Microsoft polling bring new mail in fast, while a persistent SQLite **remote mutation outbox**, IMAP `UIDVALIDITY` reconciliation, Windows sleep/wake recovery, and 1-click **Reconnect / Retry** sync health keep every action reliable.

#### 9. Commercial-Grade Privacy & Anti-Phishing Protection
All synced mail, calendar events, Habit Learning profiles, and search indexes stay on your machine (`%APPDATA%\everybox\`, or `~/.config/everybox/` on Linux with `0700`/`0600` POSIX permissions), with credentials encrypted via Windows **DPAPI** or the Linux desktop keyring (`Electron safeStorage`) and Android Keystore / SQLCipher on mobile. Ships with Shadow-DOM sanitized HTML email rendering, tracking-pixel stripping, default remote-image blocking on desktop and standalone Android with a revocable **Trusted Image Senders** list, `Opens <host>` link tooltips with `userinfo@host` anti-phishing blocking, scam and lookalike sender warnings, Mark-of-the-Web protected attachment opening, signed Linux `.deb.sig` updates, AI rate/daily caps with redirect blocking, and native confirmation gates before destructive actions or switching to cloud/CLI AI.

#### 10. High-Velocity Daily Triage & Everyday Craft
Turn a 45-minute morning inbox slog into 5 calm minutes: **Today Brief**, full-window keyboard **Triage** (`E` Archive · `H` Snooze · `R` Reply · `J` Next), People vs. Updates split, **1-click 2FA code copy pills** with auto-clean, conditional **"Only If No Reply"** follow-up reminders, **Snooze**, **Undo Send**, **Send Later**, reusable **Snippets** (`Ctrl+Shift+S`), **writing in the reading pane or a floating window**, a Gmail-style **minimize-to-bottom Composer dock** with SQLite autosave and synced-draft editing/sending across desktop and mobile, **conversations that open with the newest email on top**, pop-out thread windows, multi-select (`Ctrl/Cmd+Click`, `Shift+Click`, `Shift+Arrow`), per-message folder tags in multi-folder conversations, draggable pane splitters, 1-click Subscriptions Unsubscribe, customizable shortcuts, and a built-in **Stable / Main in-app updater**.

---

### Built for How You Actually Work

| Persona / Workflow | How EveryBox Makes It Effortless |
| :--- | :--- |
| **AI Agent & MCP Power User** | Connect Claude Desktop, Cursor, or custom local agents to EveryBox's **read-only MCP prompt-injection firewall** (`npm run mcp`). Ask *"What am I waiting on from vendors this week?"* or *"Prep me for tomorrow's meetings"* across every account — with randomized untrusted-content boundaries, hidden folders/senders, zero write/send surface, and zero raw OAuth tokens exposed. |
| **Multi-Entity Founder / Fractional Exec** | Create Workspaces (`Ctrl+1` Personal, `Ctrl+2` Company A, `Ctrl+3` Client B). Toggle one account or any subset and watch both your inbox and combined calendar filter instantly. Match **Voice Personas** to each role so replies always strike the right tone. |
| **Classic Outlook Escape Hatch** | Switch the UI shell to **Classic Outlook**, bridge live Classic Outlook Desktop stores or import local *"Calendar (This computer only)"* folders in 1 click via Windows COM/MAPI, and keep IMAP accounts fast and offline-ready. |
| **5-Minute Morning Triage** | Let the **Fast Sorter** tag priority threads and pre-draft replies that need a human response. Scan **Today Brief**, copy 2FA codes in one click, click **Start triage** for keyboard triage, and add implicit meeting dates to your calendar with a single click. |
| **Local-AI & Privacy Purist** | Point EveryBox at local Ollama / LM Studio or connect your existing **Claude / Codex / Antigravity CLI** subscription for \$0 extra API cost. Remote images and trackers stay blocked by default on desktop and standalone Android, deceptive `userinfo@host` links are blocked, and expired 2FA codes auto-clean. |
| **Desk-to-Pocket Android Workflow** | Pair your Android phone or tablet by scanning one QR code in **Settings › Phone Sync**. Triage on the train, RSVP to meetings with live cross-account conflict warnings, search your entire desktop archive, or ask your desktop's private AI from your phone. |

---

## What's New in 0.8.0

- **Write in the reading pane.** New messages, replies and drafts open beside your list in a cleaner design, or in a floating window with a double-click.
- **Add an account with just your email address.** EveryBox works out the provider, and checks mail, sending and calendar before it says you are done.
- **Edit a connected account.** Change a password, server or calendar address without removing the account or losing mail.
- **Conversations open with the newest email on top,** with older messages tucked into a stack.
- **Safer sending.** A draft shows **Sending…** and cannot go out twice, and an empty message asks first.
- **No more built-in signature.** Early versions signed every email "Best, [account name]"; that is gone, and signatures you wrote are kept.

Everything else is in the [changelog](CHANGELOG.md).

---

## Quick Start

> **Download the latest build** directly from **[GitHub Releases](https://github.com/SmelterLabs/EveryBox/releases/latest)**: an installer or portable `.exe` for Windows, or a `.deb` for Zorin OS, Ubuntu, Linux Mint and other Debian-based systems (64-bit Intel or AMD) — or run from source below.
>
> **Start on the welcome screen — or look around with sample mail first:** On first launch, EveryBox opens on a welcome screen: enter your email address and EveryBox picks the right way to connect (Google, Microsoft, a known mail provider, or your provider's mail servers). Want to try Workspaces, Combined Calendar, Classic Outlook mode, Triage, Voice Personas, MCP filtering, or AI before connecting a real inbox? Click **Look around with sample mail first** on the welcome screen to load made-up sample mail on demand, and clear it anytime — or connect your first real account and sample mail clears automatically.
>
> **Connect Gmail in one sign-in:** Click **Sign in with Google** to link Gmail and Google Calendar together, with no developer setup. Google has not reviewed EveryBox yet, so it shows a warning first; the [User Guide](USER-GUIDE.md) explains what to click.

### Prerequisites (From Source)
- **Windows 10 / 11**, or a 64-bit Debian-based Linux desktop
- **Node.js 22+** (uses built-in `node:sqlite`)
- *(Optional)* **Ollama** or **LM Studio** for 100% local AI inference

### Run Locally
```sh
git clone https://github.com/SmelterLabs/EveryBox.git
cd EveryBox
npm install
npm run dev
```

### Build & Package
```sh
npm run typecheck  # TypeScript check (main + renderer)
npm test           # Vitest suite
npm run build      # Production build -> out/
npm run package    # On Windows: NSIS installer & portable .exe -> dist/
npm run package:linux  # On Linux: .deb package -> dist/
```

Or double-click `launch-everybox.bat` after building to launch the production Electron app directly. For the Android phone & tablet companion in `apps/mobile`, run `npm run mobile:typecheck` or `npm run mobile:android`.

---

## Keyboard Shortcuts at a Glance

| Shortcut | Action |
| :--- | :--- |
| `?` | Open Keyboard Shortcuts help modal |
| `Ctrl+K` | Open Command Palette |
| `Ctrl+1..9` | Switch saved Workspaces (coupled Mail + Calendar focus) |
| `E` · `H` · `R` · `J` · `Esc` | In full-window Triage (open it with **Start triage** in Today Brief or from the Command Palette): Archive · Snooze · Reply · Next · Exit |
| `J` / `K` | Navigate threads up / down |
| `Ctrl+Click` / `Shift+Click` | Multi-select or range-select threads (plus `Shift+Arrow` and `Ctrl+A` across all desktop shells) |
| `Ctrl+Shift+S` | Insert Snippet while composing |
| `Ctrl+Shift+T` | Share availability while composing |
| `Shift+Delete` | Permanently delete selected thread(s); in Gmail accounts, move them to Trash |

*(Every shortcut is customizable in **Settings › Shortcut Keys** to match your Gmail or Outlook muscle memory.)*

---

## Roadmap

- **Android Companion Play Store Release & Direct-Account Polish** — expanding direct on-device attachment and calendar support alongside the full desktop-parity Companion Bridge (`apps/mobile`)
- **macOS Desktop & iOS Companion Apps** — built on the same `@everybox/shared` core with native platform ergonomics
- **Calendar-Only Standalone Providers** — adding Apple iCloud, Fastmail, Yahoo, Zoho, or CalDAV/ICS calendars without linking a mail account (two-way CalDAV and read-only ICS feeds are already supported on linked mail accounts)
- **Code-Signed Public Releases & Verified OAuth Clients**

---

## Documentation

- [User Guide](USER-GUIDE.md) — Connecting accounts, Classic Outlook import, Workspaces, Phone Sync, shortcuts, and AI setup
- [Feature Map](FEATURE-MAP.md) — Complete capability index grouped by workflow with source and test links
- [Changelog](CHANGELOG.md) — Release history and latest additions
- [Technical Guide](TECHNICAL-GUIDE.md) — Architecture, SQLite/FTS5 storage, OS credential storage & security boundaries, IPC, and build commands
- [Product Spec](PRODUCT.md) — Product vision, positioning, principles, and constraints
- [Design System](DESIGN.md) — Visual language, 5 themes, typography, and layout details
- [Android Architecture](docs/mobile/ARCHITECTURE.md) & [Android Design Spec](docs/mobile/ANDROID-DESIGN-SPEC.md)

---

## License

Copyright © 2026 Smelter Labs. All rights reserved. EveryBox is free to download and use. The source code is published for reading; it may not be copied, changed or redistributed without permission.
