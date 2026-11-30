// Gmail adapter: full sync of a recent window + delta sync via users.history.
//
// Full sync: inbox threads from the last INBOX_DAYS plus sent threads from the last
// SENT_DAYS (needed later for "waiting on a reply"). Delta: history.list from the stored
// historyId, then re-fetch only the touched threads. If the historyId is too old
// (404) or too much changed, fall back to a full sync.

import { googleFetch } from "../../auth/google-auth.js";
import { person, recordId } from "../../model/types.js";
import { mapLimit, decodeEntities, parseAddressList, stripHtml, DAY } from "../../lib/util.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const INBOX_DAYS = 14;
const SENT_DAYS = 14;
const MAX_INBOX = 150;
const MAX_SENT = 60;
const PRUNE_DAYS = 30; // drop non-inbox threads older than this
const MAX_DELTA_THREADS = 300; // more changes than this => just do a full sync
const CONCURRENCY = 6; // threads.get = 10 quota units; Gmail allows 250 units/user/sec

const CATEGORY = {
  CATEGORY_PERSONAL: "primary",
  CATEGORY_PROMOTIONS: "promotions",
  CATEGORY_SOCIAL: "social",
  CATEGORY_UPDATES: "updates",
  CATEGORY_FORUMS: "forums",
};

const THREAD_FIELDS = "id,historyId,messages(id,labelIds,snippet,internalDate,payload/headers)";

async function listThreadIds(account, q, max) {
  const ids = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ q, maxResults: String(Math.min(100, max - ids.length)) });
    if (pageToken) params.set("pageToken", pageToken);
    const r = await googleFetch(account.id, `${API}/threads?${params}`);
    for (const t of r.threads || []) ids.push(t.id);
    pageToken = r.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids;
}

async function getOutlookLabelIds(account) {
  try {
    const r = await googleFetch(account.id, `${API}/labels`);
    return (r.labels || [])
      .filter((l) => /^outlook(\/|$)/i.test(l.name || ""))
      .map((l) => l.id);
  } catch {
    return [];
  }
}

/** Returns the raw thread, or null if it no longer exists. */
async function fetchThread(account, threadId) {
  const params = new URLSearchParams({ format: "metadata", fields: THREAD_FIELDS });
  for (const h of ["From", "To", "Cc", "Subject", "Date", "Delivered-To", "X-Original-To"]) {
    params.append("metadataHeaders", h);
  }
  try {
    return await googleFetch(account.id, `${API}/threads/${threadId}?${params}`);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

function header(msg, name) {
  const h = msg.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/** @returns {import("../../model/types.js").MailThread} */
export function normalizeThread(account, raw, outlookLabelIds = []) {
  const me = account.email.toLowerCase();
  const msgs = (raw.messages || []).slice().sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  const labels = new Set(msgs.flatMap((m) => m.labelIds || []));
  const hasOutlookLabel = outlookLabelIds.some((id) => labels.has(id));
  const hasOutlookPlus = msgs.some((m) =>
    ["To", "Cc", "Delivered-To", "X-Original-To"].some((h) => /\+outlook@/i.test(header(m, h)))
  );
  const isOutlook = hasOutlookLabel || hasOutlookPlus;

  const messages = msgs.map((m) => {
    const from = parseAddressList(header(m, "From"))[0] || person("", "");
    const to = [...parseAddressList(header(m, "To")), ...parseAddressList(header(m, "Cc"))];
    const ids = m.labelIds || [];
    return {
      id: m.id,
      from: person(from.name, from.email),
      to: to.map((a) => person(a.name, a.email)),
      at: Number(m.internalDate),
      snippet: decodeEntities(m.snippet || ""),
      fromMe: ids.includes("SENT") || from.email === me,
      unread: ids.includes("UNREAD"),
    };
  });

  const last = messages[messages.length - 1] || { from: person("", ""), at: 0, snippet: "", fromMe: false };
  const seen = new Map();
  for (const m of messages) {
    for (const p of [m.from, ...m.to]) {
      if (p.email && p.email !== me && !seen.has(p.email)) seen.set(p.email, p);
      else if (p.email && seen.has(p.email) && !seen.get(p.email).name && p.name) seen.set(p.email, p);
    }
  }

  const categoryLabel = [...labels].find((l) => CATEGORY[l]);
  const subject = (msgs[0] && header(msgs[0], "Subject")) || "(no subject)";

  return {
    id: recordId(account.id, raw.id),
    accountId: account.id,
    provider: isOutlook ? "microsoft" : "google",
    isOutlook,
    threadId: raw.id,
    subject,
    snippet: last.snippet,
    from: last.from,
    participants: [...seen.values()],
    messages,
    messageCount: messages.length,
    lastMessageAt: last.at,
    unread: labels.has("UNREAD"),
    inInbox: labels.has("INBOX") || isOutlook,
    starred: labels.has("STARRED"),
    important: labels.has("IMPORTANT"),
    lastFromMe: last.fromMe,
    category: isOutlook ? "primary" : categoryLabel ? CATEGORY[categoryLabel] : "primary",
    labels: [...labels],
    webUrl: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account.email)}#all/${raw.id}`,
  };
}

async function fetchAndNormalize(account, threadIds) {
  const outlookLabelIds = await getOutlookLabelIds(account);
  const raws = await mapLimit(threadIds, CONCURRENCY, (id) => fetchThread(account, id));
  const found = [];
  const gone = [];
  raws.forEach((raw, i) => {
    if (raw && raw.messages?.length) found.push(normalizeThread(account, raw, outlookLabelIds));
    else gone.push(recordId(account.id, threadIds[i]));
  });
  return { found, gone };
}

/**
 * Full sync. Returns { threads, historyId }.
 * historyId is read *before* listing so nothing that changes mid-sync is missed.
 */
export async function fullSync(account) {
  const { historyId } = await googleFetch(account.id, `${API}/profile`);
  const [inbox, sent, outlook] = await Promise.all([
    listThreadIds(account, `in:inbox newer_than:${INBOX_DAYS}d`, MAX_INBOX),
    listThreadIds(account, `in:sent newer_than:${SENT_DAYS}d`, MAX_SENT),
    listThreadIds(account, `label:outlook newer_than:${INBOX_DAYS}d`, MAX_INBOX).catch(() => []),
  ]);
  const ids = [...new Set([...inbox, ...sent, ...outlook])];
  const { found } = await fetchAndNormalize(account, ids);
  return { threads: found, historyId };
}

/**
 * Delta sync from `startHistoryId`. Returns { upserts, deletes, historyId }
 * or { needsFull: true } if the cursor is stale.
 */
export async function deltaSync(account, startHistoryId) {
  const touched = new Set();
  let pageToken;
  let historyId = startHistoryId;
  try {
    do {
      const params = new URLSearchParams({ startHistoryId, maxResults: "500" });
      for (const t of ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"]) params.append("historyTypes", t);
      if (pageToken) params.set("pageToken", pageToken);
      const r = await googleFetch(account.id, `${API}/history?${params}`);
      for (const h of r.history || []) {
        for (const m of h.messages || []) touched.add(m.threadId);
        for (const key of ["messagesAdded", "messagesDeleted", "labelsAdded", "labelsRemoved"]) {
          for (const x of h[key] || []) if (x.message?.threadId) touched.add(x.message.threadId);
        }
      }
      historyId = r.historyId || historyId;
      pageToken = r.nextPageToken;
      if (touched.size > MAX_DELTA_THREADS) return { needsFull: true };
    } while (pageToken);
  } catch (err) {
    if (err.status === 404) return { needsFull: true }; // historyId expired (~1 week)
    throw err;
  }

  const { found, gone } = await fetchAndNormalize(account, [...touched]);
  return { upserts: found, deletes: gone, historyId };
}

/** Ids of cached threads that have aged out of the window and left the inbox. */
export function pruneIds(threads, now = Date.now()) {
  const cutoff = now - PRUNE_DAYS * DAY;
  return threads.filter((t) => !t.inInbox && t.lastMessageAt < cutoff).map((t) => t.id);
}

/** Search Gmail for threads matching query `q` and return normalized MailThread[], skipping known IDs. */
export async function searchThreads(account, q, max = 15, knownRecordIds = null) {
  const ids = await listThreadIds(account, q, max);
  const missing = knownRecordIds
    ? ids.filter((id) => !knownRecordIds.has(recordId(account.id, id)))
    : ids;
  if (!missing.length) return [];
  const { found } = await fetchAndNormalize(account, missing);
  return found;
}

function decodeBase64Url(data = "") {
  try {
    const b64 = data.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

function extractBodyFromPayload(payload) {
  if (!payload) return "";
  const plain = [];
  const html = [];
  const walk = (part) => {
    if (!part) return;
    if (part.mimeType === "text/plain" && part.body?.data) plain.push(decodeBase64Url(part.body.data));
    else if (part.mimeType === "text/html" && part.body?.data) html.push(stripHtml(decodeBase64Url(part.body.data)));
    for (const child of part.parts || []) walk(child);
  };
  walk(payload);
  return (plain.join("\n").trim() || html.join("\n").trim()).replace(/\n{3,}/g, "\n\n");
}

/** Fetch the plain-text body of a thread (all messages, truncated to maxChars). */
export async function fetchThreadText(accountId, threadId, maxChars = 3500, myEmails = null) {
  const raw = await googleFetch(accountId, `${API}/threads/${encodeURIComponent(threadId)}?format=full`);
  const parts = (raw.messages || [])
    .slice()
    .sort((a, b) => Number(a.internalDate) - Number(b.internalDate))
    .map((m) => {
      const date = new Date(Number(m.internalDate)).toISOString().slice(0, 10);
      const from = header(m, "From");
      const fromEmail = (parseAddressList(from)[0]?.email || "").toLowerCase();
      const fromMe = (m.labelIds || []).includes("SENT") || (myEmails && myEmails.has(fromEmail));
      const body = extractBodyFromPayload(m.payload) || decodeEntities(m.snippet || "");
      return `[${fromMe ? "SENT BY USER | " : ""}${date} | ${from}]\n${body}`;
    });
  return parts.join("\n---\n").slice(0, maxChars);
}
