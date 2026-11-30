// Background event page: scheduling, auth orchestration, message routing.

import { getSettings, saveSettings } from "./lib/settings.js";
import { listAccounts, getAccount, patchAccount, removeAccount, publicView, ReconnectRequired } from "./auth/token-store.js";
import { connectGoogleAccount, googleFetch, redirectUris } from "./auth/google-auth.js";
import { connectMicrosoftAccount, graphFetch, microsoftRedirectUri } from "./auth/microsoft-auth.js";
import { listModels, generate } from "./ai/gemini.js";
import { buildDayTimeline, synthesizeBrief } from "./ai/synthesize.js";
import { addSuspenseToCalendar, autoAddSuspensesToCalendar } from "./ai/suspenses.js";
import { scheduleDaily, isBriefDue, markBriefBuilt, todayKey, ALARMS } from "./background/scheduler.js";
import { syncAll, syncCalendarsOnly, syncStatus } from "./sync/sync.js";
import { listAccountCalendars } from "./providers/google/calendar.js";
import { archiveThread, markThreadRead, completeTask, rsvpEvent } from "./providers/google/actions.js";
import { testCanvas } from "./providers/canvas/canvas.js";
import { sendBriefToGrokBot } from "./lib/grokbot.js";
import { pushToDesktopApp, scheduleDesktopSync } from "./lib/desktop-sync.js";
import { isAutomatedBriefThread, isCalendarVisible, keepAlive, sanitizeBrief } from "./lib/util.js";
import * as db from "./model/db.js";

const IS_DESKTOP_APP = Boolean(globalThis.__MORNING_BRIEF_MACOS__);
const DESKTOP_SYNC_ALARM = "desktop-sync";

// ---------- lifecycle ----------

async function init({ fromStartup = false } = {}) {
  if (!IS_DESKTOP_APP) {
    await browser.alarms.clear(ALARMS.ALARM).catch(() => {});
    await browser.alarms.clear(ALARMS.SYNC_ALARM).catch(() => {});
    await browser.alarms.create(DESKTOP_SYNC_ALARM, { periodInMinutes: 15 });
    await refreshBadge();
    scheduleDesktopSync("startup", 600);
    return;
  }

  const { briefTime, autoBuildEnabled, openOnStartup } = await getSettings();
  await scheduleDaily(briefTime);
  await refreshBadge();
  if (autoBuildEnabled !== false && (await isBriefDue(briefTime))) await buildBrief("startup");
  else {
    await sync();
    await retryPendingGrokBotEmail().catch(() => {});
  }
  if (fromStartup && openOnStartup) {
    browser.tabs.create({ url: browser.runtime.getURL("src/newtab/newtab.html") });
  }
}

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  await init();
  if (reason === "install") browser.runtime.openOptionsPage();
});
browser.runtime.onStartup.addListener(() => init({ fromStartup: true }));

browser.alarms.onAlarm.addListener(async (alarm) => {
  if (!IS_DESKTOP_APP) {
    if (alarm.name === DESKTOP_SYNC_ALARM) {
      await pushToDesktopApp({ reason: "alarm" });
      await refreshBadge();
    }
    return;
  }

  const { briefTime, autoBuildEnabled } = await getSettings();
  if (alarm.name === ALARMS.ALARM) {
    if (autoBuildEnabled !== false) await buildBrief("schedule");
    await scheduleDaily(briefTime); // re-arm for tomorrow
  } else if (alarm.name === ALARMS.SYNC_ALARM) {
    if (autoBuildEnabled !== false && (await isBriefDue(briefTime))) await buildBrief("catch-up");
    else {
      await sync();
      await retryPendingGrokBotEmail().catch(() => {});
    }
  }
});

browser.action.onClicked.addListener(() => {
  if (!IS_DESKTOP_APP) {
    browser.runtime.openOptionsPage();
    return;
  }
  browser.tabs.create({ url: browser.runtime.getURL("src/newtab/newtab.html") });
});

browser.storage?.onChanged?.addListener((changes, area) => {
  if (!IS_DESKTOP_APP && area === "local" && (changes.accounts || changes.settings)) {
    scheduleDesktopSync("storage", 600);
  }
});

browser.runtime.onExtensionSync?.addListener(async () => {
  const { briefTime, autoBuildEnabled } = await getSettings();
  await scheduleDaily(briefTime);
  await refreshBadge();
  const accounts = await listAccounts();
  if (!accounts.length) return;
  if (autoBuildEnabled !== false && !(await db.getBrief(todayKey()))) {
    await buildBrief("sync").catch(() => {});
  } else {
    await sync().catch(() => {});
    await retryPendingGrokBotEmail().catch(() => {});
  }
});

// ---------- sync ----------

async function sync(opts) {
  try {
    return await syncAll(opts);
  } finally {
    await refreshBadge();
  }
}

// ---------- brief ----------

let briefInflight = null;

async function maybeSendGrokBot(brief, accounts, { force = false } = {}) {
  if (!brief?.dateKey || brief.status === "stub" || brief.status === "empty") return { skipped: "no_brief" };
  const { grokBotLastSentDate } = await browser.storage.local.get("grokBotLastSentDate");
  if (!force && grokBotLastSentDate === brief.dateKey) return { skipped: "already_sent" };
  try {
    const res = await sendBriefToGrokBot(brief, accounts);
    if (res?.sent || res?.skipped === "no_recipient_email") {
      await browser.storage.local.remove("grokBotLastError");
    } else if (res?.skipped) {
      await browser.storage.local.set({ grokBotLastError: "No connected Google account with permission to send." });
    }
    return res;
  } catch (err) {
    console.error("[GrokBot] Failed to send brief email:", err);
    await browser.storage.local.set({ grokBotLastError: err?.message || String(err) });
    return { error: err?.message || String(err) };
  }
}

async function retryPendingGrokBotEmail() {
  const { autoBuildEnabled } = await getSettings();
  if (autoBuildEnabled === false) return;
  const today = todayKey();
  const { brief: storedBrief, grokBotLastSentDate } = await browser.storage.local.get([
    "brief",
    "grokBotLastSentDate",
  ]);
  if (grokBotLastSentDate === today) return;
  const brief = storedBrief?.dateKey === today ? storedBrief : await db.getBrief(today);
  if (!brief || brief.dateKey !== today) return;
  const accounts = await listAccounts();
  await maybeSendGrokBot(brief, accounts);
}

async function purgePollutedThreadArtifacts(removedThreadIds = []) {
  const dropIds = new Set(removedThreadIds.filter(Boolean));
  if (dropIds.size) {
    await db.deleteMany("threads", [...dropIds]).catch(() => {});
  }
  const { suspenseCache = {}, suspenseExtraThreads = [] } = await browser.storage.local.get([
    "suspenseCache",
    "suspenseExtraThreads",
  ]);
  const cleanExtra = suspenseExtraThreads.filter(
    (t) => !isAutomatedBriefThread(t) && !dropIds.has(t?.id)
  );
  let cacheChanged = cleanExtra.length !== suspenseExtraThreads.length;
  const nextCache = { ...suspenseCache };
  for (const id of dropIds) {
    if (id in nextCache) {
      delete nextCache[id];
      cacheChanged = true;
    }
  }
  if (cacheChanged) {
    await browser.storage.local.set({
      suspenseCache: nextCache,
      suspenseExtraThreads: cleanExtra,
    }).catch(() => {});
  }
}

async function buildBrief(trigger) {
  if (briefInflight) return briefInflight;
  const release = keepAlive();
  briefInflight = (async () => {
    await sync().catch(() => {}); // build from whatever we have even if sync fails
    const accounts = await listAccounts();
    const { brief } = sanitizeBrief(await synthesizeBrief({ trigger, accounts }));
    await db.saveBrief(brief);
    await browser.storage.local.set({ brief });
    await markBriefBuilt();
    await maybeSendGrokBot(brief, accounts, { force: trigger === "schedule" });
    await refreshBadge();
    if (IS_DESKTOP_APP && trigger !== "manual" && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("morningbrief:refresh"));
    }
    return brief;
  })().finally(() => {
    release();
    briefInflight = null;
  });
  return briefInflight;
}

// ---------- badge ----------

async function refreshBadge() {
  const accounts = await listAccounts();
  const broken = accounts.filter((a) => a.needsReconnect).length;
  if (broken) {
    await browser.action.setBadgeBackgroundColor({ color: "#e5484d" });
    await browser.action.setBadgeText({ text: "!" });
    await browser.action.setTitle({ title: `Morning Brief: ${broken} account(s) need reconnecting` });
    return;
  }
  if (!IS_DESKTOP_APP) {
    await browser.action.setBadgeText({ text: "" });
    await browser.action.setTitle({ title: "Morning Brief · Manage Logins (synced to Mac app)" });
    return;
  }
  const { brief } = await browser.storage.local.get("brief");
  const needCount = brief?.inbox?.needsReply?.length || 0;
  await browser.action.setBadgeBackgroundColor({ color: "#ff7a59" });
  await browser.action.setBadgeText({ text: needCount ? String(needCount) : "" });
  await browser.action.setTitle({
    title: needCount ? `Morning Brief · ${needCount} email(s) need attention` : "Open Morning Brief",
  });
}

async function syncBriefAfterSuspenseAdd(addedIds, createdEvents, urlsById) {
  const { brief } = await browser.storage.local.get("brief");
  if (!brief) return;
  const idSet = new Set(addedIds);
  const { calendarVisibility = {} } = await getSettings();
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayEnd = dayStart + 86400000;
  const todayEvents = (createdEvents || []).filter(
    (e) => e.endMs > dayStart && e.startMs < dayEnd && isCalendarVisible(e, calendarVisibility, true)
  );
  const updated = {
    ...brief,
    suspenses: (brief.suspenses || []).map((s) =>
      idSet.has(s.id) ? { ...s, onCalendar: true, calendarUrl: urlsById[s.id] || s.calendarUrl } : s
    ),
    timeline: todayEvents.length ? [...(brief.timeline || []), ...todayEvents].sort((a, b) => a.startMs - b.startMs) : brief.timeline,
  };
  await browser.storage.local.set({ brief: updated });
  await db.saveBrief(updated).catch(() => {});
}

// ---------- verification helpers (used by Options "Test" buttons) ----------

async function testGoogleAccount(accountId) {
  const profile = await googleFetch(accountId, "https://gmail.googleapis.com/gmail/v1/users/me/profile");
  const unread = await googleFetch(
    accountId,
    "https://gmail.googleapis.com/gmail/v1/users/me/labels/INBOX"
  );
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const events = await googleFetch(
    accountId,
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?" +
      new URLSearchParams({ timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: "true" })
  );
  const tasks = await googleFetch(accountId, "https://tasks.googleapis.com/tasks/v1/users/@me/lists");
  return {
    email: profile.emailAddress,
    inboxUnread: unread.messagesUnread,
    eventsToday: (events.items || []).length,
    taskLists: (tasks.items || []).length,
  };
}

// ---------- message router ----------

const handlers = {
  "settings:get": () => getSettings(),
  "settings:save": async ({ patch }) => {
    const s = await saveSettings(patch);
    if (patch.briefTime) await scheduleDaily(s.briefTime);
    return s;
  },
  "auth:redirectUris": () => ({ ...redirectUris(), microsoft: microsoftRedirectUri() }),
  "accounts:list": async () => (await listAccounts()).map(publicView),
  "accounts:addGoogle": async ({ loginHint }) => {
    const acct = await connectGoogleAccount({ loginHint });
    await refreshBadge();
    if (IS_DESKTOP_APP) sync({ accountId: acct.id }).catch(() => {}); // fill the cache in the background
    else scheduleDesktopSync("account-added", 200);
    return publicView(acct);
  },
  "accounts:addMicrosoft": async ({ loginHint }) => {
    const acct = await connectMicrosoftAccount({ loginHint });
    await refreshBadge();
    if (IS_DESKTOP_APP) sync({ accountId: acct.id }).catch(() => {});
    else scheduleDesktopSync("account-added", 200);
    return publicView(acct);
  },
  "accounts:remove": async ({ id }) => {
    await removeAccount(id);
    await db.clearAccount(id);
    const { calendarsByAccount = {} } = await browser.storage.local.get("calendarsByAccount");
    if (id in calendarsByAccount) {
      const next = { ...calendarsByAccount };
      delete next[id];
      await browser.storage.local.set({ calendarsByAccount: next });
    }
    await refreshBadge();
    if (!IS_DESKTOP_APP) scheduleDesktopSync("account-removed", 200);
    return true;
  },
  "calendars:list": async ({ refresh = false } = {}) => {
    const accounts = (await listAccounts()).filter((a) => a.provider === "google");
    const settings = await getSettings();
    const visibility = settings.calendarVisibility || {};
    const { calendarsByAccount = {} } = await browser.storage.local.get("calendarsByAccount");
    const nextCache = { ...calendarsByAccount };
    let cacheDirty = false;
    const groups = [];

    for (const a of accounts) {
      const base = {
        accountId: a.id,
        email: a.email,
        label: a.label || a.email,
        color: a.color || "",
      };
      if (a.needsReconnect) {
        groups.push({ ...base, needsReconnect: true, calendars: [] });
        continue;
      }
      let list = Array.isArray(nextCache[a.id]) ? nextCache[a.id] : null;
      let error = null;
      if (refresh || !list) {
        try {
          list = await listAccountCalendars(a);
          nextCache[a.id] = list;
          cacheDirty = true;
        } catch (err) {
          error = err?.message || String(err);
          list = list || [];
        }
      }
      groups.push({
        ...base,
        needsReconnect: false,
        error,
        calendars: list.map((c) => ({
          ...c,
          visible: isCalendarVisible(c.key, visibility, c.defaultVisible),
        })),
      });
    }

    if (cacheDirty) {
      await browser.storage.local.set({ calendarsByAccount: nextCache });
    }
    return { accounts: groups };
  },
  "calendars:save": async ({ visibility = {} } = {}) => {
    const clean = {};
    for (const [k, v] of Object.entries(visibility || {})) {
      if (typeof v === "boolean") clean[k] = v;
    }
    await saveSettings({ calendarVisibility: clean });
    const syncRes = await syncCalendarsOnly(clean);

    const today = todayKey();
    const { brief: storedBrief } = await browser.storage.local.get("brief");
    const dbBrief = await db.getBrief(today);
    const targetBrief = dbBrief || (storedBrief?.dateKey === today ? storedBrief : null);
    if (targetBrief) {
      const allEvents = await db.getAll("events");
      const timeline = buildDayTimeline(allEvents, {
        calendarVisibility: clean,
        existingTimeline: targetBrief.timeline,
      });
      const updated = { ...targetBrief, timeline };
      await db.saveBrief(updated).catch(() => {});
      if (storedBrief?.dateKey === today) {
        await browser.storage.local.set({ brief: updated });
      }
      if (IS_DESKTOP_APP && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("morningbrief:refresh"));
      }
    }

    return { calendarVisibility: clean, errors: syncRes.errors };
  },
  "grokbot:sendNow": async () => {
    const accounts = await listAccounts();
    let { brief } = await browser.storage.local.get("brief");
    if (!brief) brief = await buildBrief("manual");
    const res = await sendBriefToGrokBot(brief, accounts);
    if (res?.skipped === "no_recipient_email") {
      throw new Error("Configure a brief digest email address in Settings first.");
    }
    if (res?.skipped) throw new Error("No connected primary Google account.");
    await browser.storage.local.remove("grokBotLastError");
    return res;
  },
  "grokbot:status": async () => {
    const { grokBotLastSentDate, grokBotLastError } = await browser.storage.local.get([
      "grokBotLastSentDate",
      "grokBotLastError",
    ]);
    return { lastSentDate: grokBotLastSentDate || null, lastError: grokBotLastError || null };
  },
  "grokbot:triggerAction": async ({ action }) => {
    const { grokbotWebhookUrl, grokbotWebhookKey } = await getSettings();
    if (!grokbotWebhookUrl) throw new Error("Configure the Grok Bot Webhook URL in Settings first.");
    const parsed = new URL(grokbotWebhookUrl);
    if (parsed.protocol !== "https:") throw new Error("Webhook URL must use https://.");
    const origin = `${parsed.origin}/*`;
    const hasPerm = await browser.permissions.contains({ origins: [origin] });
    if (!hasPerm) throw new Error(`Host permission not granted for ${parsed.origin}. Save the URL in Settings first.`);

    const headers = { "Content-Type": "application/json" };
    if (grokbotWebhookKey) {
      headers.Authorization = `Bearer ${grokbotWebhookKey}`;
      headers["X-Webhook-Key"] = grokbotWebhookKey;
    }
    const res = await fetch(grokbotWebhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: action?.type || "",
        target: action?.target || null,
        context: action?.context || null,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Webhook error ${res.status}${detail ? `: ${detail.slice(0, 140)}` : ""}`);
    }
    return { ok: true, status: res.status };
  },
  "accounts:update": async ({ id, label, color }) => {
    const updated = await patchAccount(id, {
      ...(label !== undefined ? { label: String(label).trim() } : {}),
      ...(color !== undefined ? { color: String(color).trim() } : {}),
    });
    if (!updated) throw new Error(`Unknown account ${id}`);
    return publicView(updated);
  },
  "accounts:test": async ({ id }) => {
    const acct = await getAccount(id);
    if (acct?.provider === "microsoft") {
      const [me, inbox] = await Promise.all([
        graphFetch(id, "/me"),
        graphFetch(id, "/me/mailFolders/inbox"),
      ]);
      return {
        email: me.mail || me.userPrincipalName,
        inboxUnread: inbox.unreadItemCount ?? 0,
        readOnly: true,
      };
    }
    return testGoogleAccount(id);
  },
  "gemini:models": ({ key }) => listModels(key),
  "gemini:test": async () =>
    generate({ prompt: "Reply with exactly: Morning Brief is connected.", temperature: 0, retries: 1 }),
  "canvas:test": async ({ baseUrl, token }) => {
    const s = await getSettings();
    return testCanvas({
      baseUrl: baseUrl ?? s.canvasBaseUrl,
      token: token ?? s.canvasToken,
    });
  },
  "brief:get": async ({ dateKey } = {}) => {
    const {
      brief: latestStored,
      checkedPriorities,
      archivedItems: storedArchived,
      grokBotLastSentDate,
      grokBotLastError,
    } = await browser.storage.local.get([
      "brief",
      "checkedPriorities",
      "archivedItems",
      "grokBotLastSentDate",
      "grokBotLastError",
    ]);
    const dbArchived = await db.getArchivedItems().catch(() => ({}));
    let archived = storedArchived && Object.keys(storedArchived).length ? storedArchived : dbArchived;
    if (storedArchived && Object.keys(storedArchived).length && !Object.keys(dbArchived).length) {
      await db.saveArchivedItems(storedArchived).catch(() => {});
    } else if ((!storedArchived || !Object.keys(storedArchived).length) && Object.keys(dbArchived).length) {
      await browser.storage.local.set({ archivedItems: dbArchived }).catch(() => {});
      archived = dbArchived;
    }

    let dates = await db.pruneOldBriefs();
    if (latestStored && latestStored.dateKey >= db.briefCutoffKey() && !dates.includes(latestStored.dateKey)) {
      await db.saveBrief(latestStored).catch(() => {});
      dates = await db.pruneOldBriefs();
    }
    let brief = dateKey
      ? await db.getBrief(dateKey)
      : (dates[0] ? await db.getBrief(dates[0]) : null) || (latestStored?.dateKey >= db.briefCutoffKey() ? latestStored : null);
    if (!brief) return dateKey ? { dateKey, status: "empty", dates } : null;
    const { brief: cleanBrief, changed, removedThreadIds } = sanitizeBrief(brief);
    if (changed) {
      brief = cleanBrief;
      await db.saveBrief(cleanBrief).catch(() => {});
      if (latestStored?.dateKey === cleanBrief.dateKey) {
        await browser.storage.local.set({ brief: cleanBrief }).catch(() => {});
      }
      await purgePollutedThreadArtifacts(removedThreadIds);
    }
    return {
      ...brief,
      dates,
      checked: checkedPriorities?.[brief.dateKey] || {},
      archived: archived || {},
      grokBot: {
        lastSentDate: grokBotLastSentDate || null,
        lastError: grokBotLastError || null,
      },
    };
  },
  "action:archiveThread": ({ accountId, threadId }) => archiveThread(accountId, threadId),
  "action:markRead": ({ accountId, threadId }) => markThreadRead(accountId, threadId),
  "action:completeTask": ({ accountId, listId, taskId }) => completeTask(accountId, listId, taskId),
  "action:rsvp": ({ accountId, calendarId, eventId, response }) => rsvpEvent(accountId, calendarId, eventId, response),
  "action:addSuspenseToCalendar": async ({ suspense }) => {
    const accounts = await listAccounts();
    const { event, htmlLink } = await addSuspenseToCalendar(suspense, accounts);
    await syncBriefAfterSuspenseAdd([suspense.id], [event], { [suspense.id]: htmlLink });
    return { event, htmlLink };
  },
  "action:addAllSuspensesToCalendar": async ({ suspenses }) => {
    const accounts = await listAccounts();
    const res = await autoAddSuspensesToCalendar(suspenses || [], accounts);
    const urls = {};
    const ids = [];
    for (const s of res.suspenses) {
      if (s.onCalendar) {
        ids.push(s.id);
        if (s.calendarUrl) urls[s.id] = s.calendarUrl;
      }
    }
    await syncBriefAfterSuspenseAdd(ids, res.createdEvents, urls);
    return res;
  },
  "brief:rebuild": () => buildBrief("manual"),
  "brief:togglePriority": async ({ dateKey, id, checked }) => {
    const { checkedPriorities = {} } = await browser.storage.local.get("checkedPriorities");
    const day = { ...(checkedPriorities[dateKey] || {}) };
    if (checked) day[id] = true;
    else delete day[id];
    await browser.storage.local.set({ checkedPriorities: { ...checkedPriorities, [dateKey]: day } });
    return day;
  },
  "brief:archiveItem": async ({ item, archived }) => {
    const { archivedItems = {} } = await browser.storage.local.get("archivedItems");
    const dbArchived = await db.getArchivedItems().catch(() => ({}));
    const next = { ...dbArchived, ...archivedItems };
    if (archived) {
      next[item.id] = { ...item, archivedAt: Date.now() };
    } else {
      delete next[item.id];
    }
    await Promise.all([
      browser.storage.local.set({ archivedItems: next }),
      db.saveArchivedItems(next).catch(() => {}),
    ]);
    return next;
  },
  "schedule:get": async () => {
    const a = await browser.alarms.get(ALARMS.ALARM);
    return a ? a.scheduledTime : null;
  },
  "sync:run": async ({ full }) => {
    await sync({ full: Boolean(full) });
    return syncStatus();
  },
  "sync:status": () => syncStatus(),
  "desktop:syncNow": () => pushToDesktopApp({ reason: "manual", throwOnError: true }),
  "desktop:status": async () => browser.storage.local.get(["desktopSyncStatus", "extensionSyncMeta"]),
  "data:list": ({ store, fromMs, toMs }) => listData(store, fromMs, toMs),
};

// ---------- cached data for UI pages ----------

const SORTS = {
  threads: (a, b) => b.lastMessageAt - a.lastMessageAt,
  events: (a, b) => a.startMs - b.startMs,
  tasks: (a, b) => Number(a.completed) - Number(b.completed) || (a.dueMs ?? Infinity) - (b.dueMs ?? Infinity),
  docs: (a, b) => Math.max(b.modifiedAt || 0, b.sharedWithMeAt || 0) - Math.max(a.modifiedAt || 0, a.sharedWithMeAt || 0),
  people: (a, b) => (a.name || a.email).localeCompare(b.name || b.email),
};

async function listData(store, fromMs, toMs) {
  if (!SORTS[store]) throw new Error(`Unknown store ${store}`);
  const rows =
    store === "events" && fromMs != null && toMs != null
      ? await db.getRange("events", "startMs", fromMs, toMs)
      : await db.getAll(store);
  return rows.sort(SORTS[store]);
}

browser.runtime.onMessage.addListener((msg) => {
  const handler = handlers[msg?.type];
  if (!handler) return undefined;
  return Promise.resolve()
    .then(() => handler(msg))
    .then((data) => ({ ok: true, data }))
    .catch(async (err) => {
      if (err instanceof ReconnectRequired) await refreshBadge();
      return { ok: false, error: err.message, reconnect: err instanceof ReconnectRequired };
    });
});
