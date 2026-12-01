# Architecture, Storage & Testing

Technical notes, storage locations, and development commands for Morning Brief.

## Secrets & Local Storage

All credentials and user settings (Google/Microsoft OAuth client IDs and secrets, OAuth tokens, AI API keys, Canvas tokens/cookies, and webhook keys) are entered in **Settings** and stored locally outside the repository:

- **macOS:** `~/Library/Application Support/Morning Brief/storage.json` (`0600` permissions)
- **Windows:** `%LOCALAPPDATA%\Morning Brief\storage.json`

No API keys, tokens, or personal emails are hard-coded in source or tracked in git.

## Technical Notes

- **No Node/npm build step:** plain ES modules rendered inside a native macOS `WKWebView` (`Swift` + `AppKit`) or Windows Edge WebView2 (`Python` + `pywebview`).
- **AI caching & rate limits:** triage and synthesis cache results locally by content hash and back off automatically on `429`/`503`/`529` responses.
- **Sync:** Gmail uses incremental `historyId` delta sync backed by IndexedDB.

## Testing & Packaging

- **macOS smoke tests:** `./macos/build.sh --test`
- **Windows smoke tests:** `python windows/morning_brief.py --smoke-test` (or `windows\run.bat -SmokeTest`)
- **Windows standalone `.exe`:** `powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1` (outputs `windows\dist\MorningBrief\MorningBrief.exe` via PyInstaller)

## Repository Layout

```text
icons/icon.svg                App icon source
src/
  background.js               Background router, alarms, and sync orchestrator
  ai/                         Multi-provider AI client (Gemini, OpenAI, Anthropic), triage, meeting prep, synthesis
  auth/                       PKCE, Google/Microsoft OAuth, token store
  providers/                  Google, Microsoft (read-only mail), and Canvas adapters
  lib/                        Shared utilities, settings schema, messaging, brief email/webhook helper
  model/                      IndexedDB cache schema & helpers
  options/                    Settings window UI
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
