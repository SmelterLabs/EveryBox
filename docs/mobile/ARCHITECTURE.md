# EveryBox Mobile — Architecture

How the Android phone and tablet app in `apps/mobile` is built, and why. Behaviour, limits and security rules that change with the code are kept in the [Technical Guide](../../TECHNICAL-GUIDE.md); screens and interaction are in the [Android Design Spec](ANDROID-DESIGN-SPEC.md).

## 1. Setup

On Windows, install JDK 17 and the Android SDK (Android Studio brings the SDK Manager and an emulator):

```powershell
winget install --id EclipseAdoptium.Temurin.17.JDK -e
winget install --id Google.AndroidStudio -e
```

Point the build at them, using the folder the JDK installer created:

```powershell
[Environment]::SetEnvironmentVariable("JAVA_HOME", "C:\Program Files\Eclipse Adoptium\<jdk-17 folder>", "User")
[Environment]::SetEnvironmentVariable("ANDROID_HOME", "$env:LOCALAPPDATA\Android\Sdk", "User")
```

In a new terminal, install the SDK packages (`sdkmanager` comes with the SDK Command-line Tools), then build and install on a connected device or emulator:

```powershell
sdkmanager --install "platform-tools" "platforms;android-35" "build-tools;35.0.0" "ndk;27.1.12297006"
sdkmanager --licenses
npm install
npm run mobile:android
```

Gradle comes with the generated project. Expo Go cannot run the app, because it does not contain EveryBox's native module.

`EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID` sets the Google OAuth client a build signs in with. Without it, a person can enter their own client ID.

## 2. Stack

React Native 0.79 with the New Architecture, Expo SDK 53 with generated native projects, Expo Router, Zustand, FlashList, Reanimated and Gesture Handler, plus one native module in Kotlin, `everybox-mail-native`.

| Option | Why it was or was not chosen |
| :--- | :--- |
| **React Native + Expo + a native mail module** (chosen) | Shares types, mail classification, search parsing, themes and the pairing protocol with the desktop app, while lists, gestures and mail connections stay native. |
| **Flutter** | Good lists and gestures, but every shared rule would be rewritten and maintained twice in Dart. |
| **Kotlin Multiplatform + Compose** | The most direct access to Android, with the same double maintenance in Kotlin. |
| **Capacitor (WebView shell)** | Reuses web UI, but swiping and long lists are weaker, untrusted email would sit in a web view inside a web view, and the native mail code is needed anyway. |

## 3. What runs where

**Shared TypeScript (`packages/shared`)** holds the types, themes, mail classifier, HTML-to-text, provider presets, search parser, invite and calendar rules, Claude API requests and the companion protocol. It is written without Node, Electron, DOM or React Native imports, so every app can use it. The desktop's `src/shared/` files re-export from it.

**App TypeScript (`apps/mobile`)** holds the screens, stores, database, the Gmail, Microsoft Graph and calendar clients, the companion client, and the sync coordinator that every mail check goes through.

**Kotlin (`apps/mobile/modules/everybox-mail-native`)** does what JavaScript on a phone cannot:

- IMAP and SMTP over TLS (Angus Mail), and the open Inbox connections that announce new mail.
- Waking the app for a mail check: WorkManager and the optional instant-notification service.
- The secret vault (Tink over the Android Keystore).
- Notifications, including the Copy action for sign-in codes.
- An HTTPS request that never follows a redirect by itself, for calendar feeds.

## 4. Accounts

| Account | Mail | Calendar |
| :--- | :--- | :--- |
| **Paired with EveryBox Desktop** | The desktop's Companion Bridge | The desktop's calendars |
| **Google** | OAuth with PKCE, Gmail API with incremental history | Google Calendar API |
| **Microsoft 365 / Outlook.com** | OAuth with PKCE, Microsoft Graph delta queries | Microsoft Graph |
| **IMAP / SMTP** | The native mail engine | Events kept on the device |

Read-only ICS feeds can be added as well. Folders, meeting invites and moves between accounts need an account paired with the desktop. The Technical Guide lists the other differences for accounts signed in on the device.

## 5. Storage

- Mail is kept in one SQLite database with FTS5 search, encrypted with SQLCipher through `expo-sqlite`. The key is held in the secret vault.
- Only the TypeScript side opens the database. Background work starts the same JavaScript mail check instead of writing from Kotlin, so there is one schema, one set of migrations (`PRAGMA user_version`) and one writer.
- Passwords, OAuth tokens, AI keys and pairing keys are kept in the secret vault. App data is excluded from cloud backup and device transfer.

## 6. Offline changes

Android can end the app seconds after a swipe, so nothing about a pending change is kept only in memory. A stale server answer must not bring back mail the person has just moved or deleted.

1. **One transaction.** A change updates the conversation, adds a row to `offline_queue` and records a row in `mutation_guards`.
2. **Send before fetching.** Each account sync works through its queue first, then asks the server for changes. A failed action is retried with a growing delay, up to five attempts.
3. **Guards outlive the send.** While an action is waiting, its guard has no expiry. After the server accepts it, the guard stays for 90 seconds to absorb answers that were already on their way.
4. **Guards are checked when mail is stored,** so a sync cannot undo a guarded change. A message newer than the change still brings its conversation back. When an action fails for good, its guard is removed and the server's state applies again.

An account runs one sync at a time.

## 7. Background checks and notifications

By default WorkManager checks for mail every 15 minutes at best, the shortest interval Android allows. "Instant notifications" is an opt-in foreground service that keeps the IMAP Inbox connections open and checks other accounts about once a minute or two; Android shows a permanent notification while it runs. There is no EveryBox push server, so no outside service learns when mail arrives.

People, sign-in codes, updates and the instant-mail status each have their own notification channel.

## 8. AI

AI is off until the person chooses a provider, and mail features work without it.

- **A desktop's AI:** for paired accounts, the assistant and Autopilot rules go to the desktop, which answers with the AI set up there.
- **Your own server:** an OpenAI-compatible address on the local network or a VPN. No address is filled in for you.
- **Your own API key:** Anthropic, Gemini, OpenAI or xAI, called directly from the device.

## 9. Repository layout

The desktop app stays at the repository root and npm workspaces add `packages/*` and `apps/*`. This keeps desktop paths and scripts unchanged and lets one pull request change a shared rule and both apps. A separate mobile repository was rejected because shared code would drift.

- The desktop installer packs only the files listed under `build.files` in the root `package.json`, so mobile code is never in it.
- `apps/mobile/metro.config.js` makes every package use the mobile app's own copy of React; two copies would break hooks.
- `apps/mobile/android` is generated and git-ignored. Native settings belong in `app.config.ts` and `apps/mobile/plugins/`.
