# Changelog

All notable changes to EveryBox are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and EveryBox follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- **Signed Linux updates & tighter POSIX permissions:** Linux `.deb` updates now verify a detached ECDSA P-256 signature (`.deb.sig`) in addition to package name and SHA-256 before installing via `pkexec`, and user-data directories and SQLite files on Linux are tightened to `0700`/`0600`.
- **Desktop & Android AI caps, persistence, and redirect blocking:** Added interactive cloud call ceilings (30/min and 2,000/day persisted across restarts in SQLite on desktop; 15/min and 500/day on Android), aligned desktop 4,096-token default output caps (OpenAI, Gemini, Grok, Ollama, and LM Studio) alongside response-size caps, and enforced `3xx` redirect blocking across desktop and Android AI/remote requests.
- **Mobile Companion Bridge, Android privacy & OAuth hardening:** Added per-device upload isolation, scheduled-attachment overwrite/discard guards (`HTTP 409`), per-device rate limits on AI, destructive, and failed-auth bridge routes, `https://`-only unsubscribe enforcement, externalized Android release signing, and R8 minification. Fresh standalone Android installs now block remote images by default (matching desktop) while adopting paired desktop settings when synced, and Android Google OAuth now requests narrowed calendar scopes (`calendar.events` + `calendar.readonly`) instead of full calendar access.
- **MCP firewall & CI hygiene:** MCP prompt-injection boundary tags now use `crypto.randomBytes`, the unused `allowMutations` flag was removed from the strictly read-only MCP configuration, and the security workflow runs `scripts/check_private_terms.py` automatically when `EVERYBOX_PRIVATE_TERMS` is configured.

### Changed
- **Conversations on Android open with the newest email on top:** The phone and tablet now show a conversation the way the computer does: the newest email in a card with its account's color, the three before it below as short previews with **Show more**, and everything older in an **Older** tile, with deleted email in an **In Trash** tile. Everyone has their own color, quoted text waits behind **Show quoted text**, and the **earlier** button jumps past a long email.
- **Single-message emails start with quoted or forwarded content expanded:** Conversations with only one visible message (such as a forwarded email or standalone reply) now start with quoted or forwarded content expanded across all three desktop looks and Triage, keeping the `...` button to fold it away.

### Added
- **Meeting Prep dossiers (Desktop & Android):** Open any meeting in **Calendar** or click an upcoming meeting's context pill in **Today Brief** (such as `3 threads` or `1 awaiting reply`, or tap an event on Android) to see an instant local dossier built from your mail and calendar — open and recent threads with the attendees, shared files, prior meetings together, and a one-click **Email attendees** button, with zero AI required.
- **Share Availability (`Ctrl+Shift+T`, Desktop & Android):** Click **Times** while composing (or press `Ctrl+Shift+T`, or tap the calendar-clock button on Android) to find conflict-free windows across every connected calendar, respecting working hours, buffers, DST/timezones, and an optional second timezone, and insert or copy them in one click.
- **Thread-linked Scheduling Holds with 1-click Book & auto-release (Desktop, Android & Phone Sync):** Optionally turn on **Hold on calendar** (or **Hold locally**) on desktop or **Hold selected times on calendar** on Android when sharing availability to place tentative holds on your calendar. A **Scheduling Holds** banner appears in the conversation across EveryBox, Gmail, Classic Outlook, pop-out windows, and Android — highlighting whichever slot the recipient mentions in their reply so one click on **Book** confirms that meeting (switching it from tentative to confirmed/busy) and releases the unused holds (with **Retry release** if any unused hold fails to delete), with automatic release on draft discard or account switch, desktop scheduled-send cancels preserving holds on the restored draft, and bidirectional Phone Sync.
- **Read-only MCP `get_meeting_prep` and `find_free_slots` tools:** Connected local AI agents can now inspect visibility-filtered meeting prep dossiers and find conflict-free calendar slots through the read-only MCP firewall.
- **Spam and Not spam that remember the sender:** **Spam** moves an email to Junk and sends new mail from that company there too, in all your accounts. **Not spam** brings it back and keeps mail proven to be from that sender out of Junk. A scam your mail provider caught using your bank's name blocks only the fakes, not the bank. Both have **Undo**, work on the computer and on Android, and can be reviewed under **Settings › Privacy › Spam senders**.
- **Junk on Android for every account:** Microsoft and password accounts added directly on the phone now show the mail in their Junk folder.
- **Repeating events on Android:** A new event can repeat daily, weekly or monthly in Google, Microsoft and computer-synced calendars.
- **Fix an account on Android without removing it:** **Settings › Accounts** now has **Change password or servers** for password accounts and **Sign in again** for Google and Microsoft. New details are checked before they replace the old ones. Signing in again used to add a second copy of the account.
- **Start with your email address on Android:** Type it, and EveryBox opens the right sign-in. The eye button shows the password you typed.
- **MCP visibility controls in Settings › MCP Agents:** Choose which accounts are shared with local AI agents, hide specific folders (with Junk, Trash, and Drafts hidden by default and 1-click restore), and add or remove hidden senders and domains directly from Settings.

### Fixed
- **Auto-detect finds local OpenAI / llama.cpp servers on ports 8000–8005 and lets you enter a custom URL:** Local AI auto-detection now probes `127.0.0.1:8002`–`8005` alongside `8080`, `8000`, `8001`, and `8081`, and **Settings › AI Providers** now includes a custom URL field for local OpenAI-compatible servers (`llama.cpp`, `vLLM`).
- **Archived and deleted mail no longer shows twice on Android:** In password accounts added directly on the phone, a moved email could appear a second time in its conversation after the next sync.
- **Android no longer answers or forwards a deleted email:** When the newest message of a conversation was in Trash, **Reply All** added its recipients, **Forward** sent that message, and the quick reply box named its sender. All of them, and AI drafts, now use the newest message that was not deleted.
- **A draft cannot go out twice from Android:** After **Send Draft** on a reply, the draft stayed in the conversation looking unsent, also once it had gone. It now shows **Sending…** with **Undo**, and leaves the conversation when it is out.
- **Android asks before sending an empty message:** As on the computer, a message with no text and no files is sent only after you confirm.
- **Android says when an event was not saved:** If Google, Microsoft or your computer refused a new event, the phone said "Added" and kept it only on the phone. It now says why and keeps the form open.
- **Declined meetings look declined on Android:** They are dimmed, crossed out and marked, and no longer count as a conflict or as your next meeting. **Maybe** and **Cancelled** are marked as well.
- **Plain reasons when an account does not connect on Android:** The message names the server that could not be found, explains that Gmail needs an App Password, and says when a Google permission was left unticked.
- **Replies from Android quote the real time:** The line above quoted text could read "On Dec 31 at Yesterday". It now always has the time.
- **EveryBox starts on minimal Linux systems:** The package did not ask for two system libraries it needs (`libasound2` and `libgbm1`), so on a system without them it installed but did not open. They are now installed along with EveryBox.
- **Desktop shell parity, narrow panes, and shortcuts:** Kept **Spam / Not spam** reachable in a narrow-pane overflow menu below 380 px, fixed mixed-folder Junk/Spam labeling, matched narrow reading-pane header wrapping and `Ctrl+A` / `Cmd+A` select-all across EveryBox, Gmail, and Classic Outlook shells, kept `Shift+Arrow` selection inside Gmail's full-width list, aligned `When Switching Accounts` (**Inbox Home**) across workspaces and all-accounts views, applied Classic Outlook reply prefixes on pop-out mouse replies, and updated the shortcut help modal (`Ctrl+Click`, `Shift+Arrow`, `Ctrl+A`, **Settings › Shortcut Keys**).
- **Desktop sync, cleanup, and updater reliability:** Cleared authorized draft attachment paths and orphaned forwarded files on draft discard, prevented corrupt Google token JSON from blocking account deletion, cleaned up `imap_server_epoch` on account removal, extracted `List-Unsubscribe` headers from Classic Outlook mail for **Subscriptions**, stopped dirty or non-`main` checkouts from being marked auto-applicable during `Main` updates, and cleanly closed background loggers and SQLite before update relaunch.
- **AI model normalization, retries, and provider defaults:** Normalized legacy Anthropic model aliases at request time, added bounded retries with `Retry-After` handling to Decision AI calls, aligned Android's OpenAI default model to `gpt-4.1-mini`, and aligned desktop Grok and LM Studio omitted `maxTokens` defaults to `4096`.
- **Android compose, inline images, and recurring CalDAV delete safety:** Stopped forwards from attaching `In-Reply-To`/`References`, passed `gmailThreadId` on full-composer replies, preserved quoted text when expanding Quick Reply or AI drafts, disabled **Send** with an attaching indicator while downloading original forward attachments, fixed tablet mid-flight `cid:` inline image stalls and enabled direct-account `cid:` resolution (Gmail, Microsoft, and IMAP), and guarded occurrence-scoped CalDAV deletes from silently removing a recurring series when a series date is missing (prompting explicit series confirmation on Android instead).

## [0.8.0] - 2026-12-31

### Added
- **Write in the reading pane:** New messages, replies, forwards and drafts you edit now open where you read email, with your list still in view, in a layout that matches the rest of the app. Double-click the top bar or use its window button to write in a floating window instead, and move back the same way; your text and cursor stay put. Double-clicking a draft in the list opens it in that window. If you open another email or the calendar while writing, your message waits in a small bar at the bottom. The Gmail and Outlook Classic looks keep the floating window, in the new design.
- **Show or hide passwords you type while adding or editing an account:** Mail, separate sending, and calendar password fields now include a keyboard-accessible show/hide toggle that reveals only what you typed on that form (stored passwords are never shown) and hides again after connecting, saving, going back, or closing. On the server-names step, your email address is displayed clearly with a **Change** link that goes back while keeping everything you entered.
- **Start with your email address to add an account:** Both the welcome screen and **Settings › Accounts** now share one short add-account flow. Enter your email address and EveryBox routes Gmail and Google Workspace to Google sign-in, Outlook.com/Hotmail/Live/MSN and Microsoft 365 to Microsoft sign-in, known providers directly to a password prompt, and custom domains through local DNS lookup (showing any discovered servers before connecting, or asking in plain words for the incoming and outgoing server names). Developer OAuth/app-registration setup sits behind one closed **Set this up myself** section in Settings, and adding an account now comes before Email Signatures.
- **Edit a connected account without removing it:** Every connected account now has **Edit** in **Settings › Accounts**, **Account settings…** in the sidebar right-click menu, and direct edit links from sidebar error states or duplicate-address prompts. Update passwords, incoming/outgoing servers, calendar addresses, display names, or browser sign-in without losing local mail, folders, drafts, signatures, rules, or outbox items; EveryBox tests what changed first, keeps working settings on failure, and offers **Save anyway** only for outgoing mail or calendar failures.
- **Calendar checks during account setup and editing:** EveryBox now checks your calendar address (CalDAV, including bare server names via `/.well-known/caldav` discovery) or calendar feed (ICS) side by side with outgoing mail during setup and editing, reporting a plain-English 3-check result list ("Mail arrives", "Sending works", "Calendar connected: …", or "Calendar is kept on this computer") and linking directly to **Edit account settings** if a calendar or sending check fails.

### Fixed
- **EveryBox no longer signs emails for you:** Accounts added with an early version were given the signature "Best, [account name]", which went out with every email. It is now removed. A signature you saved yourself is kept, and you can add one per account under **Settings › Accounts › Email Signatures**.
- **Plain-text drafts look like normal text while you edit them:** They appeared on a gray block in smaller type, as if they were computer code.
- **Starting another message keeps the one you were writing:** It goes to Drafts.
- **Clicking a draft in the list selects it:** The draft is highlighted and shown in the reading pane like any other email, instead of opening in the composer. The composer also opened this way for conversations with a draft in search results and folders reached from Drafts. **Edit & Send** on the draft opens it for editing.
- **A deleted email no longer passes for the latest one:** When the newest message of a conversation was in Trash (a read-tracking notice, for example), it was shown as the latest, and **Reply** and AI drafts answered it. All three looks now use the newest message that was not deleted, unless you are looking in Trash.
- **Send Draft shows that it is sending, and a draft can no longer go out twice:** **Send Draft** on a saved draft sent it, but the draft looked unchanged for several seconds with **Edit & Send** still beside it, so it was easy to send the same message again. The buttons now turn into **Sending…** with **Undo** until the message is out, and the draft cannot be opened or sent a second time meanwhile. **Undo**, or a send that fails, leaves the draft in Drafts instead of opening the composer. A reply draft sent this way is now also marked as an answer to the message it replies to, so it stays in the conversation for the recipient. In sample mail, a sent draft now leaves Drafts.
- **Never send an empty message by accident:** When AI is not set up, the AI drafting bar and AI buttons in the composer and reply area (`Auto-draft`, `Draft`, `Draft reply`, `Sounds good`, `Ask details`, `Summarize`) are hidden so nothing under the subject looks like the message box, with a quiet **Set up AI** link to **Settings › AI Providers**. When AI is set up and you press **Send**, use the send shortcut, or schedule a message with text in the AI box and an empty message body, EveryBox asks whether to **Move it into the message**, **Send without text**, or **Cancel**. Sending or scheduling an empty message without attachments (including messages that contain only a signature or quoted text) now asks once before sending, while forwards and messages with attachments send right away.
- **Account edits are never lost when closing Settings:** While editing an account in **Settings › Accounts**, **Save changes** and **Cancel** stay pinned in view without scrolling (alongside any failed connection check and **Save anyway**), **Done** steps back to a secondary button, and leaving with unsaved changes — via **Done**, **X**, **Esc**, clicking outside, switching Settings pages, **Back**, **Cancel**, or opening another account's **Edit** — asks whether to **Save**, **Don't save**, or **Keep editing**.
- **Calendar address typing no longer shifts buttons:** Typing a calendar address or feed keeps the local-calendar note in place so the **Connect** and **Save changes** buttons stay put.
- **Settings › Accounts stays up to date after connecting, editing, and removing:** Connecting an account in Settings now scrolls the connection checks into view and announces them; removing an account clears its **Connected** card, **Edit** button, saved-edit checks, and contact-import offer right away; the **Connected** card is shown once so opening **Add an account** later starts at the email address question; and clicking **Open account settings** on an already-connected message clears the message and add form while opening that account's settings at its top with focus inside it.
- **Switching themes stays on Appearance › Themes:** Choosing EveryBox, Outlook Classic, or Gmail in **Settings › Appearance › Themes** no longer jumps back to **Accounts**.
- **Clearer messages for Classic Outlook, calendars, and Google sign-in:** Computers without Classic Outlook now explain that Classic Outlook is not installed (and that the new Outlook app cannot be read that way) with a **Sign in with Microsoft instead** button, and other Classic Outlook errors are translated into plain English; calendar checks now look up the server name before asking for a separate calendar password (naming misspelled servers and explaining when an existing server belongs to another provider) and show "Leave empty to keep the current one" only when a calendar password is actually stored; and the Google sign-in note now explains why Google shows its warning, what EveryBox can and cannot see, that your password is typed only at Google, and links to the [privacy policy](PRIVACY.md) before telling you what to click.
- **Message headers stay readable in a narrow pane:** In the EveryBox look, long sender and subject headers wrap cleanly when the reading pane is narrow.

### Changed
- **A conversation opens with its newest email on top:** The newest message comes first in a card with its account's color, the three before it follow in slimmer cards, and everything older waits in an **Older** stack that takes one tile until you open it. Messages in Trash get their own **In Trash** stack instead of a line each. Everyone has their own color, your own messages are blue, and long earlier emails show their first lines with **Show more** (which also reveals quoted text and a signature you have already seen). Unread messages never go into the stack, and drafts stay at the top. This is the EveryBox look; Gmail and Outlook Classic keep their own order.
- **A failed connection names the server:** The message says which server name could not be found or did not answer, and what to check, instead of only "The server name could not be found".
- **First launch opens on a welcome screen instead of sample mail:** A fresh profile now starts on the welcome screen across all three looks (EveryBox, Outlook Classic, and Gmail) with plain-English wording and **Look around with sample mail first** as an on-demand choice. When sample mail is loaded, a clear banner explains that the messages are made up and lets you connect your email or clear the samples back to the welcome screen. Existing profiles are unchanged, and newly connected accounts show live arrival progress while mail downloads.

## [0.7.1] - 2026-12-31

### Added
- **Cancel a Google or Microsoft sign-in:** If you close the sign-in page in your browser, **Cancel** lets you start again at once. The button used to stay on "Waiting" for up to ten minutes.
- **Connecting an account also checks sending:** EveryBox tries the outgoing server right away and tells you if mail arrives but cannot be sent.

### Fixed
- **Sending works on office networks and VPNs:** EveryBox could receive mail but not send it when the outgoing server's name is known only to your own network.
- **A letter is never lost when it cannot be saved or sent:** A draft with an attached file that was moved or deleted is now saved without the file, and EveryBox names it. If saving fails, the letter opens again with the reason. A failed send says so for 20 seconds, or until you open the message when it could not be put in Drafts.
- **New message starts empty:** After you closed a half-written letter, the next new message opened with its text, and each time left another copy in Drafts. **Undo** after closing now reopens the same draft, too.
- **Accepting an invitation puts it on your calendar:** In IMAP accounts the answer went out, but the meeting never reached your calendar. It does now, with every date of a repeating meeting. You can change your answer later, and a new time from the organizer moves the meeting, or just the one date it is about. Your own notes and reminders stay.
- **Accept answers the organizer in the Outlook Classic and Gmail looks:** It only added the meeting to your calendar, and said so even when that had failed. **Maybe** and **Decline** are there now as well.
- **Repeating events repeat:** An event set to repeat daily, weekly or monthly was saved once. It now repeats in Google, Microsoft and CalDAV calendars, and stays at the same hour when the clocks change. For a calendar kept only on your computer, which cannot repeat events, the choice is turned off.
- **Changing one date of a repeating event changes only that date:** On CalDAV calendars it removed the earlier dates, renamed the later ones and could move them by an hour after a clock change. **Delete this date** is there now too, next to **Delete series**.
- **One date of a repeating meeting is answered or cancelled by itself:** On CalDAV calendars, declining one date declined all of them, and removing a date the organizer had cancelled removed the whole series.
- **Discarding a saved reply removes only the draft**, never the conversation it answers.
- **A declined meeting looks declined:** It is dimmed and crossed out on the calendar, no longer counts as a conflict, and says **Declined** or **Maybe** instead of "Confirmed".
- **Searching from Drafts opens received mail for reading:** It opened in a new message as if you had written it.
- **Calendar accounts without a calendar:** EveryBox creates one, instead of refusing every event with "No writable CalDAV calendar found".
- **No blank space at the top of the mail list:** Opening another folder, or clearing a filter, could hide the newest messages until you scrolled.
- **`from:` finds only mail from that person**, not mail you sent to them.
- **Replies finished from Drafts stay in their conversation** for the person who receives them.
- **Smaller things:** **Connect Account** opens at the choices for adding one; adding an address twice says it is already connected; an event that cannot be saved says why next to **Save**; Tab goes from the subject to the message; an open message no longer shows your own address next to the sender's name; **Forward** is no longer cut off in a small window.
- **Mail sent hours after it was written shows when it arrived:** In IMAP accounts, a newsletter written at 4:41 AM and delivered at 7:04 PM was listed under 4:41 AM, below mail you had already seen, and could look like a deleted message coming back. It is now listed at the time it arrived, as in Gmail, Microsoft and Outlook accounts. Mail already in EveryBox keeps its old time.
- **Unsubscribe links work in IMAP accounts:** EveryBox never found the unsubscribe link in IMAP mail, so those mailing lists were missing from **Subscriptions** and could be listed under **People**. New mail from a list now appears in **Subscriptions** and under **Updates**.

## [0.7.0] - 2026-12-30

### Added
- **Sign in with Google works right away:** Connect Gmail and Google Calendar with one sign-in on Google's own page. Creating your own Google credentials first is no longer needed; if you already use your own, they keep working. Google has not reviewed EveryBox yet, so it shows a warning before you continue, and the sign-in screen explains what to click.

### Fixed
- **Google permissions left unticked:** Google's last page can start with every permission unticked. EveryBox now says so and asks you to sign in again, instead of connecting an account that cannot show mail or calendar.

## [0.6.1] - 2026-12-30

### Added
- **Updates install from inside EveryBox on Linux:** **Update available** now downloads the new version, checks it, asks for your password in the system's own window and restarts EveryBox. It used to open the GitHub release page. Version 0.6.0 and earlier cannot do this yet, so install this version's `.deb` by hand once.

### Fixed
- **Connecting Gmail with a password says what is wrong:** Google refuses your normal Gmail password in other apps, but EveryBox said "Could not connect to the mail server" in a corner of the window for five seconds. The reason now appears in the form, with a button that opens Google's App Password page, and an App Password can be pasted with its spaces. A wrong password at any other mail provider is now reported as one too.

## [0.6.0] - 2026-12-30

### Added
- **Emoji picker and typed emoticon conversion:** The composer toolbar now includes a searchable offline Unicode emoji picker with categories and recently used history, and standard typed emoticons (such as `:)` and `<3`) convert automatically on Space or Enter with standard Undo support.

### Changed
- **Major performance overhaul across desktop, sync, calendar, AI, and Android:**
  - **Database, startup & search:** Message bodies are now stored in their own `message_bodies` table alongside denormalized thread indexes and prepared-statement caching, cutting cold startup scans, speeding up Inbox/Sent/Drafts/folder views, common-word and filtered (`to:`, attachment type, multi-account) search, Subscriptions, bulk moves, background sync scans, AI triage, and the built-in local MCP server.
  - **Reader, composer & UI responsiveness:** Eliminated forced layout stalls in dark-mode HTML email rendering and Light/Dark canvas toggles; long conversations and Triage now render off-screen message bodies lazily; replying, saving, and typing in large HTML threads avoid repeated sanitization and full-draft work; search typing, folder navigation, list scrolling, large folder trees, Undo toasts, and AI streaming avoid full-window redraws; and opening Settings no longer stalls on uncached local-AI detection.
  - **Calendar UI & recurring rules:** Sped up Calendar grid resizing, event dialogs, wide-span invite conflict checks, invite matching, and long-running recurring rules without dropping old series.
  - **Mail & calendar sync:** IMAP fetches attachments in larger chunks and batches bulk archive/delete/move actions; Gmail syncs Inbox first with adaptive rate-limit pacing, batches bulk actions, and streams large uploads; Microsoft Graph and Classic Outlook batch folder syncs, message fetches, bulk actions, and inline images with retry on flaky connections; and Google, Microsoft, CalDAV, and ICS calendars skip re-downloading and rewriting unchanged events on 5-minute refreshes.
  - **Large deletes & Phone Sync:** Emptying Trash and removing large accounts run in bounded chunks so the window stays responsive. The desktop Phone Sync bridge caches unchanged sync metadata and speeds up payload encryption and attachment transfers.
  - **Android performance:** Added local contact, poll, sender-verdict, and list indexes; faster Wi-Fi-to-VPN companion failover; incremental companion and calendar sync; batched Microsoft actions; faster WebView document preparation; and fixed a runaway resize loop on full-viewport HTML emails.

### Fixed
- **Classic Outlook moves no longer fail on mail already in the target folder:** Moving a conversation when one of its messages is already in the destination folder now succeeds cleanly instead of erroring.
- **Drafts match your mail server:** A draft that could not be uploaded was kept on the computer without a word, and stayed listed even after the email was sent from another app. It is now marked **Only on this computer**, EveryBox says so when it saves one, and it goes away once the same email is in **Sent**.
- **IMAP mail is no longer stored twice:** After an earlier update, some messages were stored a second time and could show up twice in a conversation, drafts included. The extra copies are removed at the next sync. Nothing changes on the mail server.
- **A sent message no longer comes back as unsent:** When Outlook or a mail server took too long to confirm a message, EveryBox reopened it as if it had failed, and closing it saved a draft of mail that had already gone out. EveryBox now looks in **Sent** first and reports it as sent when it is there. If it still cannot tell, it says the message may have been sent. The text of a message on its way out is no longer restored into a new reply either.
- **A deleted draft is no longer offered for sending:** A reply draft that was moved to Trash, in EveryBox or in Gmail, still showed as an **Unsent Draft** with **Send Draft** in its conversation, and counted under Drafts. It is now marked **Discarded draft**, has no send button, and no longer pulls an archived conversation into Trash. Reply answers the newest real message, not a draft.
- **Fewer freezes on a busy computer:** Refreshing the unread counts and checking an IMAP account for new mail now read far less from disk. With a large mailbox on a computer whose disk was busy, the window could stop responding while they ran.
- **Date headings stay in order late in the month:** Mail from the first days of the current month now has its own **Earlier This Month** heading. It was listed under **Older**, which put that heading above **Last Month**.
- **Forwarded mail keeps its attachments:** Forwarding an email now attaches the original's files, on the computer and on Android. They are listed before you send, and any of them can be removed. If a file cannot be fetched, EveryBox says so instead of leaving it out silently.
- **Web addresses in Android mail are links:** An `https://` or `www.` address written as plain text in a message is now shown as a link and opens with a tap, as on the computer. In a message without formatting, the first 500 addresses become links.
- **Deleting Gmail mail says what it does:** Google does not let EveryBox delete mail for good, so for Gmail accounts deleting is called **Move to Trash**, and mail already in Trash has no permanent delete; Gmail deletes it by itself after 30 days. This holds on the computer, on the phone and for Gmail accounts reached through a paired computer. Other accounts are unchanged.
- **iCloud accounts added from the welcome screen can send:** Mail servers that use port 587, such as iCloud's, are now set up the same way there as in Settings. Accounts already added this way start sending after the update, without being added again.
- **Older search results open on Android:** A conversation too old for the mail lists no longer opens to "Conversation not found".
- **Snoozes last on Android when a computer is paired too:** Conversations of accounts signed in on the device itself stay snoozed until their time.
- **Gmail attachments open in the right app on Android:** The file type is kept with the mail, and taken from the file name when the mail does not say.
- **All-day events stay on their day on Android:** A new all-day event in Google Calendar no longer lands a day early east of London, and all-day events in Microsoft calendars are saved and shown on the right day in every time zone.
- **The redirect address shown when adding a Google account on Android is the one used:** It follows the client ID you enter.
- **The phone's assistant keeps to the accounts you are showing:** When the account filter leaves none that EveryBox on your computer has, it says so instead of answering from the others, and "all my accounts" in a question no longer goes past the filter. Searches from the phone follow the same rule.
- **Your replies stay in Sent in Classic Outlook accounts:** Archiving, moving or deleting a conversation no longer takes your own sent replies out of Sent Items, as was already so for IMAP and Microsoft accounts.
- **Saved drafts keep their files when sent from Android:** On a Google account signed in on the device, a saved draft goes out with its attachments, pictures and original formatting. Where an account cannot send them from the device, EveryBox says so and keeps the draft instead of sending it without them.
- **A message that fails to send on Android is never silent:** The Mail screen shows a banner and Android a notification, with who the message was to and why it did not go out. Try it again with its files, edit it, or delete it, also after restarting the app. A message that may have gone out already is marked as such and never sent again by itself.

## [0.5.0] - 2026-12-24

### Added
- **Sign in with Microsoft:** Outlook.com, Hotmail, Live and Microsoft 365 accounts connect directly, without Classic Outlook: two-way mail, folders, drafts and calendar, plus address suggestions from your contacts. Classic Outlook accounts keep working as before.
- **EveryBox for Linux:** A `.deb` package for Zorin OS, Ubuntu, Linux Mint and other Debian-based desktops. Passwords and sign-ins are kept in the desktop keyring. Classic Outlook is a Windows program, so its options are not shown on Linux.

### Changed
- **Updates are checked before they install:** On the Stable channel, EveryBox compares the downloaded installer with the SHA-256 checksum published in the same release and starts it only when they match. If the checksum is missing, unreadable or different, EveryBox says why and keeps running the version you have.
- **Update downloads are tidied up:** Installers left over from earlier updates are removed from the temporary folder when EveryBox starts.

### Fixed
- **A key or password that cannot be saved says so:** EveryBox shows the reason instead of nothing.
- **Dismissing a search filter keeps your text:** Removing a filter chip keeps its words in the search as quoted text, with characters such as `$` unchanged.

## [0.4.0] - 2026-12-23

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
- **Automatic conversation selection & advance on delete:** Wide desktop layouts (EveryBox at `720px+`, Outlook Classic, and Gmail split-pane) and Android medium/wide tablet layouts open the top conversation automatically and advance to the next conversation after deleting or archiving; desktop adds **When Switching Accounts** (`Newest Email`, `Last Viewed Email`, or `Inbox Home`) in **Settings › Appearance**.
- **Resizable list/reader splitters:** Drag the divider between the message list and reading pane on desktop (all three shells) and Android tablets to resize them, or double-click / double-tap it to reset to the default width.
- **Per-message folder tags on desktop:** Messages outside the active folder show a small folder pill in multi-folder conversations on desktop as well as Android.

### Fixed
- **Sending and editing synced drafts on desktop and Android:** Drafts synced from mail providers can be sent directly or edited and sent without losing headers or formatting.
- **Android email images:** Standalone Android loads remote images by default and syncs its image policy and trusted-sender list with a paired desktop; HTML background/`srcset` images and inline `cid:` images now render reliably.
- **Answer meeting invites and remove cancelled meetings across all accounts:** Real Accept/Maybe/Decline RSVPs and cancelled-meeting removal work across Gmail, IMAP, and Classic Outlook.
- **Eliminated main-thread UI freezes:** Moved blocking SQLite writes and Companion Bridge I/O off the main thread so the window stays responsive during sync.
- **Updater compares against the running build:** On the `Main` channel, update checks compare against the running build's commit rather than the git checkout on disk, surfacing a restart-required state when a rebuild is already waiting.
- **Deleting an email in its own window closes the window:** Undo moves to the main window and puts the email back in its original folder. The window stays open if the delete fails or a reply is in progress there. Deleting an email opened from Trash in its own window now asks first, as the main window does.
- **Claude with your own API key works again:** The default model, Claude Sonnet 4.5, was retired by Anthropic. EveryBox now uses Claude Sonnet 5.6, and a saved setting that still names the retired model is moved automatically.
- **No more blank or cut-off answers from newer Claude models:** EveryBox reads the answer correctly when Claude thinks first, leaves room for it, and shows a clear message if Claude declines or returns nothing.
- **Deleting a folder never loses its mail:** On IMAP accounts, a folder is deleted only after all its mail has been moved out. If the mail server cannot move it, the folder stays and EveryBox says why.
- **Emptying Trash or Junk deletes only what is in it:** Messages of the same conversation that are filed in Archive, Sent or your own folders stay where they are, on the desktop and on Android. Your replies stay in Sent even when Trash is emptied right after trashing a conversation.
- **Marking spam as junk leaves your filed mail alone:** On IMAP and Outlook accounts, only the message in the Inbox moves to Junk, not older messages of the conversation in other folders.
- **Mail keeps arriving:** Gmail sync carries on past a message it cannot read, and the Android app catches up after a large number of changes.
- **Moving to Trash never erases:** A message that is already in Trash stays there when you trash the rest of its conversation. An IMAP account without a Trash folder keeps the message and says so.
- **Steadier calendars:** Calendar invites and feeds with malformed dates no longer slow EveryBox down, and repeating events that began long ago now show up.
- **Claude CLI sees only the email:** Text in an email that looks like a file reference is treated as plain text.
- **Any message opens quickly:** Very large, broken or unusually built messages, invites and calendar feeds no longer stall EveryBox or hold up other mail, on the desktop, in Classic Outlook and on Android.
- **AI drafts go to the right person:** A draft keeps the recipient it was written for when someone else joins the conversation, and the card always shows the whole address.
- **One meeting, not two mixed up:** The calendar combines copies of an event only when the same person organizes them, and an invite is checked against your calendar by time, link and organizer before you can answer it.
- **Classic Outlook shows the real From address** and Bcc recipients.
- **Scheduled mail:** A message you cancel is not sent and keeps its files, and one slow mail server no longer delays the others. When the connection breaks just as a message goes out, EveryBox asks you to look in Sent instead of sending it twice.
- **Archiving without an Archive folder:** On an IMAP account that has none, EveryBox creates it, so the message leaves the Inbox on the server too.
- **Sending from the phone:** A message goes out once, even when the connection drops before the answer arrives.
- **Reminders:** "If no reply" reminders are no longer cleared by Junk, drafts or strangers.
- **Undo of a delete** leaves messages of the conversation that were in Trash before where they are.
- **A meeting that moves** takes the copy on your local calendar with it, instead of leaving the old time behind.
- **Answers reach the organizer:** Accept, Maybe or Decline on an invite you had already added to a local calendar is now sent.
- **Fewer false scam warnings:** A brand's own country sites and names that only contain a brand no longer trigger one.
- **Moving a Gmail conversation to another account** leaves messages that were not copied where they are.
- **Replying to your own sent mail on Android** goes to the people you wrote to.

### Security
- **Verified senders:** A sender counts as verified only when your own mail server says so, in every kind of account. Pictures from trusted senders load on their own only then. EveryBox learns which server that is from a few days of mail; until then nothing counts as verified.
- **Remote images stay blocked while you write:** Reopening a draft that quotes someone's mail no longer loads its images; **Load images** shows them. AI drafts never bring in images from the web.
- **Quoted mail stays in its place,** in mail you send and mail you read.
- **Clearer senders and links:** Triage shows the sender's address and warnings, sign-in codes name the domain they came from, meeting buttons show the real host, and the scam warning recognises more look-alikes.
- **EveryBox asks first** before it uses an AI server found on your PC, sends mail to an Ollama cloud model, sends your mail password to a calendar server on another address, or shares a newly added account with AI agents.
- **Pairing a phone needs your yes:** EveryBox on your computer asks before it pairs a phone, and both show a code to compare. Phones you already paired stay paired; a new pairing needs this version on both.
- **Phone Sync:** Turning it off or unpairing a phone takes effect at once. Folders you hid on the desktop stay on the desktop, except mail in the Inbox.
- **The assistant invites only people you name,** and its cards show every guest and the full notes.
- **AI replies use only what the recipient may see,** and Autopilot leaves a conversation where it is when your mail server could not confirm the sender, and says so in its log.
- **AI agents** no longer see folders kept inside Trash, Junk or Drafts.
- **Permanently deleted mail** takes its AI summary, reply draft and search words with it.
- **Safer sending on Android:** Recipients are checked before they reach the mail server, and each assistant card says exactly what it will do.

### Changed
- **Background cloud AI has a daily limit** of 1,000 requests, so a flood of mail cannot use up your quota.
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
