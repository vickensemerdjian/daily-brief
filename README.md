# Morning Brief

A Dia-style AI morning brief as a standalone desktop app for **macOS** (`Morning Brief.app`, Swift `AppKit` + `WKWebView`) and **Windows** (`windows/`, Python 3.10+ + `pywebview` / Edge WebView2), built with plain ES modules and zero Node/npm build steps.

## Install & Run

### macOS

Requires macOS 13+ with Xcode Command Line Tools (`xcode-select --install`).

```sh
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief
./macos/build.sh --install
```

This builds, signs, and installs `/Applications/Morning Brief.app`. To run the smoke test suite: `./macos/build.sh --test`.

### Windows

Requires Windows 10/11 (built-in Microsoft Edge WebView2 runtime) and **Python 3.10+**.

```bat
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief
windows\run.bat
```

`windows\run.bat` (or `powershell -ExecutionPolicy Bypass -File windows\run.ps1`) creates `windows\.venv`, installs `pywebview`, and launches Morning Brief.

- **Smoke test:** `python windows/morning_brief.py --smoke-test` (or `windows\run.bat -SmokeTest`)
- **Optional `.exe` bundle:** `powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1` builds `windows\dist\MorningBrief\MorningBrief.exe` via PyInstaller.

### First-Time Setup (Google Cloud & AI Key)

1. **Google Cloud OAuth client:**
   - Create a project at [console.cloud.google.com](https://console.cloud.google.com) and enable **Gmail API**, **Google Calendar API**, **Google Tasks API**, **Google Drive API**, and **People API**.
   - Configure **OAuth consent screen** as **External / Testing**, add your Gmail address(es) under **Test users**, and add scopes: `gmail.modify`, `calendar.events`, `calendar.calendarlist.readonly`, `tasks`, `drive.readonly`, `contacts.readonly`, `openid`, `email`, `profile`.
   - Create **Credentials → OAuth client ID → Desktop app**, then paste the **Client ID** and **Client secret** into **Settings → OAuth Client Credentials** inside Morning Brief.
   - *(Note: Google apps in Testing mode require a one-click reconnect every 7 days.)*
2. **AI API key:** open **Settings → AI Provider** and add a key for **Google Gemini** ([aistudio.google.com/apikey](https://aistudio.google.com/apikey)), **OpenAI** ([platform.openai.com/api-keys](https://platform.openai.com/api-keys)), or **Anthropic Claude** ([console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys)).
3. **Canvas LMS (optional):** open **Settings → Canvas LMS**, enter your school's Canvas URL, and click **Sign in to Canvas** (or paste an access token).

## Features

- **Multi-account Gmail & read-only Outlook mail** with local IndexedDB caching and Gmail delta (`historyId`) sync.
- **Per-account calendar picker** in Settings to choose which Google calendars appear in your daily timeline.
- **Multi-provider AI triage & synthesis** supporting Google Gemini, OpenAI, and Anthropic (Claude) with structured output, content-hash caching, and rate-limit backoff.
- **Daily scheduling & catch-up** at `06:00` (configurable) with wake/startup catch-up, morning opening chime, and sunrise/sunset light & dark themes.
- **Meeting prep, slipped-through-the-cracks & tasks** linking related email threads, Drive docs, Google Tasks, and a pinned Google Drive to-do list.
- **Optional integrations** for Canvas LMS coursework & grade weights, Det 105 / military suspense calendar tracking, daily brief email digest, and HTTPS webhook actions.

## Secrets & Privacy

All secrets and user credentials (OAuth client IDs/secrets, tokens, AI API keys, Canvas tokens/cookies, webhook keys) are entered in **Settings** and stored strictly outside this repository:

- **macOS:** `~/Library/Application Support/Morning Brief/storage.json` (`0600` permissions)
- **Windows:** `%LOCALAPPDATA%\Morning Brief\storage.json`

No API keys, tokens, or personal emails are hard-coded in source or tracked in git.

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
