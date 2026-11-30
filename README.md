# Morning Brief

A Dia-style AI morning brief as a native macOS desktop app (`Morning Brief.app`) with a lightweight Zen Browser login/sync companion extension. It pulls Gmail (multiple accounts), Google Calendar (with per-calendar visibility toggles), Drive, Tasks, optional Canvas LMS coursework, and optional read-only Microsoft Outlook mail, and uses Gemini to triage and synthesize a calm daily brief.

No Node, npm, or frontend build step: plain ES modules rendered directly inside `WKWebView` / Firefox MV3.

## Features

- **Multi-account Google & read-only Outlook sync** with local IndexedDB caching and Gmail delta (`historyId`) sync.
- **Calendar picker** in Settings to choose which Google calendars appear in your brief per connected account.
- **AI inbox triage & daily synthesis** via Gemini with content-hash caching and `429` backoff.
- **Standalone macOS desktop app** (`Morning Brief.app`) compiled directly with Apple's Swift Command Line Tools (`AppKit` + `WKWebView`), plus `06:00` daily scheduling and wake catch-up.
- **Lightweight Zen Browser companion** (`src/ext-background.js` + `src/ext-popup/`) for OAuth logins and Canvas session cookie sync via Native Messaging (`com.morningbrief.sync`).
- **Optional integrations** in Settings: pinned Google Drive to-do list, Det 105 / military suspense calendar tracking, Canvas LMS, daily brief digest email recipient, and HTTPS webhook actions.

## Secrets & Privacy

All secrets and user credentials—Google/Microsoft OAuth client IDs and secrets, OAuth refresh/access tokens, Gemini API keys, Canvas tokens/cookies, and webhook keys—are entered in the Settings UI and stored strictly outside this repository:
- **macOS App:** `~/Library/Application Support/Morning Brief/storage.json` (`0600` file permissions), plus macOS WebKit IndexedDB / cookie storage.
- **Zen Extension:** browser `storage.local`.

No API keys, tokens, or personal emails are hard-coded in source or tracked in git.

## 1. Google Cloud & Gemini Setup

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project (e.g. **morning-brief**).
2. **APIs & Services → Library**: enable **Gmail API**, **Google Calendar API**, **Google Tasks API**, **Google Drive API**, and **People API**.
3. **OAuth consent screen** (Google Auth Platform):
   - Audience: **External**, status **Testing**.
   - **Test users**: add your Gmail address(es).
   - Data access: add `gmail.modify`, `calendar.events`, `calendar.calendarlist.readonly`, `tasks`, `drive.readonly`, `contacts.readonly`, `openid`, `email`, `profile`.
4. **Credentials → Create credentials → OAuth client ID → Desktop app**. Copy the **Client ID** and **Client secret**.
5. **Gemini key**: create an API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).

> Because personal Gmail OAuth apps in **Testing** mode expire refresh tokens every **7 days**, Morning Brief shows a reconnect prompt when needed and re-authenticates in one click with `login_hint`.

## 2. Build & Run on macOS

Requires macOS with Xcode Command Line Tools (`swift` / `swiftc`).

```sh
# Build macos/build/Morning Brief.app
./macos/build.sh

# Build and run the end-to-end smoke test
./macos/build.sh --test

# Build, install to /Applications/Morning Brief.app, and register Native Messaging host manifests
./macos/build.sh --install
```

## 3. Zen Browser Login Companion (optional)

1. Open `about:debugging#/runtime/this-firefox` in Zen.
2. Click **Load Temporary Add-on…** and select `manifest.json`.
3. Click the Morning Brief toolbar icon to enter your OAuth client credentials, connect Gmail/Outlook accounts, or check your Canvas session. Changes sync automatically to `Morning Brief.app` via `com.morningbrief.sync`.

## Repository Layout

```text
manifest.json                 Firefox/Zen MV3 manifest (lightweight login/sync companion)
icons/icon.svg                App and extension icon source
src/
  background.js               Desktop app background router, alarms, and sync orchestrator
  ext-background.js           Lightweight Zen companion background worker
  ext-popup/                  Toolbar popup UI for Zen login sync
  ai/                         Gemini client, inbox triage, meeting prep, suspenses, synthesis
  auth/                       PKCE, Google/Microsoft OAuth, token store
  providers/                  Google, Microsoft (read-only mail), and Canvas adapters
  lib/                        Shared utilities, settings schema, messaging, brief email/webhook helper
  model/                      IndexedDB cache schema & helpers
  options/                    Settings UI (OAuth, Gemini, Schedule, Calendars, Appearance)
  newtab/                     Daily Brief UI
  debug/                      Local data inspector UI
macos/
  Info.plist                  macOS bundle metadata
  build.sh                    Builds, signs, tests, and installs Morning Brief.app
  Sources/                    Swift AppKit + WKWebView shell, OAuth loopback, storage, smoke tests
  tools/                      Asset utilities (icon & image optimization)
  web/                        browser.* WebExtension shim for WKWebView
```
