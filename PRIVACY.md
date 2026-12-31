# EveryBox Privacy Policy

EveryBox is a desktop and mobile email and calendar app built to keep your mail and schedule on your own devices.

## What EveryBox accesses
- **Gmail and Google Calendar (when you sign in with Google):** EveryBox reads, sends, and organizes your Gmail messages and reads and updates your Google Calendar events, along with your name and email address. EveryBox cannot see your Google password (you type it only on Google's sign-in page), cannot see your Google Drive files, Photos, or other Google services, and cannot permanently delete Gmail messages.
- **Microsoft accounts (when you sign in with Microsoft):** EveryBox accesses your Outlook.com or Microsoft 365 mail, folders, calendar, and contacts using Microsoft's sign-in page. Your password is typed only at Microsoft.
- **IMAP/SMTP and CalDAV/ICS accounts:** EveryBox connects directly from your device to the mail and calendar servers you choose. Your mail password is only reused for a calendar server at the same mail provider and is never sent to another provider's server without your permission.

## Where your data is stored
- Your messages, search index, and calendar events are stored locally on your own device.
- Passwords, sign-in tokens, and optional API keys are encrypted using your operating system's credential store (Windows DPAPI on Windows, desktop keyring on Linux, Android Keystore on Android).
- EveryBox does not run a cloud mail server, does not upload your email to EveryBox servers, and does not sell or share your data.

## Optional features you control
- **AI features:** Off by default. If you choose a local AI model, text stays on your computer. If you choose a cloud AI provider or CLI tool, only the message content needed for your request is sent to the provider you chose.
- **Phone Sync:** Off by default. Syncs directly between your computer and a phone you pair, using end-to-end encryption.
- **Local AI Agent (MCP) server:** Off by default, read-only, and limited to accounts, folders, and senders you allow.
- **Remote images & tracking pixels:** Tracking pixels are stripped and remote images are blocked by default unless you choose to load them.
