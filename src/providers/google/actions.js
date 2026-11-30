// Google write-back actions (Gmail archive/mark-read, Tasks complete, Calendar RSVP).
// Each action mutates the remote API and updates the local IndexedDB cache.

import { googleFetch } from "../../auth/google-auth.js";
import { getAccount } from "../../auth/token-store.js";
import * as db from "../../model/db.js";
import { recordId } from "../../model/types.js";
import { normalizeEvent } from "./calendar.js";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const TASKS = "https://tasks.googleapis.com/tasks/v1";
const GCAL = "https://www.googleapis.com/calendar/v3";

export async function archiveThread(accountId, threadId) {
  await googleFetch(accountId, `${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ removeLabelIds: ["INBOX", "UNREAD"] }),
  });
  const id = recordId(accountId, threadId);
  const cached = await db.get("threads", id);
  if (cached) await db.putMany("threads", [{ ...cached, inInbox: false, unread: false }]);
  return true;
}

export async function markThreadRead(accountId, threadId) {
  await googleFetch(accountId, `${GMAIL}/threads/${encodeURIComponent(threadId)}/modify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ removeLabelIds: ["UNREAD"] }),
  });
  const id = recordId(accountId, threadId);
  const cached = await db.get("threads", id);
  if (cached) await db.putMany("threads", [{ ...cached, unread: false }]);
  return true;
}

export async function completeTask(accountId, listId, taskId) {
  await googleFetch(
    accountId,
    `${TASKS}/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "completed" }),
    }
  );
  const id = recordId(accountId, taskId);
  const cached = await db.get("tasks", id);
  if (cached) await db.putMany("tasks", [{ ...cached, completed: true, completedAt: Date.now() }]);
  return true;
}

export async function rsvpEvent(accountId, calendarId, eventId, responseStatus) {
  const acct = await getAccount(accountId);
  const me = acct?.email?.toLowerCase();
  const base = `${GCAL}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`;
  const ev = await googleFetch(accountId, `${base}?fields=attendees`);
  const attendees = (ev.attendees || []).map((a) =>
    a.self || (me && (a.email || "").toLowerCase() === me) ? { ...a, responseStatus } : a
  );
  await googleFetch(accountId, base, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ attendees }),
  });
  const id = recordId(accountId, calendarId, eventId);
  const cached = await db.get("events", id);
  if (cached) await db.putMany("events", [{ ...cached, myResponse: responseStatus }]);
  return true;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function fmtLocalIso(dt) {
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:00`;
}

function nextDateStr(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Create a Google Calendar event and cache it in IndexedDB. */
export async function createCalendarEvent(
  accountId,
  { calendarId = "primary", title, date, time = "", allDay = true, description = "", location = "" }
) {
  const acct = await getAccount(accountId);
  if (!acct) throw new Error(`Unknown account ${accountId}`);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Denver";
  const hasTime = !allDay && /^\d{1,2}:\d{2}$/.test(time || "");

  let start;
  let end;
  if (hasTime) {
    const [y, m, d] = date.split("-").map(Number);
    const [hh, mm] = time.split(":").map(Number);
    const s = new Date(y, m - 1, d, hh, mm, 0);
    const e = new Date(s.getTime() + 30 * 60_000);
    start = { dateTime: fmtLocalIso(s), timeZone };
    end = { dateTime: fmtLocalIso(e), timeZone };
  } else {
    start = { date };
    end = { date: nextDateStr(date) };
  }

  const created = await googleFetch(accountId, `${GCAL}/calendars/${encodeURIComponent(calendarId)}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      summary: title,
      description,
      location,
      start,
      end,
      reminders: { useDefault: true },
    }),
  });

  const normalized = normalizeEvent(acct, { id: calendarId, summary: "Primary" }, created);
  await db.putMany("events", [normalized]);
  return { event: normalized, htmlLink: normalized.webUrl };
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function toBase64Utf8(str) {
  return bytesToBase64(new TextEncoder().encode(str));
}

function wrapBase64(b64, width = 76) {
  return b64.match(new RegExp(`.{1,${width}}`, "g"))?.join("\r\n") || "";
}

function toBase64UrlUtf8(str) {
  return toBase64Utf8(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Send an email (plain text + optional attachments) from `accountId` via Gmail users.messages.send.
 * Requires the `gmail.send` OAuth scope.
 */
export async function sendGmailMessage(accountId, { to, from, subject, textBody, attachments = [] }) {
  const encodedSubject = `=?UTF-8?B?${toBase64Utf8(subject || "")}?=`;
  const headers = [
    from ? `From: ${from}` : "",
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
  ].filter(Boolean);

  let mime;
  if (attachments.length) {
    const boundary = `mb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    const parts = [
      [
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(toBase64Utf8(textBody || "")),
      ].join("\r\n"),
    ];
    for (const att of attachments) {
      parts.push(
        [
          `--${boundary}`,
          `Content-Type: ${att.mimeType || "application/octet-stream"}; name="${att.filename}"`,
          `Content-Disposition: attachment; filename="${att.filename}"`,
          "Content-Transfer-Encoding: base64",
          "",
          wrapBase64(toBase64Utf8(att.content || "")),
        ].join("\r\n")
      );
    }
    mime = `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n--${boundary}--`;
  } else {
    headers.push('Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64");
    mime = `${headers.join("\r\n")}\r\n\r\n${wrapBase64(toBase64Utf8(textBody || ""))}`;
  }

  return googleFetch(accountId, `${GMAIL}/messages/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw: toBase64UrlUtf8(mime) }),
  });
}
