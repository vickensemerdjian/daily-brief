# Morning Brief: Agent & Setup Guide

A standalone desktop app for **macOS** (`Morning Brief.app`, Swift `AppKit` + `WKWebView`) and **Windows** (`windows/`, Python 3.10+ + `pywebview` / Edge WebView2) built with plain ES modules and zero Node/npm build steps. Background design context: [docs/BLUEPRINT.md](docs/BLUEPRINT.md). Quickstart: [README.md](README.md). Technical notes & repo layout: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 1. End-to-End Setup Guide

### A. Build & Run on macOS
**Requirements:** macOS 13+, Xcode Command Line Tools (`xcode-select --install`).

```sh
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief

# Build macos/build/Morning Brief.app
./macos/build.sh

# Build and run all 13 end-to-end WKWebView smoke tests
./macos/build.sh --test

# Build, sign (ad-hoc), and install to /Applications/Morning Brief.app
./macos/build.sh --install
```

- **Local ports:** the native shell binds `http://127.0.0.1:48123` (static assets) and `127.0.0.1` / `::1` port `48124` (OAuth loopback callback, falling back to an ephemeral port if busy).
- **Local storage:** `~/Library/Application Support/Morning Brief/storage.json` (`0600`), `alarms.json`, and WebKit IndexedDB/cookies.

### B. Run on Windows
**Requirements:** Windows 10 or 11 (built-in Microsoft Edge WebView2 runtime) and **Python 3.10+**.

```bat
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief
windows\run.bat
```

- `windows\run.bat` (or `powershell -ExecutionPolicy Bypass -File windows\run.ps1`) creates `windows\.venv`, installs `windows\requirements.txt` (`pywebview>=5.0`), and launches `windows\morning_brief.py` via `pythonw.exe`.
- **Smoke tests:** `python windows/morning_brief.py --smoke-test` (or `windows\run.bat -SmokeTest`) runs 10 headless runtime/bridge checks.
- **Optional standalone `.exe`:** `powershell -ExecutionPolicy Bypass -File windows\build-exe.ps1` packages `windows\dist\MorningBrief\MorningBrief.exe` via PyInstaller.
- **Local storage:** `%LOCALAPPDATA%\Morning Brief\storage.json`, `alarms.json`, `cookies.json`, and `webview\`.

---

### C. Google Cloud OAuth Setup (Gmail, Calendar, Tasks, Drive, People)
Morning Brief uses PKCE OAuth 2.0 via a local loopback server so each user brings their own Google Cloud client:

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project (e.g., `morning-brief`).
2. **APIs & Services → Library:** enable all 5 APIs:
   - **Gmail API**
   - **Google Calendar API**
   - **Google Tasks API**
   - **Google Drive API**
   - **People API**
3. **Google Auth Platform / OAuth consent screen:**
   - User type / Audience: **External**, publishing status **Testing**.
   - **Test users:** add every Gmail address you plan to connect.
   - **Data Access (Scopes):** add:
     - `openid`, `email`, `profile`
     - `https://www.googleapis.com/auth/gmail.modify`
     - `https://www.googleapis.com/auth/gmail.send`
     - `https://www.googleapis.com/auth/calendar.events`
     - `https://www.googleapis.com/auth/calendar.calendarlist.readonly`
     - `https://www.googleapis.com/auth/tasks`
     - `https://www.googleapis.com/auth/drive.readonly`
     - `https://www.googleapis.com/auth/contacts.readonly`
4. **Credentials → Create credentials → OAuth client ID:**
   - Recommended: **Desktop app**. Copy the **Client ID** and **Client secret**.
   - *(If using a **Web application** client instead, add the exact `http://localhost:<port>/oauth/callback` shown in **Settings → OAuth Client Credentials → Redirect URIs for this install** under Authorized redirect URIs.)*
5. Open **Morning Brief → Settings** (gear icon in top-right, or `⌘,` on macOS / `Ctrl+,` on Windows):
   - Expand **OAuth Client Credentials (Google & Microsoft)**, paste **Client ID** and **Client secret**, choose **Desktop app (loopback redirect)**, and click **Save**.
   - Click **+ Connect Gmail account** under **Accounts**. You can connect multiple personal Gmail accounts and assign each a custom badge color and label.
   - **7-day Testing token expiry:** Google expires refresh tokens for External apps in Testing mode every 7 days. Morning Brief surfaces a **Reconnect** button when a token expires.

---

### D. AI Provider Setup (Required for Triage & Synthesis)
Morning Brief supports three bring-your-own-key providers via `src/ai/llm.js`:

1. Open **Settings → AI Provider** and pick your provider:
   - **Google (Gemini):** key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey)
   - **OpenAI:** key from [platform.openai.com/api-keys](https://platform.openai.com/api-keys)
   - **Anthropic (Claude):** key from [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys)
2. Paste your **API key**, click **Load** to fetch available models, pick a model, then click **Save** and **Test**.
3. **Recommended models:** use a lightweight model (**Gemini Flash**, **GPT-4.1 mini / GPT-4o mini**, or **Claude Haiku**). Morning Brief makes multiple triage, meeting-prep, deadline, and synthesis requests per brief, so lightweight models keep synthesis fast and low-cost.

---

### E. Optional Integrations & Settings
- **Calendars:** once a Google account is connected, **Settings → Calendars** lets you show/hide individual calendars per account.
- **Microsoft Outlook (read-only mail):** under **Settings → OAuth Client Credentials → Microsoft Entra**, enter an Azure App Registration **Client ID** and **Tenant** (`common`, `organizations`, `consumers`, or tenant GUID), add the shown `http://localhost:<port>/oauth/callback` redirect URI in Azure (SPA / Mobile & desktop), grant `User.Read` and `Mail.Read`, then click **+ Connect Outlook (read-only)**. *(Work/school M365 tenants may require IT admin consent; never build workarounds.)*
- **Canvas LMS:** under **Settings → Canvas LMS**, enter your school Canvas URL (e.g., `https://canvas.instructure.com`), then click **Sign in to Canvas** to sign in with an in-app browser window (shares session cookies via native fetch) or paste an optional Canvas API Access token. Click **Save** and **Test**.
- **Tracked Deadlines:** under **Settings → Schedule & To-do doc → Tracked deadlines**, enter comma-separated **Keywords** (blank disables scanning), an optional **Calendar event prefix**, choose which connected accounts to scan, and optionally enable automatic Google Calendar creation.
- **Schedule & To-do doc:** set daily synthesis time (default `06:00`), launch behavior, an optional **Pinned Google Drive to-do list** URL/file ID, and an optional **Daily brief email recipient** or **Agent Webhook** (`https://` endpoint + secret key).
- **Appearance:** defaults to **System (match device)** (tracks macOS/Windows light & dark mode live) or can be locked to **Always Light** / **Always Dark**, with an optional calm opening chime.
- **Data Inspector:** accessible via **View → Data Inspector** (`⌘I`) / **Window → Data Inspector** (`⌘3`) on macOS or `Ctrl+Shift+I` on Windows to inspect cached IndexedDB stores (`threads`, `events`, `tasks`, `docs`, `people`) and trigger manual syncs.

---

## 2. Coding Agent Rules & Constraints

### Locked-in Decisions (don't change without asking the user)
- **Accounts:** personal Gmail accounts with full actions (archive, mark read, RSVP, tasks). Weekly re-consent required by Google's Testing mode is accepted.
- **Outlook (work/school M365):** optional **read-only mail** only (`User.Read`, `Mail.Read`). Never bypass tenant IT admin consent.
- **No Slack.**
- **AI:** bring-your-own API key (**Google Gemini**, **OpenAI**, or **Anthropic**). Stay within rate limits: batch calls, cache by content hash, and back off on `429`/`503`/`529`.
- **Schedule:** brief generated daily at **06:00** (configurable), with catch-up on wake or startup.

### Tech Constraints
- **No Node/frontend build step.** Use plain ES modules served inside macOS `WKWebView` or Windows Edge WebView2 (`macos/build.sh` / `windows/morning_brief.py`). Never add npm, bundlers, or TypeScript unless explicitly asked.
- Keep `browser.*` Promises wired through `macos/web/browser-shim.js` and `windows/mb/shim.js`.
- Keep all secrets strictly in `storage.json` (`0600` on POSIX); never hard-code API keys, OAuth secrets, tokens, or personal emails in source or git.
- UI pages communicate with the background engine through `src/lib/messaging.js` → `handlers` in `src/background.js`.
- Provider adapters must normalize API data into the shared model (`MailThread`, `CalendarEvent`, `Task`, `DocRef`, `Person`).
- Syntax check JS without Node: `/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m <file>`. A `ReferenceError: browser` / `document` / `window` means module syntax parsed cleanly.
- Syntax check Python: `python3 -m py_compile windows/morning_brief.py windows/mb/*.py`.

### Phase Status
1. ✅ Skeleton, Options page, multi-account Google OAuth (PKCE), AI client, scheduler
2. ✅ Data layer: Gmail, Calendar, Drive, Tasks, People, and Canvas adapters, IndexedDB cache, delta sync
3. ✅ AI triage and synthesis, editorial brief UI
4. ✅ Meeting prep, slipped-through-the-cracks, tracked deadlines, pinned docs
5. ⏭ Follow-up chat / agent actions
6. ✅ Standalone macOS (`AppKit` + `WKWebView`) & Windows (`pywebview` / Edge WebView2) desktop apps
