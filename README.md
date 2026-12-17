# Morning Brief

A calm, Dia-style daily brief desktop app for **macOS** and **Windows**. Connect your Gmail, Google Calendar, Tasks, Drive, and optionally Canvas or read-only Outlook, bring your own AI API key, and get one clean page every morning.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/brief-dark.png" />
  <img src="docs/screenshots/brief-light.png" alt="Morning Brief daily editorial view showing hero artwork, top priority spotlight, coursework grades, and today's schedule" />
</picture>

## Install & Run

### macOS

You'll need macOS 13+ with Xcode Command Line Tools (`xcode-select --install`).

```sh
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief
./macos/build.sh --install
```

This builds and installs `Morning Brief.app` into `/Applications`.

### Windows

You'll need Windows 10 or 11 and **Python 3.10+**.

```bat
git clone https://github.com/vickensemerdjian/daily-brief.git
cd daily-brief
windows\run.bat
```

This sets up a local virtual environment, installs `pywebview`, and opens the app.

## First-Time Setup

Open **Settings** (the gear icon in the top-right corner) and fill in two things:

1. **Google OAuth client** *(to connect Gmail, Calendar, Tasks, and Drive)*
   - Create a project in [Google Cloud Console](https://console.cloud.google.com) and enable the **Gmail**, **Google Calendar**, **Google Tasks**, **Google Drive**, and **People** APIs.
   - Under **OAuth consent screen**, set it to **External** (Testing), add your own email(s) under **Test users**, and add scopes for `gmail.modify`, `calendar.events`, `calendar.calendarlist.readonly`, `tasks`, `drive.readonly`, `contacts.readonly`, `openid`, `email`, and `profile`.
   - Under **Credentials**, create an **OAuth client ID → Desktop app**, then paste the **Client ID** and **Client secret** into **Settings → OAuth Client Credentials**.
   - *(Google apps in Testing mode ask you to reconnect every 7 days — the app will prompt you when it's due.)*

2. **AI API key** *(bring your own)*
   - Pick **Google Gemini**, **OpenAI**, or **Anthropic** under **Settings → AI Provider** and paste your key from [Google AI Studio](https://aistudio.google.com/apikey), [OpenAI](https://platform.openai.com/api-keys), or [Anthropic](https://console.anthropic.com/settings/keys).
   - **Tip:** use a lightweight model (like **Gemini Flash**, **GPT-4.1 mini / GPT-4o mini**, or **Claude Haiku**) — Morning Brief runs several small triage and synthesis calls per brief, so fast models keep it quick and cheap.

3. **Canvas LMS (optional)**
   - Enter your school's Canvas URL in **Settings → Canvas LMS** and click **Sign in to Canvas** (or paste an access token).

## What It Does

- **One morning page:** pulls unread/actionable emails, today's schedule, overdue or due-today tasks, and upcoming Canvas coursework into one editorial brief.
- **Multiple accounts & calendar filtering:** connect multiple personal Gmail accounts (plus optional read-only Outlook) and toggle individual calendars on or off per account.
- **Meeting prep & loose ends:** surfaces relevant email threads and Drive docs next to your meetings, plus threads waiting on a reply.
- **Your choice of AI:** works with Gemini, GPT/o-series, or Claude using your own key.
- **Runs on your schedule:** generates a fresh brief automatically at `06:00` (or whenever you set it), catches up when your computer wakes up, and matches your device's light and dark appearance.

## Screenshots

| Light mode | Dark mode |
| --- | --- |
| ![Morning Brief in light mode](docs/screenshots/brief-light.png) | ![Morning Brief in dark mode](docs/screenshots/brief-dark.png) |

**Settings** — connect multiple accounts, filter individual calendars, and pick your AI provider:

![Morning Brief settings page](docs/screenshots/settings.png)

---

For storage paths, repo layout, and test/build details, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
