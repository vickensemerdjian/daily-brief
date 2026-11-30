// Military / Det 105 suspense extraction from Gmail threads and Calendar sync.
// Scans Det 105 / military suspense emails, extracts concrete deadlines with Gemini
// (cached by thread content hash in storage.local), and adds them to Google Calendar.

import { generate } from "./gemini.js";
import { searchThreads, fetchThreadText } from "../providers/google/gmail.js";
import { createCalendarEvent } from "../providers/google/actions.js";
import { hashString, isAutomatedBriefThread, mapLimit, startOfDay, DAY } from "../lib/util.js";

const DET105_RE = /\bdet\s*105\b|det105|afrotc|suspense|\bopord\b|\bfrago\b/i;
const GMAIL_QUERY = '(det105 OR "det 105" OR suspense) -subject:"Morning Brief" newer_than:30d';
const MAX_UNCACHED_FETCH = 8;
const MAX_CANDIDATE_AGE_DAYS = 21;
const SEARCH_COOLDOWN_MS = 30 * 60_000;

const SUSPENSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    suspenses: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          threadId: { type: "STRING" },
          title: { type: "STRING" },
          dueDate: { type: "STRING" },
          dueTime: { type: "STRING" },
          allDay: { type: "BOOLEAN" },
          details: { type: "STRING" },
          urgency: { type: "STRING", enum: ["high", "medium", "low"] },
        },
        required: ["threadId", "title", "dueDate", "allDay", "details", "urgency"],
      },
    },
  },
  required: ["suspenses"],
};

const SYSTEM = `You extract military / AFROTC Det 105 "suspenses" (deadlines, required submissions, mandatory actions, or scheduled milestones) from emails.
Rules:
- Extract ONLY concrete suspenses/deadlines that have a specific due date (e.g., "due 18 Nov", "suspense 1700 Friday", "submit by 11/20").
- Check messages in the thread chronologically. If the user has ALREADY replied (messages tagged [SENT BY USER] or lastFromMe: true) to answer, confirm, or complete the request, do NOT extract that suspense unless another separate unanswered deadline remains.
- Ignore general announcements or newsletters that have no actionable deadline.
- Format "dueDate" strictly as YYYY-MM-DD, resolving any relative dates (like "this Friday", "tomorrow", "NLT 18 Nov") using the provided "today" date.
- If a specific time is mentioned (e.g. "1700", "5:00 PM", "2359"), set "dueTime" as 24-hour "HH:MM" and "allDay": false. Otherwise set "dueTime": "" and "allDay": true.
- Write a crisp "title" (<= 8 words, e.g. "Submit Form 48 PT Waiver") and a 1-sentence "details" explaining what is required and how/where to submit.
- Copy the exact "threadId" from the input email.`;

function isDet105Thread(t, digestEmail = "") {
  if (isAutomatedBriefThread(t, { digestEmail })) return false;
  const hay = [
    t.subject,
    t.snippet,
    t.from?.name,
    t.from?.email,
    ...(t.participants || []).flatMap((p) => [p.name, p.email]),
  ]
    .filter(Boolean)
    .join(" ");
  return DET105_RE.test(hay);
}

function isRepliedByMe(t, myEmails) {
  if (t.lastFromMe) return true;
  const lastEmail = (t.from?.email || t.messages?.at(-1)?.from?.email || "").toLowerCase();
  return Boolean(lastEmail && myEmails.has(lastEmail));
}

function threadContentHash(t, replied) {
  return hashString(["v2", t.lastMessageAt, t.messageCount, Boolean(replied), t.subject, t.snippet].join("|"));
}

function parseDueMs(dueDate, dueTime) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate || "")) return 0;
  const [y, m, d] = dueDate.split("-").map(Number);
  if (/^\d{1,2}:\d{2}$/.test(dueTime || "")) {
    const [hh, mm] = dueTime.split(":").map(Number);
    return new Date(y, m - 1, d, hh, mm, 0).getTime();
  }
  return new Date(y, m - 1, d, 23, 59, 0).getTime();
}

function normTitle(s = "") {
  return s
    .toLowerCase()
    .replace(/\[det\s*105\]/gi, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function sameLocalDay(ms, dueDate) {
  if (!ms || !dueDate) return false;
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}` === dueDate;
}

function findMatchingCalendarEvent(item, allEvents) {
  const target = normTitle(item.title);
  if (!target) return null;
  for (const ev of allEvents) {
    if (!sameLocalDay(ev.startMs, item.dueDate)) continue;
    const evTitle = normTitle(ev.title);
    if (evTitle === target || evTitle.includes(target) || target.includes(evTitle)) {
      return ev;
    }
  }
  return null;
}

/**
 * Extract upcoming Det 105 / military suspenses from email threads.
 * Returns { suspenses: Array, aiError: string|null }.
 */
export async function extractSuspenses({ allThreads = [], allEvents = [], accounts = [], skipAi = false, now = new Date(), digestEmail = "" }) {
  const googleAccounts = accounts.filter((a) => a.provider === "google" && !a.needsReconnect);
  const myEmails = new Set(accounts.map((a) => a.email?.toLowerCase()).filter(Boolean));
  const byId = new Map(allThreads.filter((t) => !isAutomatedBriefThread(t, { digestEmail })).map((t) => [t.id, t]));

  const { suspenseCache = {}, addedSuspenses = {}, suspenseSearchAt = 0, suspenseExtraThreads = [] } =
    await browser.storage.local.get(["suspenseCache", "addedSuspenses", "suspenseSearchAt", "suspenseExtraThreads"]);

  const cleanExtra = suspenseExtraThreads.filter((t) => !isAutomatedBriefThread(t, { digestEmail }));
  let storageDirty = cleanExtra.length !== suspenseExtraThreads.length;
  for (const t of cleanExtra) {
    if (!byId.has(t.id)) byId.set(t.id, t);
  }

  let nextExtra = cleanExtra;
  let searchedNow = false;
  if (!skipAi && googleAccounts.length && Date.now() - suspenseSearchAt > SEARCH_COOLDOWN_MS) {
    const knownIds = new Set(byId.keys());
    const safeDigest = /^[^\s"']+@[^\s"']+$/.test(digestEmail) ? digestEmail : "";
    const query = safeDigest ? `${GMAIL_QUERY} -to:${safeDigest}` : GMAIL_QUERY;
    const searched = await Promise.all(
      googleAccounts.map((acct) => searchThreads(acct, query, 15, knownIds).catch(() => []))
    );
    nextExtra = [...cleanExtra];
    for (const list of searched) {
      for (const t of list) {
        if (isAutomatedBriefThread(t, { digestEmail })) continue;
        if (!byId.has(t.id)) {
          byId.set(t.id, t);
          nextExtra.push(t);
        }
      }
    }
    searchedNow = true;
  }

  const nextCache = { ...suspenseCache };
  for (const t of [...allThreads, ...suspenseExtraThreads]) {
    if (isAutomatedBriefThread(t, { digestEmail }) && nextCache[t.id]) {
      delete nextCache[t.id];
      storageDirty = true;
    }
  }
  if (searchedNow || storageDirty) {
    await browser.storage.local.set({
      ...(searchedNow ? { suspenseSearchAt: Date.now() } : {}),
      suspenseExtraThreads: nextExtra.slice(0, 30),
      suspenseCache: nextCache,
    });
  }

  const ageCutoff = now.getTime() - MAX_CANDIDATE_AGE_DAYS * DAY;
  const candidates = [...byId.values()]
    .filter((t) => t.lastMessageAt >= ageCutoff && isDet105Thread(t, digestEmail))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);

  const extractedByThread = new Map();
  const needAi = [];

  for (const t of candidates) {
    const replied = isRepliedByMe(t, myEmails);
    const hash = threadContentHash(t, replied);
    const hit = suspenseCache[t.id];
    if (hit && hit.hash === hash) {
      extractedByThread.set(t.id, hit.items || []);
    } else if (!skipAi && needAi.length < MAX_UNCACHED_FETCH) {
      needAi.push({ thread: t, hash, replied });
    }
  }

  let aiError = null;
  if (needAi.length) {
    const bodies = await mapLimit(needAi, 4, async ({ thread }) => {
      if (thread.provider === "google" && thread.threadId) {
        try {
          return await fetchThreadText(thread.accountId, thread.threadId, 3500, myEmails);
        } catch {
          return thread.snippet || "";
        }
      }
      return thread.snippet || "";
    });

    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const payload = {
      today: todayStr,
      emails: needAi.map(({ thread, replied }, idx) => ({
        threadId: thread.id,
        from: thread.from?.name ? `${thread.from.name} <${thread.from.email}>` : thread.from?.email || "",
        subject: thread.subject,
        date: new Date(thread.lastMessageAt).toISOString().slice(0, 10),
        lastFromMe: replied,
        body: bodies[idx],
      })),
    };

    try {
      const res = await generate({
        system: SYSTEM,
        prompt: JSON.stringify(payload),
        schema: SUSPENSE_SCHEMA,
        temperature: 0.1,
      });
      const grouped = new Map();
      for (const s of res.suspenses || []) {
        if (!s.threadId || !/^\d{4}-\d{2}-\d{2}$/.test(s.dueDate || "")) continue;
        const arr = grouped.get(s.threadId) || [];
        arr.push(s);
        grouped.set(s.threadId, arr);
      }
      for (const { thread, hash } of needAi) {
        const items = grouped.get(thread.id) || [];
        extractedByThread.set(thread.id, items);
        nextCache[thread.id] = { hash, items, updatedAt: Date.now() };
      }
      await browser.storage.local.set({ suspenseCache: nextCache });
    } catch (err) {
      aiError = err.message;
    }
  }

  const cutoffMs = startOfDay(now).getTime() - DAY;
  const deduped = new Map();

  for (const t of candidates) {
    const items = extractedByThread.get(t.id) || [];
    for (const item of items) {
      const dueMs = parseDueMs(item.dueDate, item.dueTime);
      if (!dueMs || dueMs < cutoffMs) continue;
      const id = `suspense:${hashString(`${t.id}|${normTitle(item.title)}|${item.dueDate}`)}`;
      if (deduped.has(id)) continue;

      const added = addedSuspenses[id];
      const existingEv = added ? null : findMatchingCalendarEvent(item, allEvents);

      deduped.set(id, {
        id,
        title: item.title.trim(),
        dueDate: item.dueDate,
        dueTime: item.allDay ? "" : item.dueTime || "",
        allDay: Boolean(item.allDay || !item.dueTime),
        dueMs,
        details: item.details || "",
        urgency: item.urgency || "medium",
        threadId: t.id,
        subject: t.subject,
        webUrl: t.webUrl,
        accountId: t.accountId,
        onCalendar: Boolean(added || existingEv),
        calendarUrl: added?.htmlLink || existingEv?.webUrl || null,
      });
    }
  }

  const suspenses = [...deduped.values()].sort(
    (a, b) => a.dueMs - b.dueMs || a.title.localeCompare(b.title)
  );
  return { suspenses, aiError };
}

/** Add a single suspense item to Google Calendar and persist its added state. */
export async function addSuspenseToCalendar(suspense, accounts = []) {
  const targetAccountId =
    suspense.accountId && String(suspense.accountId).startsWith("google:")
      ? suspense.accountId
      : accounts.find((a) => a.provider === "google" && !a.needsReconnect)?.id;
  if (!targetAccountId) throw new Error("No connected Google account available to create calendar events.");

  const calTitle = /\bdet\s*105\b|det105/i.test(suspense.title)
    ? suspense.title
    : `[Det 105] ${suspense.title}`;
  const description = [
    suspense.details,
    suspense.subject ? `Source email: ${suspense.subject}` : "",
    suspense.webUrl ? `Thread: ${suspense.webUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const { event, htmlLink } = await createCalendarEvent(targetAccountId, {
    title: calTitle,
    date: suspense.dueDate,
    time: suspense.dueTime || "",
    allDay: Boolean(suspense.allDay || !suspense.dueTime),
    description,
  });

  const { addedSuspenses = {} } = await browser.storage.local.get("addedSuspenses");
  addedSuspenses[suspense.id] = {
    eventId: event.eventId,
    accountId: targetAccountId,
    htmlLink,
    addedAt: Date.now(),
  };
  await browser.storage.local.set({ addedSuspenses });
  return { event, htmlLink };
}

/** Auto-add any suspenses not yet on the calendar. Returns updated suspenses array and newly created events. */
export async function autoAddSuspensesToCalendar(suspenses, accounts = []) {
  const createdEvents = [];
  const updated = [];
  for (const s of suspenses) {
    if (s.onCalendar) {
      updated.push(s);
      continue;
    }
    try {
      const { event, htmlLink } = await addSuspenseToCalendar(s, accounts);
      createdEvents.push(event);
      updated.push({ ...s, onCalendar: true, calendarUrl: htmlLink });
    } catch {
      updated.push(s);
    }
  }
  return { suspenses: updated, createdEvents };
}
