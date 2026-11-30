// Meeting prep & "slipped through the cracks" detection.
// Cross-references today's meeting attendees against the last 14 days of threads,
// Drive docs, and past events, then summarizes in one batched Gemini call.

import { generate } from "./gemini.js";
import { DAY, isAutomatedBriefThread, startOfDay } from "../lib/util.js";

const SLIPPED_DAYS = 2;

const PREP_SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          summary: { type: "STRING" },
        },
        required: ["id", "summary"],
      },
    },
  },
  required: ["items"],
};

const SYSTEM = `You write brief "what you're walking into" prep notes for today's meetings.
For each meeting, write 1 to 2 crisp sentences (<= 30 words) synthesizing the recent emails, shared docs, and last meeting with those attendees.
Ground every fact in the provided context; never invent details. Copy each meeting's exact "id".`;

function fallbackSummary({ threads, docs, lastMet }) {
  const parts = [];
  if (lastMet) {
    const d = new Date(lastMet.startMs).toLocaleDateString([], { month: "short", day: "numeric" });
    parts.push(`Last met ${d} (${lastMet.title})`);
  }
  if (threads.length) parts.push(`${threads.length} recent email${threads.length > 1 ? "s" : ""} (${threads[0].subject})`);
  if (docs.length) parts.push(`${docs.length} shared doc${docs.length > 1 ? "s" : ""} (${docs[0].title})`);
  return parts.join(". ") + (parts.length ? "." : "");
}

function docEmails(d) {
  const out = [];
  if (d.sharedBy?.email) out.push(d.sharedBy.email);
  if (d.lastModifiedBy?.email) out.push(d.lastModifiedBy.email);
  for (const o of d.owners || []) if (o?.email) out.push(o.email);
  return out;
}

function threadEmails(t) {
  const out = [];
  if (t.from?.email) out.push(t.from.email);
  for (const p of t.participants || []) if (p?.email) out.push(p.email);
  return out;
}

export async function prepareMeetings(timeline, { threads, docs, allEvents, skipAi = false, now = new Date() }) {
  const realThreads = (threads || []).filter((t) => !isAutomatedBriefThread(t));
  const dayStart = startOfDay(now).getTime();
  const pastEvents = allEvents
    .filter((e) => e.endMs < dayStart && e.myResponse !== "declined")
    .sort((a, b) => b.startMs - a.startMs);

  const contexts = [];

  for (const ev of timeline) {
    const attendeeEmails = new Set((ev.attendees || []).filter((a) => !a.self && a.email).map((a) => a.email));
    if (!attendeeEmails.size) continue;

    const matchedThreads = realThreads
      .filter((t) => threadEmails(t).some((em) => attendeeEmails.has(em)))
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
      .slice(0, 4);

    const matchedDocs = docs
      .filter((d) => docEmails(d).some((em) => attendeeEmails.has(em)))
      .sort((a, b) => (b.modifiedAt || 0) - (a.modifiedAt || 0))
      .slice(0, 3);

    const lastMet = pastEvents.find((pe) =>
      (pe.attendees || []).some((a) => !a.self && attendeeEmails.has(a.email))
    );

    if (!matchedThreads.length && !matchedDocs.length && !lastMet) continue;

    const ctx = {
      ev,
      threads: matchedThreads.map((t) => ({ id: t.id, subject: t.subject, snippet: t.snippet, webUrl: t.webUrl, at: t.lastMessageAt })),
      docs: matchedDocs.map((d) => ({ id: d.id, title: d.title, kind: d.kind, webUrl: d.webUrl })),
      lastMet: lastMet ? { title: lastMet.title, startMs: lastMet.startMs } : null,
    };
    contexts.push(ctx);
  }

  if (!contexts.length) return timeline;

  const summaryById = new Map();
  if (!skipAi) {
    try {
      const promptPayload = contexts.map((c) => ({
        id: c.ev.id,
        title: c.ev.title,
        attendees: (c.ev.attendees || []).filter((a) => !a.self).map((a) => a.name || a.email).slice(0, 8),
        lastMet: c.lastMet
          ? `${c.lastMet.title} on ${new Date(c.lastMet.startMs).toLocaleDateString([], { month: "short", day: "numeric" })}`
          : null,
        recentEmails: c.threads.map((t) => `${t.subject}: ${t.snippet.slice(0, 140)}`),
        sharedDocs: c.docs.map((d) => d.title),
      }));
      const res = await generate({
        system: SYSTEM,
        prompt: JSON.stringify(promptPayload),
        schema: PREP_SCHEMA,
        temperature: 0.2,
      });
      for (const item of res.items || []) summaryById.set(item.id, item.summary);
    } catch {
      // Fall back to deterministic summary below
    }
  }

  const byEventId = new Map();
  for (const c of contexts) {
    byEventId.set(c.ev.id, {
      summary: summaryById.get(c.ev.id) || fallbackSummary(c),
      threads: c.threads,
      docs: c.docs,
      lastMet: c.lastMet,
    });
  }

  return timeline.map((ev) => (byEventId.has(ev.id) ? { ...ev, prep: byEventId.get(ev.id) } : ev));
}

export function findSlipped(threads, now = Date.now(), myEmails = new Set()) {
  const cutoff = now - SLIPPED_DAYS * DAY;
  const realThreads = (threads || []).filter((t) => !isAutomatedBriefThread(t));
  const isNoise = (t) => ["promotions", "social"].includes(t.category);
  const fromMe = (t) =>
    t.lastFromMe || myEmails.has((t.from?.email || t.messages?.at(-1)?.from?.email || "").toLowerCase());

  const unanswered = realThreads
    .filter((t) => t.inInbox && !fromMe(t) && !isNoise(t) && t.lastMessageAt < cutoff)
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .slice(0, 8)
    .map((t) => ({
      id: t.id,
      accountId: t.accountId,
      isOutlook: Boolean(t.isOutlook || t.provider === "microsoft"),
      subject: t.subject,
      from: t.from,
      lastMessageAt: t.lastMessageAt,
      daysAgo: Math.floor((now - t.lastMessageAt) / DAY),
      webUrl: t.webUrl,
    }));

  const waitingOnReply = realThreads
    .filter((t) => fromMe(t) && !isNoise(t) && t.lastMessageAt < cutoff)
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .slice(0, 8)
    .map((t) => ({
      id: t.id,
      accountId: t.accountId,
      isOutlook: Boolean(t.isOutlook || t.provider === "microsoft"),
      subject: t.subject,
      to: t.participants?.[0] || t.from,
      lastMessageAt: t.lastMessageAt,
      daysAgo: Math.floor((now - t.lastMessageAt) / DAY),
      webUrl: t.webUrl,
    }));

  return { unanswered, waitingOnReply };
}
