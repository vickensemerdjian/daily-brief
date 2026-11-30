# Morning Brief: Agent Guide

A Firefox WebExtension (Manifest V3) for the **Zen browser** that recreates **Dia's Morning Brief**. Full plan: [docs/BLUEPRINT.md](docs/BLUEPRINT.md). Setup and loading: [README.md](README.md).

## Locked-in decisions (don't change without asking the user)
- **Accounts:** 2 personal Gmail accounts with full actions (archive, mark read, RSVP, tasks). The user accepts the weekly re-consent required by Google's Testing mode.
- **Outlook (work/school M365):** deferred / optional **read-only mail**. Managed tenants require organization IT admin consent; never build workarounds to that.
- **No Slack.**
- **AI:** free-tier Gemini API key (no billing). The user accepts the training-data trade-off. Stay within free-tier rate limits: batch calls, cache by content hash, back off on 429.
- **Schedule:** brief generated daily at **06:00 America/Denver**, with catch-up on wake or startup.

## Tech constraints
- **No build step.** Node isn't installed on the user's Mac. Use plain ES modules loaded directly by Zen, and don't add npm, bundlers, or TypeScript unless the user asks.
- Use the `browser.*` namespace (Firefox) with Promises.
- Secrets (OAuth client ID/secret, Gemini key) are entered on the Options page and stored in `storage.local`. Never hard-code them.
- UI pages talk to the background through `src/lib/messaging.js` → the `handlers` map in `src/background.js`.
- Provider adapters must convert API data into the shared model (`MailThread`, `CalendarEvent`, `Task`, `DocRef`, `Person`) so that Outlook can plug in later.
- Syntax check without Node: `/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m <file>`. A `ReferenceError: browser` means the syntax is OK.

## Phase status
1. ✅ Skeleton, Options page, multi-account Google OAuth (PKCE), Gemini client, scheduler
2. ✅ Data layer: Gmail, Calendar, Drive, Tasks, and People adapters, IndexedDB cache, delta sync
3. ✅ AI triage and synthesis, real brief UI
4. ⏭ Meeting prep, slipped-through-the-cracks, docs and mentions
5. Follow-up chat (Gemini function calling)
6. Actions, Skills, profiles, AMO unlisted signing
