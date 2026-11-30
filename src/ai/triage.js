// AI email triage: batches uncached inbox threads into structured Gemini calls,
// pre-filtering Promotions/Social and caching results in IndexedDB by content hash.

import { generate } from "./gemini.js";
import * as db from "../model/db.js";
import { hashString, isAutomatedBriefThread } from "../lib/util.js";

const MAX_THREADS = 60;
const BATCH_SIZE = 60;

const TRIAGE_SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          category: { type: "STRING", enum: ["needs_reply", "vip", "fyi", "noise"] },
          urgency: { type: "INTEGER" },
          summary: { type: "STRING" },
          action: { type: "STRING" },
        },
        required: ["id", "category", "urgency", "summary"],
      },
    },
  },
  required: ["items"],
};

const SYSTEM = `You triage a user's email inbox for their morning brief.
Classify each thread into one category:
- "vip": message from an important person (known contact, direct 1:1, or starred/important) that deserves attention
- "needs_reply": a real person or actionable request waiting on the user's response or decision
- "fyi": useful updates, receipts, shipping, calendar notifications, or threads where the user already replied (lastFromMe=true)
- "noise": marketing, newsletters, bulk notifications, social alerts

Set urgency 1 (lowest) to 5 (highest).
Write a crisp 1-sentence summary (<= 18 words) of what the thread is about.
If category is "needs_reply" or "vip", include a short imperative "action" (<= 8 words, e.g. "Reply to Sarah with availability").
Return one entry per input thread using the exact "id" provided.`;

export function threadHash(t, replied = t.lastFromMe) {
  return hashString(
    ["v2", t.lastMessageAt, t.messageCount, t.unread, Boolean(replied), t.starred, t.important, t.category, t.subject, t.snippet].join("|")
  );
}

function isRepliedByMe(t, myEmails) {
  if (t.lastFromMe) return true;
  const lastEmail = (t.from?.email || t.messages?.at(-1)?.from?.email || "").toLowerCase();
  return Boolean(lastEmail && myEmails?.has(lastEmail));
}

function heuristicTriage(t, replied = t.lastFromMe) {
  if (["promotions", "social"].includes(t.category) && !t.starred) {
    return { category: "noise", urgency: 1, summary: t.snippet.slice(0, 120) || t.subject, action: "" };
  }
  if (!replied && (t.important || t.starred) && t.unread) {
    return { category: "needs_reply", urgency: 3, summary: t.snippet.slice(0, 120) || t.subject, action: "" };
  }
  return { category: "fyi", urgency: 2, summary: t.snippet.slice(0, 120) || t.subject, action: "" };
}

function toPromptItem(t, contactEmails, replied) {
  return {
    id: t.id,
    from: t.from?.name ? `${t.from.name} <${t.from.email}>` : t.from?.email || "unknown",
    knownContact: contactEmails.has(t.from?.email),
    subject: t.subject.slice(0, 140),
    snippet: t.snippet.slice(0, 220),
    unread: t.unread,
    starred: t.starred,
    important: t.important,
    lastFromMe: replied,
    messageCount: t.messageCount,
    gmailCategory: t.category,
  };
}

/**
 * Triage current inbox threads.
 * Returns { results: Map<threadId, triageRecord>, aiError: string|null, stats: { total, cached, prefiltered, aiCalls } }.
 */
export async function triageInbox({ sinceMs, myEmails = new Set() } = {}) {
  const allThreads = await db.getAll("threads");
  const inbox = allThreads
    .filter((t) => !isAutomatedBriefThread(t) && t.inInbox && (!sinceMs || t.lastMessageAt >= sinceMs || t.unread || t.starred))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .slice(0, MAX_THREADS);

  const cachedRows = await db.getAll("triage");
  const cacheById = new Map(cachedRows.map((r) => [r.id, r]));
  const people = await db.getAll("people");
  const contactEmails = new Set(people.map((p) => p.email));

  const results = new Map();
  const toSave = [];
  const needAi = [];
  let cachedCount = 0;
  let prefilteredCount = 0;

  for (const t of inbox) {
    const replied = isRepliedByMe(t, myEmails);
    const hash = threadHash(t, replied);
    const hit = cacheById.get(t.id);
    if (hit && hit.hash === hash) {
      results.set(t.id, hit);
      cachedCount++;
      continue;
    }
    if (["promotions", "social"].includes(t.category) && !t.starred) {
      const rec = { id: t.id, hash, ...heuristicTriage(t, replied), updatedAt: Date.now() };
      results.set(t.id, rec);
      toSave.push(rec);
      prefilteredCount++;
      continue;
    }
    needAi.push({ thread: t, hash, replied });
  }

  let aiCalls = 0;
  let aiError = null;

  for (let i = 0; i < needAi.length; i += BATCH_SIZE) {
    const batch = needAi.slice(i, i + BATCH_SIZE);
    const payload = batch.map(({ thread, replied }) => toPromptItem(thread, contactEmails, replied));
    try {
      aiCalls++;
      const res = await generate({
        system: SYSTEM,
        prompt: JSON.stringify(payload),
        schema: TRIAGE_SCHEMA,
        temperature: 0.1,
      });
      const byId = new Map((res.items || []).map((x) => [x.id, x]));
      for (const { thread, hash, replied } of batch) {
        const ai = byId.get(thread.id) || heuristicTriage(thread, replied);
        const category = replied && (ai.category === "needs_reply" || ai.category === "vip") ? "fyi" : ai.category;
        const rec = {
          id: thread.id,
          hash,
          category,
          urgency: Math.min(5, Math.max(1, Number(ai.urgency) || 2)),
          summary: ai.summary || thread.snippet.slice(0, 120) || thread.subject,
          action: replied ? "" : ai.action || "",
          updatedAt: Date.now(),
        };
        results.set(thread.id, rec);
        toSave.push(rec);
      }
    } catch (err) {
      aiError = err.message;
      for (let j = i; j < needAi.length; j++) {
        const { thread, replied } = needAi[j];
        results.set(thread.id, { id: thread.id, hash: "", ...heuristicTriage(thread, replied), fallback: true });
      }
      break; // don't hammer Gemini on remaining batches after an error/429
    }
  }

  if (toSave.length) await db.putMany("triage", toSave);

  return {
    inbox,
    results,
    aiError,
    stats: { total: inbox.length, cached: cachedCount, prefiltered: prefilteredCount, aiCalls },
  };
}
