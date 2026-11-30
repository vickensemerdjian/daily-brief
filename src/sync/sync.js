// Sync orchestrator: runs each provider source for each connected account, writes the
// normalized results to IndexedDB, and records per-source status for the inspector.
//
// Each source declares how often it needs to run; the 15-min alarm calls syncAll() and
// sources that ran recently are skipped. Failures are isolated per account+source.

import { listAccounts, ReconnectRequired } from "../auth/token-store.js";
import { getSettings } from "../lib/settings.js";
import { isAutomatedBriefThread, keepAlive } from "../lib/util.js";
import * as db from "../model/db.js";
import * as gmail from "../providers/google/gmail.js";
import * as gcal from "../providers/google/calendar.js";
import * as gtasks from "../providers/google/tasks.js";
import * as gdrive from "../providers/google/drive.js";
import * as gpeople from "../providers/google/people.js";
import * as msMail from "../providers/microsoft/mail.js";
import { syncCanvas } from "../providers/canvas/canvas.js";

const MIN = 60 * 1000;

/** source runner: (account, state, { full }) => { count, cursor?, mode? } */
const PROVIDERS = {
  google: {
    mail: {
      every: 0,
      async run(account, state, { full }) {
        if (!full && state.cursor) {
          const d = await gmail.deltaSync(account, state.cursor);
          if (!d.needsFull) {
            const upserts = d.upserts.filter((t) => !isAutomatedBriefThread(t));
            await db.putMany("threads", upserts);
            const cached = await db.getAll("threads", { accountId: account.id });
            const stale = gmail.pruneIds(cached);
            const autoIds = cached.filter(isAutomatedBriefThread).map((t) => t.id);
            await db.deleteMany("threads", [...d.deletes, ...stale, ...autoIds]);
            const count = (await db.getAll("threads", { accountId: account.id })).length;
            return { count, cursor: d.historyId, mode: `delta (${upserts.length} changed)` };
          }
        }
        const { threads, historyId } = await gmail.fullSync(account);
        const cleanThreads = threads.filter((t) => !isAutomatedBriefThread(t));
        await db.replaceForAccount("threads", account.id, cleanThreads);
        return { count: cleanThreads.length, cursor: historyId, mode: "full" };
      },
    },
    calendar: {
      every: 0,
      async run(account) {
        const { calendarVisibility = {} } = await getSettings();
        return syncAccountCalendar(account, calendarVisibility);
      },
    },
    tasks: {
      every: 0,
      async run(account) {
        const { tasks, lists } = await gtasks.syncAll(account);
        await db.replaceForAccount("tasks", account.id, tasks);
        return { count: tasks.length, mode: `${lists} lists` };
      },
    },
    docs: {
      every: 30 * MIN,
      async run(account) {
        const { docs } = await gdrive.syncRecent(account);
        await db.replaceForAccount("docs", account.id, docs);
        return { count: docs.length };
      },
    },
    people: {
      every: 24 * 60 * MIN,
      async run(account) {
        const { people } = await gpeople.syncContacts(account);
        await db.replaceForAccount("people", account.id, people);
        return { count: people.length };
      },
    },
  },
  microsoft: {
    mail: {
      every: 0,
      async run(account) {
        const { threads } = await msMail.fullSync(account);
        await db.replaceForAccount("threads", account.id, threads);
        return { count: threads.length, mode: "full (read-only)" };
      },
    },
  },
};

async function syncAccountCalendar(account, calendarVisibility = {}) {
  const { events, calendars, calendarList } = await gcal.syncWindow(account, new Date(), { calendarVisibility });
  await db.replaceForAccount("events", account.id, events);
  const { calendarsByAccount = {} } = await browser.storage.local.get("calendarsByAccount");
  await browser.storage.local.set({
    calendarsByAccount: { ...calendarsByAccount, [account.id]: calendarList },
  });
  return { count: events.length, mode: `window (${calendars} calendars)` };
}

/** Re-sync only Google calendars across connected accounts using `calendarVisibility`. */
export async function syncCalendarsOnly(calendarVisibility = {}) {
  const accounts = (await listAccounts()).filter((a) => !a.needsReconnect && a.provider === "google");
  let syncedAccounts = 0;
  const errors = [];
  for (const account of accounts) {
    const started = Date.now();
    try {
      const r = await syncAccountCalendar(account, calendarVisibility);
      await db.patchSyncState(account.id, "calendar", {
        lastAttemptAt: started,
        lastSuccessAt: Date.now(),
        durationMs: Date.now() - started,
        count: r.count,
        mode: r.mode,
        error: null,
      });
      syncedAccounts++;
    } catch (err) {
      await db.patchSyncState(account.id, "calendar", { lastAttemptAt: started, error: err.message });
      errors.push({ accountId: account.id, email: account.email, error: err.message });
    }
  }
  return { syncedAccounts, errors };
}

async function syncAccount(account, { full = false } = {}) {
  const sources = PROVIDERS[account.provider];
  if (!sources) return {};
  const out = {};
  for (const [name, src] of Object.entries(sources)) {
    const state = await db.getSyncState(account.id, name);
    if (!full && src.every && state.lastSuccessAt && Date.now() - state.lastSuccessAt < src.every) {
      out[name] = { skipped: true, count: state.count };
      continue;
    }
    const started = Date.now();
    try {
      const r = await src.run(account, state, { full });
      await db.patchSyncState(account.id, name, {
        lastAttemptAt: started,
        lastSuccessAt: Date.now(),
        durationMs: Date.now() - started,
        count: r.count,
        mode: r.mode || "full",
        error: null,
        ...(r.cursor !== undefined ? { cursor: r.cursor } : {}),
      });
      out[name] = r;
    } catch (err) {
      await db.patchSyncState(account.id, name, { lastAttemptAt: started, error: err.message });
      out[name] = { error: err.message };
      if (err instanceof ReconnectRequired) {
        out.reconnect = true;
        break; // no point trying the other sources
      }
    }
  }
  return out;
}

let inflight = null;

/**
 * Sync every connected account. Concurrent callers share the same run.
 * @param {{ full?: boolean, accountId?: string }} opts
 */
export function syncAll(opts = {}) {
  // A plain delta can piggyback on a running sync; targeted/full requests queue behind it.
  if (inflight) return opts.full || opts.accountId ? inflight.catch(() => {}).then(() => syncAll(opts)) : inflight;
  const release = keepAlive();
  inflight = (async () => {
    const accounts = (await listAccounts()).filter(
      (a) => !a.needsReconnect && (!opts.accountId || a.id === opts.accountId)
    );
    const results = {};
    for (const account of accounts) results[account.id] = await syncAccount(account, opts);

    if (!opts.accountId || opts.accountId === "canvas") {
      const settings = await getSettings();
      if (settings.canvasBaseUrl) {
        const started = Date.now();
        try {
          const r = await syncCanvas({ baseUrl: settings.canvasBaseUrl, token: settings.canvasToken });
          await db.replaceForAccount("canvas", "canvas", r.records);
          await db.patchSyncState("canvas", "courses", {
            lastAttemptAt: started,
            lastSuccessAt: Date.now(),
            durationMs: Date.now() - started,
            count: r.assignmentCount,
            mode: `${r.courseCount} courses`,
            error: null,
          });
          results.canvas = { courses: r.courseCount, assignments: r.assignmentCount };
        } catch (err) {
          await db.patchSyncState("canvas", "courses", { lastAttemptAt: started, error: err.message });
          results.canvas = { error: err.message };
        }
      }
    }

    await browser.storage.local.set({ lastSyncAt: Date.now() });
    return results;
  })().finally(() => {
    release();
    inflight = null;
  });
  return inflight;
}

export function isSyncing() {
  return Boolean(inflight);
}

/** Per-account, per-source status for the inspector. */
export async function syncStatus() {
  const accounts = await listAccounts();
  const states = await db.allSyncState();
  const { lastSyncAt } = await browser.storage.local.get("lastSyncAt");
  return {
    syncing: isSyncing(),
    lastSyncAt: lastSyncAt || null,
    counts: await db.counts(),
    accounts: accounts.map((a) => ({
      id: a.id,
      email: a.email,
      needsReconnect: Boolean(a.needsReconnect),
      sources: Object.fromEntries(
        Object.keys(PROVIDERS[a.provider] || {}).map((s) => {
          const st = states.find((x) => x.key === `${a.id}|${s}`) || {};
          const { key, accountId, source, cursor, ...rest } = st;
          return [s, rest];
        })
      ),
    })),
  };
}
