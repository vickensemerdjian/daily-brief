# Morning Brief

A Dia-style AI morning brief as a standalone desktop app for **macOS** (`Morning Brief.app`, Swift `AppKit` + `WKWebView`) and **Windows** (`windows/`, Python 3.10+ + `pywebview` / Edge WebView2). It pulls Gmail (multiple accounts), Google Calendar (with per-calendar visibility toggles), Drive, Tasks, optional Canvas LMS coursework, and optional read-only Microsoft Outlook mail, and uses your choice of Google Gemini, OpenAI, or Anthropic (Claude) API keys to triage and synthesize a calm daily brief.

No Node, npm, Xcode project, or frontend build step: plain ES modules rendered directly inside a native macOS `WKWebView` or Windows Edge WebView2 shell.

## Features

- **Multi-account Google & read-only Outlook sync** with local IndexedDB caching and Gmail delta (`historyId`) sync.
- **Calendar picker** in Settings to choose which Google calendars appear in your brief per connected account.
- **AI inbox triage & daily synthesis** supporting Google Gemini, OpenAI, and Anthropic (Claude) with structured output, content-hash caching, and rate-limit backoff.
- **Standalone macOS desktop app** (`Morning Brief.app`) compiled directly with Apple's Swift Command Line Tools (`AppKit` + `WKWebView`), with `06:00` daily scheduling, wake catch-up, background sync, and **Sign in to Canvas** inside Settings.
- **Optional integrations** in Settings: pinned Google Drive to-do list, Det 105 / military suspense calendar tracking, Canvas LMS, daily brief digest email recipient, and HTTPS webhook actions.

## Secrets & Privacy

All secrets and user credentials—Google/Microsoft OAuth client IDs and secrets, OAuth refresh/access tokens, AI API keys (Gemini, OpenAI, Anthropic), Canvas tokens/cookies, and webhook keys—are entered in the app's **Settings** window and stored strictly outside this repository:

- **macOS:** `~/Library/Application Support/Morning Brief/storage.json` (`0600` file permissions)
- **Windows:** `%LOCALAPPDATA%\Morning Brief\storage.json`

No API keys, tokens, or personal emails are hard-coded in source or tracked in git.

## 1. Google Cloud & AI Provider Setup

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project (e.g. **morning-brief**).
2. **APIs & Services → Library**: enable **Gmail API**, **Google Calendar API**, **Google Tasks API**, **Google Drive API**, and **People API**.
3. **OAuth consent screen** (Google Auth Platform):
   - Audience: **External**, status **Testing**.
   - **Test users**: add your Gmail address(es).
   - Data access: add `gmail.modify`, `calendar.events`, `calendar.calendarlist.readonly`, `tasks`, `drive.readonly`, `contacts.readonly`, `openid`, `email`, `profile`.
4. **Credentials → Create credentials → OAuth client ID → Desktop app**. Copy the **Client ID** and **Client secret**.
5. **AI API key**: open **Settings → AI Provider** inside `Morning Brief.app` and configure any supported provider:
   - **Google (Gemini):** create a key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
   - **OpenAI:** create a key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys).
   - **Anthropic (Claude):** create a key at [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys).

> Because personal Gmail OAuth apps in **Testing** mode expire refresh tokens every **7 days**, Morning Brief shows a reconnect prompt when needed and re-authenticates in one click via loopback OAuth in your browser.

## 2. Build & Run on macOS

Requires macOS 13+ with Xcode Command Line Tools (`swift` / `swiftc`).

```sh
# Build macos/build/Morning Brief.app
./macos/build.sh

# Build and run the end-to-end smoke test
./macos/build.sh --test

# Build and install to /Applications/Morning Brief.app
./macos/build.sh --install
```

## 2b. Run on Windows

Requires Windows 10/11 (built-in Microsoft Edge WebView2 runtime) and **Python 3.10+**.

- **Double-click `windows\run.bat`** (or run `powershell -ExecutionPolicy Bypass -File windows\run.ps1`): creates `windows\.venv`, installs `pywebview`, and launches Morning Brief.
- **Run smoke tests:** `python windows/morning_brief.py --smoke-test` (or `windows\run.bat -SmokeTest`)
- **Optional `.exe` bundle:** `powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1` produces `windows\dist\MorningBrief\MorningBrief.exe` via PyInstaller.

## 3. Canvas LMS (optional)

1. Open **Morning Brief → Settings → Canvas LMS** and enter your school's Canvas URL.
2. Click **Sign in to Canvas** to sign in inside an in-app browser window (shares cookies directly with the app), or paste an API Access token instead, then click **Save** and **Test**.

## Repository Layout

```text
icons/icon.svg                App icon source
src/
  background.js               App background router, alarms, and sync orchestrator
  ai/                         Multi-provider AI client (Gemini, OpenAI, Anthropic), triage, meeting prep, synthesis
  auth/                       PKCE, Google/Microsoft OAuth, token store
  providers/                  Google, Microsoft (read-only mail), and Canvas adapters
  lib/                        Shared utilities, settings schema, messaging, brief email/webhook helper
  model/                      IndexedDB cache schema & helpers
  options/                    Settings window UI (Accounts, OAuth, Canvas, AI Provider, Schedule, Calendars)
  newtab/                     Daily Brief window UI
  debug/                      Local Data Inspector UI
macos/
  Info.plist                  macOS bundle metadata
  build.sh                    Builds, signs, tests, and installs Morning Brief.app
  Sources/                    Swift AppKit + WKWebView shell, OAuth loopback, storage, smoke tests
  tools/                      Asset utilities (icon & image optimization)
  web/                        browser.* runtime shim and fetch bridge for WKWebView
windows/
  morning_brief.py            Python + pywebview (Edge WebView2) desktop entrypoint
  requirements.txt            Python dependencies (pywebview)
  run.ps1 / run.bat           One-click venv setup and Windows launcher
  build-exe.ps1               Optional PyInstaller standalone .exe packager
  mb/                         HTTP/RPC bridge, storage, alarms, OAuth, fetch, sound, shim.js, smoke tests
```
