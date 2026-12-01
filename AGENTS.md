# Morning Brief: Agent Guide

A standalone desktop app for **macOS** (`Morning Brief.app`, Swift `AppKit` + `WKWebView`) and **Windows** (`windows/`, Python + `pywebview` / Edge WebView2) with plain ES modules that recreates **Dia's Morning Brief**. Full background context: [docs/BLUEPRINT.md](docs/BLUEPRINT.md). Setup and building: [README.md](README.md).

## Locked-in decisions (don't change without asking the user)
- **Accounts:** personal Gmail accounts with full actions (archive, mark read, RSVP, tasks). Weekly re-consent required by Google's Testing mode is accepted.
- **Outlook (work/school M365):** deferred / optional **read-only mail**. Managed tenants require organization IT admin consent; never build workarounds to that.
- **No Slack.**
- **AI:** bring-your-own API key (**Google Gemini**, **OpenAI**, or **Anthropic**). Stay within rate limits: batch calls, cache by content hash, back off on 429/503/529.
- **Schedule:** brief generated daily at **06:00 America/Denver** (configurable), with catch-up on wake or startup.

## Tech constraints
- **No Node/frontend build step.** Use plain ES modules served inside `WKWebView` / Edge WebView2 (plus Swift Command Line Tools via `macos/build.sh` or Python `windows/morning_brief.py`), and don't add npm, bundlers, or TypeScript unless the user asks.
- Keep `browser.*` Promises wired through `macos/web/browser-shim.js` and `windows/mb/shim.js`.
- Secrets (OAuth client ID/secret, AI API keys, Canvas tokens, webhook keys) are entered in Settings and stored in `~/Library/Application Support/Morning Brief/storage.json` (`0600`) on macOS or `%LOCALAPPDATA%\Morning Brief\storage.json` on Windows. Never hard-code them.
- UI pages talk to the background through `src/lib/messaging.js` → the `handlers` map in `src/background.js`.
- Provider adapters must convert API data into the shared model (`MailThread`, `CalendarEvent`, `Task`, `DocRef`, `Person`) so providers plug in cleanly.
- Syntax check without Node: `/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m <file>`. A `ReferenceError: browser` means the syntax is OK.

## Phase status
1. ✅ Skeleton, Options page, multi-account Google OAuth (PKCE), Gemini client, scheduler
2. ✅ Data layer: Gmail, Calendar, Drive, Tasks, and People adapters, IndexedDB cache, delta sync
3. ✅ AI triage and synthesis, real brief UI
4. ⏭ Meeting prep, slipped-through-the-cracks, docs and mentions
5. Follow-up chat (Gemini function calling)
6. Actions, Skills, profiles, AMO unlisted signing
