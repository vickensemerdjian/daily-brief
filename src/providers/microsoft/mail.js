// Read-only Microsoft Graph Mail adapter.
// Pulls recent Inbox + SentItems messages and groups them by conversationId
// into the shared MailThread model.

import { graphFetch } from "../../auth/microsoft-auth.js";
import { person, recordId } from "../../model/types.js";
import { DAY } from "../../lib/util.js";

const INBOX_DAYS = 14;
const SENT_DAYS = 14;
const MAX_INBOX = 150;
const MAX_SENT = 60;

const SELECT = [
  "id",
  "conversationId",
  "subject",
  "bodyPreview",
  "from",
  "toRecipients",
  "ccRecipients",
  "receivedDateTime",
  "sentDateTime",
  "isRead",
  "inferenceClassification",
  "importance",
  "flag",
  "webLink",
].join(",");

function toPerson(recipient) {
  const addr = recipient?.emailAddress;
  return person(addr?.name || "", addr?.address || "");
}

async function fetchFolder(accountId, folder, sinceIso, max) {
  const out = [];
  const params = new URLSearchParams({
    $select: SELECT,
    $filter: `receivedDateTime ge ${sinceIso}`,
    $orderby: "receivedDateTime desc",
    $top: String(Math.min(50, max)),
  });
  let url = `/me/mailFolders/${folder}/messages?${params}`;
  while (url && out.length < max) {
    const res = await graphFetch(accountId, url);
    for (const m of res.value || []) {
      out.push({ ...m, _folder: folder });
      if (out.length >= max) break;
    }
    url = res["@odata.nextLink"] || null;
  }
  return out;
}

/** @returns {Promise<{ threads: import("../../model/types.js").MailThread[] }>} */
export async function fullSync(account) {
  const inboxSince = new Date(Date.now() - INBOX_DAYS * DAY).toISOString();
  const sentSince = new Date(Date.now() - SENT_DAYS * DAY).toISOString();

  const [inboxMsgs, sentMsgs] = await Promise.all([
    fetchFolder(account.id, "inbox", inboxSince, MAX_INBOX),
    fetchFolder(account.id, "sentitems", sentSince, MAX_SENT),
  ]);

  const me = account.email.toLowerCase();
  const byConv = new Map();

  for (const m of [...inboxMsgs, ...sentMsgs]) {
    const convId = m.conversationId || m.id;
    if (!byConv.has(convId)) byConv.set(convId, []);
    byConv.get(convId).push(m);
  }

  const threads = [];
  for (const [convId, rawMsgs] of byConv.entries()) {
    // Deduplicate by message id in case a message appears in both
    const seenIds = new Set();
    const msgs = rawMsgs
      .filter((m) => (seenIds.has(m.id) ? false : (seenIds.add(m.id), true)))
      .sort((a, b) => Date.parse(a.receivedDateTime || a.sentDateTime) - Date.parse(b.receivedDateTime || b.sentDateTime));

    if (!msgs.length) continue;

    const messages = msgs.map((m) => {
      const from = toPerson(m.from);
      const to = [...(m.toRecipients || []).map(toPerson), ...(m.ccRecipients || []).map(toPerson)];
      const at = Date.parse(m.receivedDateTime || m.sentDateTime) || Date.now();
      return {
        id: m.id,
        from,
        to,
        at,
        snippet: m.bodyPreview || "",
        fromMe: m._folder === "sentitems" || from.email === me,
        unread: m.isRead === false,
      };
    });

    const latest = messages[messages.length - 1];
    const latestRaw = msgs[msgs.length - 1];
    const participantsMap = new Map();
    for (const msg of messages) {
      for (const p of [msg.from, ...msg.to]) {
        if (p.email && p.email !== me && !participantsMap.has(p.email)) {
          participantsMap.set(p.email, p);
        }
      }
    }

    const inInbox = msgs.some((m) => m._folder === "inbox");
    const hasOther = msgs.some((m) => m._folder === "inbox" && m.inferenceClassification === "other");
    const starred = msgs.some((m) => m.flag?.flagStatus === "flagged");
    const important = msgs.some((m) => m.importance === "high");

    threads.push({
      id: recordId(account.id, convId),
      accountId: account.id,
      provider: "microsoft",
      threadId: convId,
      subject: latestRaw.subject || "(no subject)",
      snippet: latest.snippet,
      from: latest.from,
      participants: [...participantsMap.values()],
      messages,
      messageCount: messages.length,
      lastMessageAt: latest.at,
      unread: messages.some((m) => m.unread),
      inInbox,
      starred,
      important,
      lastFromMe: latest.fromMe,
      category: hasOther && !msgs.some((m) => m._folder === "inbox" && m.inferenceClassification === "focused")
        ? "updates"
        : "primary",
      labels: [
        ...(inInbox ? ["INBOX"] : []),
        ...(starred ? ["STARRED"] : []),
        ...(important ? ["IMPORTANT"] : []),
      ],
      webUrl: latestRaw.webLink || `https://outlook.office.com/mail/id/${encodeURIComponent(latestRaw.id)}`,
    });
  }

  return { threads };
}
