# Morning Brief for Zen: Blueprint v3

**Goal:** A Firefox WebExtension for Zen that matches **Dia's Morning Brief**, pulling from **Google Workspace and Microsoft 365 at the same time**, with **Gemini** (your API key) doing the AI work.

---

## 1. Dia Feature-Parity Checklist

| # | Dia capability | Our implementation | Phase |
|---|---|---|---|
| 1 | Brief is generated automatically and waiting when you start your day | `alarms` builds it at a time you choose (e.g. 6:00). It also builds on first browser open of the day if it hasn't run yet | 3 |
| 2 | Greeting plus a one-line "shape of the day" | Gemini writes it from calendar load and inbox pressure | 3 |
| 3 | Top priorities with checkboxes | 3–5 AI-picked actions. Checked state is saved, and optionally completes the matching Google Task or MS To Do item | 3 / 6 |
| 4 | Calendar timeline with hover context | Google and Outlook events merged into one timeline, with Meet/Teams join links | 3 |
| 5 | Meeting prep ("what you're walking into") | For each meeting, recent mail threads, docs, and past meetings with the same attendees, summarized | 4 |
| 6 | Inbox highlights with noise filtered out | Gmail and Outlook triaged together: needs reply, VIP, FYI, noise | 3 |
| 7 | "Slipped through the cracks" | Unanswered threads older than N days, plus sent mail still waiting on a reply | 4 |
| 8 | Key links and docs | Drive/Docs/Sheets/Slides and OneDrive files shared with you, recently edited, or with comments that @mention you | 4 |
| 9 | Follow-up chat about the brief ("prep me for my 1:1") | Chat panel using Gemini **function calling** over your connected data | 5 |
| 10 | Click through to the source | Each item deep-links to Gmail, Outlook Web, Calendar, or Drive | 3 |
| 11 | Skills (saved prompts) | Saved prompts you can run from chat, e.g. "Weekly recap" or "Draft replies" | 6 |
| 12 | Profiles (work vs. personal separation) | Several accounts per provider, grouped into brief profiles (e.g. Work = Outlook + Workspace, Personal = Gmail) | 6 |

**Out of scope for now:** Slack (your call), Notion, GitHub, Jira, Figma, Dia "Reports", and Dia's cross-tab chat (a whole browser feature of its own, not part of the brief).

---

## 2. Data Sources: Full Sync Map

| Data | Google Workspace API | Microsoft Graph | Normalized type |
|---|---|---|---|
| Profile and avatar | People API `people/me` | `GET /me`, `/me/photo` | `Account` |
| Mail | Gmail API `users.messages`, `users.threads`, `users.history` (delta) | `/me/messages`, `/me/mailFolders/inbox/messages/delta` | `MailThread` |
| Calendar | Calendar API `events.list` (syncToken delta) | `/me/calendarView/delta` | `CalendarEvent` |
| Tasks | Tasks API `tasklists`, `tasks` | To Do `/me/todo/lists/{id}/tasks` | `Task` |
| Files and docs | Drive API `files.list` (sharedWithMe, recent) and `comments.list` | `/me/drive/recent`, `/me/drive/sharedWithMe` | `DocRef` |
| Contacts / VIPs | People API `connections`, `otherContacts` | `/me/people`, `/me/contacts` | `Person` |
| Meetings | `conferenceData` on events (Meet) | `onlineMeeting` on events (Teams) | inside `CalendarEvent` |

> [!NOTE]
> Google Keep and Google Chat are left out. Keep's API is enterprise-only, and Chat needs a Workspace-admin-configured Chat app. Teams chat (`Chat.Read`) could be added later as a Slack-like source if you want it.

**Normalized model:** each provider adapter (`providers/google/*`, `providers/microsoft/*`) converts API responses into the shared types. Everything after that (triage, brief, UI, chat) never needs to know which provider an item came from.

---

## 3. Authentication

Both providers use `browser.identity.launchWebAuthFlow` with **OAuth 2.0 auth code + PKCE**. Tokens are stored in `browser.storage.local`, per account.

### Microsoft (Outlook / M365): straightforward
- Register the app in **Entra ID** under "Personal + org accounts". Use platform **Mobile & desktop**, with the redirect set to `browser.identity.getRedirectURL()`.
- Delegated scopes: `User.Read Mail.Read Calendars.Read Tasks.ReadWrite Files.Read.All People.Read offline_access`. Add `Mail.ReadWrite` only if we enable actions like archive or mark-read.
- PKCE public client, so no secret. Refresh tokens last about 90 days and renew as they're used.
- ⚠️ **Work/school tenants** may block user consent. If so, your IT admin has to approve the app once.

### Google (Gmail / Workspace): the main risk

> [!WARNING]
> `gmail.readonly` and `drive.readonly` are **restricted scopes**. If the Google Cloud project stays in **Testing** mode, refresh tokens **expire every 7 days**, so you'd click "Reconnect Google" once a week. Ways around it:
> - **Google Workspace (paid) account:** set the OAuth app to **Internal**. Tokens don't expire this way and no verification is needed. ✅ Best option
> - **Personal @gmail.com:** you're limited to Testing mode and the weekly reconnect. The extension will show a one-click banner when it's needed.
> - **Public release:** requires Google verification plus a CASA security assessment (costly, yearly). Only worth it if you distribute the extension.

- Client type: **Desktop app** with PKCE. Firefox supports a loopback redirect (`http://127.0.0.1/mozoauth2/<id>`) for providers like Google. *I'll confirm this works in Zen during Phase 1. If it doesn't, the fallback is a "Web" client type with the redirect set to `getRedirectURL()`.*
- Scopes: `gmail.readonly calendar.readonly tasks drive.readonly contacts.readonly userinfo.profile`. Add `gmail.modify` only if actions are enabled.
- Fixed `browser_specific_settings.gecko.id` so the redirect URL stays the same across reloads.

---

## 4. AI Pipeline (Gemini)

```mermaid
flowchart TD
    A["Sync: delta pull from Google + Microsoft"] --> B["Normalize to shared model"]
    B --> C["Stage 1: Triage (flash model, batched, JSON schema)"]
    C --> D["Stage 2: Meeting prep (per event, attendee cross-reference)"]
    C --> E["Stage 3: Brief synthesis (greeting, day shape, priorities)"]
    D --> E
    E --> F["Brief JSON cached in storage"]
    F --> G["New Tab UI"]
    F --> H["Follow-up chat (function calling over local cache + live APIs)"]
```

- **Triage:** each mail thread gets a category (`needs_reply`, `vip`, `fyi`, `noise`), urgency, and a one-line summary. We use Gemini **structured output** (`responseSchema`) so results are always valid JSON.
- **Pre-filter before calling AI:** Gmail categories (Promotions, Social) and Outlook's Focused/Other split cut the token count.
- **Meeting prep:** match attendee emails against the last 14 days of threads, shared docs, and earlier events with the same people.
- **Chat tools:** `search_mail`, `get_thread`, `list_events`, `search_files`, `list_tasks`, `create_task`. Each one runs against either provider.
- **Models:** configurable in settings, with a fast "flash" model by default for triage and a stronger model for synthesis and chat.
- **Caching:** results are keyed by item ID and content hash, so unchanged items aren't sent to the AI again.

> [!CAUTION]
> **Privacy:** email, calendar, and document content is sent to the Gemini API. On Gemini's **free tier**, Google may use that data to improve its products. For work mail, especially Outlook, use a **paid (billing-enabled) key**. Your company's data policy may also restrict this.

---

## 5. Sync Strategy

| Trigger | Action |
|---|---|
| Daily alarm (user-set, default 6:00) | Full brief generation |
| Browser startup, if no brief today | Full brief generation |
| Every 15 min (`alarms`) | Delta sync (Gmail `historyId`, Calendar `syncToken`, Graph `delta`). Only the changed sections are rebuilt |
| Manual "Refresh" button | Delta sync plus regeneration |
| Token expired or revoked | Banner in the brief and the toolbar badge: "Reconnect Google/Outlook" |

Storage: tokens and settings go in `storage.local`. The mail/event/doc cache and brief history go in **IndexedDB**, which handles larger data.

---

## 6. UI Surfaces

| Surface | Purpose |
|---|---|
| **New Tab override** | The brief: greeting, priorities, timeline, inbox highlights, slipped-through-the-cracks, docs |
| **Chat drawer** (inside the new tab page) | Follow-up questions about the brief |
| **Sidebar panel** (`sidebar_action`) | Same chat plus a compact brief. *Zen's support for extension sidebars needs checking. If it's poor, the drawer is the main chat surface* |
| **Toolbar button** | Opens the brief. Badge shows the needs-reply count or a reconnect warning |
| **Options page** | Connect and disconnect accounts, profiles, VIP list, brief time, Gemini key and model, Skills |

Design: card-based and calm, in the spirit of Dia. Follows `prefers-color-scheme` and uses neutral tones that suit Zen.

---

## 7. Tech Stack and Project Layout

- **TypeScript + Vite + Preact** (small bundle, component UI), **Manifest V3** (Firefox event-page background)
- **web-ext** to run it in Zen: `web-ext run --firefox=/Applications/Zen.app/Contents/MacOS/zen`
- **Distribution:** sign it as **unlisted on AMO** so it installs permanently in Zen. A temporary load through `about:debugging` works for development.

```
morning-brief/
├── manifest.json
├── src/
│   ├── background/        # alarms, sync scheduler, message router
│   ├── auth/              # pkce.ts, google-auth.ts, ms-auth.ts, token-store.ts
│   ├── providers/
│   │   ├── google/        # gmail.ts, calendar.ts, drive.ts, tasks.ts, people.ts
│   │   └── microsoft/     # mail.ts, calendar.ts, onedrive.ts, todo.ts, people.ts
│   ├── model/             # normalized types + IndexedDB cache
│   ├── ai/                # gemini client, triage, meeting-prep, synthesis, chat tools
│   ├── newtab/            # brief UI + chat drawer
│   ├── sidebar/           # chat panel
│   └── options/           # accounts, profiles, settings, skills
└── icons/
```

**Manifest permissions:** `storage`, `identity`, `alarms`, `unlimitedStorage`. **Host permissions:** `googleapis.com`, `accounts.google.com`, `oauth2.googleapis.com`, `graph.microsoft.com`, `login.microsoftonline.com`, `generativelanguage.googleapis.com`.

---

## 8. Build Phases

| Phase | Deliverable | Done when |
|---|---|---|
| **0. Setup (you)** | Google Cloud project + OAuth client, Entra app registration, Gemini API key | I'll provide a step-by-step guide |
| **1. Skeleton + Auth** | Extension loads in Zen, options page connects Google and Microsoft accounts | Both accounts show "Connected" with your name |
| **2. Data layer** | Provider adapters, normalized model, IndexedDB cache, delta sync | Raw merged inbox and calendar viewable in a debug page |
| **3. Core brief** | Triage + synthesis, new tab UI (greeting, priorities, timeline, inbox) | A real brief from your data on a new tab |
| **4. Depth** | Meeting prep, slipped-through-cracks, docs and mentions | Parity items 5, 7, 8 work |
| **5. Chat** | Follow-up chat with function calling | "Prep me for my next meeting" gives a grounded answer |
| **6. Actions + polish** | Task write-back, optional mail actions, Skills, profiles, AMO signing | Installed permanently in Zen |

---

## 9. Your Configuration (locked in)

| Setting | Value |
|---|---|
| Google accounts | **2 × personal @gmail.com**, weekly reconnect accepted ✅ |
| Microsoft account | Organizational Outlook: **optional / deferred**. Added as **read-only mail**, with the adapter interface kept ready |
| Actions (Gmail) | **Full:** archive, mark read, RSVP, complete or create tasks, chat-driven actions |
| Brief time | **06:00 America/Denver**. If the laptop is asleep at 6:00, the brief builds on wake or at first browser open |
| AI | **Free-tier Gemini API key (no billing)**. User accepts that Google may use prompts for training. The pipeline must fit free-tier rate limits: batch triage into a few large calls, cache by content hash, and back off on 429 errors |

> [!NOTE]
> Sections 10–11 below still describe the Microsoft and billing steps. **Skip Phase 0 steps A5 (billing) and B (Entra)** for now.

### Final scopes (read + write)
- **Google:** `gmail.modify` (restricted), `calendar.events` (RSVP), `tasks`, `drive.readonly` (restricted), `contacts.readonly`, `userinfo.profile`
- **Microsoft:** `User.Read Mail.ReadWrite Calendars.ReadWrite Tasks.ReadWrite Files.Read.All People.Read offline_access`

---

## 10. What Your Accounts Mean for the Build

> [!WARNING]
> **Gmail (both accounts): weekly reconnect.** Personal Gmail accounts can't use the "Internal" app setting, so the Google Cloud project stays in **Testing** mode. Both Gmails are added as test users. Each account's sign-in expires 7 days after you approve it. When that happens, a banner and toolbar badge appear, and reconnecting is one click: the account is pre-filled with `login_hint`, so you just approve again. Everything else works normally.

> [!CAUTION]
> **Managed school or work Outlook accounts often need IT admin approval.** Many organizational M365 tenants block users from approving third-party apps that access Microsoft 365 data. When you sign in you'll see **"Need admin approval"**, with a form to request it. Apps that send data to an external AI get extra scrutiny and may go through an IT/technology risk review. Protected content must not be sent to the Gemini API without institutional approval.
>
> **Plan:** build and test everything with personal Gmail accounts first, and keep the Outlook adapter ready as read-only mail. If an organization's IT team restricts OAuth apps, approved fallbacks include an organizational **ICS calendar link** or **mail forwarding** allowed by policy — never build workarounds around tenant consent controls.

> [!IMPORTANT]
> **Google AI Pro doesn't make your API key paid-tier.** AI Pro covers the Gemini app and AI Studio. Calls from the extension use an **API key**, which is billed through a Google Cloud project. If that project has **no billing account**, it's on the free tier, where prompts (your emails) **may be used for training**. **Turn on billing for the key's project.** Expected cost for about 100 emails a day plus chat, using a flash model with caching, is a few dollars a month at most. Set a budget alert to be safe.

---

## 11. Phase 0: Setup Guide (you do this, about 30 min)

### A. Google Cloud (shared by both Gmails)
1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project named **morning-brief**
2. **Enable these APIs:** Gmail, Google Calendar, Google Tasks, Google Drive, People
3. **OAuth consent screen:** User type **External**, publishing status **Testing**. Add both Gmail addresses under **Test users**. Add the scopes listed in §9
4. **Credentials → Create OAuth client ID → Desktop app.** Copy the client ID (and the secret, which isn't confidential for Desktop clients)
5. **Billing:** link a billing account and set a budget alert (e.g. \$10/month)
6. **Gemini key:** in [aistudio.google.com](https://aistudio.google.com), go to **Get API key** and create it **inside the morning-brief project**, so it's on the paid tier

### B. Microsoft Entra (optional, for organizational Outlook)
1. You may need a personal directory to register the app if your organization doesn't allow app registrations — sign up for a **free Azure account** with a *personal* Microsoft account to get your own directory
2. **Entra → App registrations → New:** name it "Morning Brief", account type **multitenant + personal**
3. **Authentication → Add platform → Mobile and desktop** with redirect URI = the value of `browser.identity.getRedirectURL()`. *I'll print this value once the skeleton loads in Zen (Phase 1)*
4. **API permissions:** add the Microsoft delegated scopes from §9
5. Copy the **Application (client) ID**
6. Sign in with your organizational account in the extension. When you hit **"Need admin approval"**, submit the request with a justification (personal productivity, read and organize my own mail/calendar)

### C. Values to give the extension (entered on the Options page, never hard-coded)
- Google OAuth client ID (+ secret)
- Microsoft client ID
- Gemini API key

---

## 12. Next Step

**Phase 1:** scaffold the project at `./morning-brief` (plain ES modules, MV3, loaded directly in Zen). Then build the options page with PKCE auth for Google and Microsoft, and print the redirect URIs needed for setup.
