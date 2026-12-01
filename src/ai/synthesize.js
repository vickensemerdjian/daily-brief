// Brief synthesis: combines today's calendar, open tasks, and triaged inbox
// into a single Gemini call for the "shape of the day" and top 3-5 priorities.

import { generate } from "./llm.js";
import { triageInbox } from "./triage.js";
import { prepareMeetings, findSlipped } from "./meeting-prep.js";
import { prepareCanvasContext, fallbackCanvasFocus } from "./canvas-focus.js";
import { extractSuspenses, autoAddSuspensesToCalendar } from "./suspenses.js";
import { readPinnedDoc } from "../providers/google/drive.js";
import { getSettings } from "../lib/settings.js";
import * as db from "../model/db.js";
import { DAY, startOfDay, hashString, isCalendarVisible } from "../lib/util.js";
import { todayKey } from "../background/scheduler.js";
import { publicView } from "../auth/token-store.js";

const SYNTH_SCHEMA = {
  type: "OBJECT",
  properties: {
    shapeOfDay: { type: "STRING" },
    priorities: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          title: { type: "STRING" },
          reason: { type: "STRING" },
          urgency: { type: "STRING", enum: ["high", "medium", "low"] },
          sourceType: { type: "STRING", enum: ["mail", "event", "task", "doc", "canvas", "suspense", "none"] },
          sourceId: { type: "STRING" },
        },
        required: ["title", "reason", "urgency", "sourceType"],
      },
    },
    canvasFocus: {
      type: "OBJECT",
      properties: {
        summary: { type: "STRING" },
        focusItems: {
          type: "ARRAY",
          items: {
            type: "OBJECT",
            properties: {
              assignmentId: { type: "STRING" },
              reason: { type: "STRING" },
              impactLabel: { type: "STRING" },
            },
            required: ["assignmentId", "reason"],
          },
        },
      },
    },
    sectionSummaries: {
      type: "OBJECT",
      properties: {
        inbox: { type: "STRING" },
        schedule: { type: "STRING" },
        tasks: { type: "STRING" },
      },
    },
  },
  required: ["shapeOfDay", "priorities"],
};

const SYSTEM = `You write a calm, concise morning brief (in the style of Dia) from the user's calendar, inbox, tasks, and Canvas coursework.
1. "shapeOfDay": 1 to 2 crisp sentences summarizing today's schedule load, key meetings/conflicts/RSVPs, and what needs attention in email/tasks/coursework. Be warm, direct, and grounded in the actual data—never invent events or emails, and never pad or narrate process.
2. "priorities": 2 to 3 concrete, high-leverage priorities for today (strictly at most 3). Order from most urgent/time-sensitive to least. High-stakes Canvas assignments or exams can be included here.
   - "title": rewrite in natural, user-facing imperative phrasing (<= 10 words; never copy verbatim raw email subject lines).
   - "reason": 1 to 2 informative sentences (18–30 words) explaining why this matters today, key people involved, or timing/context (including grade weight if Canvas).
   - "sourceType" and "sourceId": copy the exact "id" of the matching email, event, task, or Canvas assignment when applicable, or "none" if general.
3. "sectionSummaries": 1 to 2 informative sentences (20–32 words) each for "inbox", "schedule", and "tasks" highlighting key themes, people, or deadlines in that section today.
4. "canvasFocus" (only when "canvas" data is provided):
   - "summary": 1 to 2 sentences highlighting which coursework deserves focus today based on syllabus grading weights, current course scores, and deadlines.
   - "focusItems": 3 to 5 highest-impact assignments to focus on (ordered by grade impact × urgency). Copy exact "assignmentId", write a concise 1-sentence "reason" citing how much it counts toward the grade/syllabus, and a short "impactLabel" (e.g. "~15% of grade" or "25% Midterm group").`;

function dedupeEvents(rows) {
  const merged = new Map();
  for (const e of rows) {
    const key = `${e.iCalUID}|${e.startMs}`;
    if (merged.has(key)) {
      const cur = merged.get(key);
      if (!cur.accounts.includes(e.accountId)) cur.accounts.push(e.accountId);
    } else {
      merged.set(key, { ...e, accounts: [e.accountId] });
    }
  }
  return [...merged.values()].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startMs - b.startMs);
}

function summarizeThread(t, tr) {
  return {
    id: t.id,
    accountId: t.accountId,
    provider: t.provider || "google",
    isOutlook: Boolean(t.isOutlook || t.provider === "microsoft"),
    subject: t.subject,
    from: t.from,
    lastMessageAt: t.lastMessageAt,
    unread: t.unread,
    starred: t.starred,
    lastFromMe: t.lastFromMe,
    webUrl: t.webUrl,
    triage: {
      category: tr.category,
      urgency: tr.urgency,
      summary: tr.summary,
      action: tr.action || "",
    },
  };
}

function fallbackBrief(timeline, needsReply, tasks) {
  const mtgs = timeline.filter((e) => !e.allDay).length;
  const parts = [];
  parts.push(mtgs ? `You have ${mtgs} event${mtgs > 1 ? "s" : ""} on your calendar today` : "Your calendar is clear today");
  if (needsReply.length) parts.push(`${needsReply.length} email${needsReply.length > 1 ? "s" : ""} may need a reply`);
  if (tasks.length) parts.push(`${tasks.length} open task${tasks.length > 1 ? "s" : ""}`);

  const priorities = [];
  for (const t of needsReply.slice(0, 3)) {
    priorities.push({
      id: `mail:${t.id}`,
      title: t.triage.action || `Review: ${t.subject}`,
      reason: `From ${t.from?.name || t.from?.email || "sender"}`,
      urgency: t.triage.urgency >= 4 ? "high" : "medium",
      sourceType: "mail",
      sourceId: t.id,
      webUrl: t.webUrl,
      accountId: t.accountId,
      isOutlook: Boolean(t.isOutlook),
    });
  }
  for (const k of tasks.slice(0, Math.max(0, 5 - priorities.length))) {
    priorities.push({
      id: `task:${k.id}`,
      title: k.title,
      reason: k.dueMs ? `Due ${new Date(k.dueMs).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" })}` : k.listTitle,
      urgency: k.dueMs && k.dueMs < Date.now() ? "high" : "medium",
      sourceType: "task",
      sourceId: k.id,
      webUrl: k.webUrl,
      accountId: k.accountId,
    });
  }
  return { shapeOfDay: `${parts.join(", ")}.`, priorities };
}

function flagCollisions(events) {
  const timed = events.filter((e) => !e.allDay);
  const conflicts = new Map();
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      const a = timed[i];
      const b = timed[j];
      if (a.startMs < b.endMs && b.startMs < a.endMs) {
        conflicts.set(a.id, [...(conflicts.get(a.id) || []), b.title]);
        conflicts.set(b.id, [...(conflicts.get(b.id) || []), a.title]);
      }
    }
  }
  return events.map((e) => (conflicts.has(e.id) ? { ...e, conflicts: conflicts.get(e.id) } : e));
}

/** Build today's deduped, conflict-flagged timeline honoring calendar visibility settings. */
export function buildDayTimeline(allEvents, { calendarVisibility = {}, now = new Date(), existingTimeline = [] } = {}) {
  const dayStart = startOfDay(now).getTime();
  const dayEnd = dayStart + DAY;
  const filtered = (allEvents || []).filter(
    (e) =>
      e.endMs > dayStart &&
      e.startMs < dayEnd &&
      e.myResponse !== "declined" &&
      isCalendarVisible(e, calendarVisibility, true)
  );
  let timeline = flagCollisions(dedupeEvents(filtered));
  if (existingTimeline?.length) {
    const prepById = new Map();
    const prepByKey = new Map();
    for (const ev of existingTimeline) {
      if (!ev?.prep) continue;
      prepById.set(ev.id, ev.prep);
      if (ev.iCalUID) prepByKey.set(`${ev.iCalUID}|${ev.startMs}`, ev.prep);
    }
    timeline = timeline.map((ev) => {
      const prep = prepById.get(ev.id) || (ev.iCalUID ? prepByKey.get(`${ev.iCalUID}|${ev.startMs}`) : null);
      return prep ? { ...ev, prep } : ev;
    });
  }
  return timeline;
}

export async function synthesizeBrief({ trigger, accounts }) {
  const now = new Date();
  const dayStart = startOfDay(now).getTime();
  const dayEnd = dayStart + DAY;
  const dateKey = todayKey(now);

  // Dynamic lookback: span from the previous day's brief (capped at 72h for weekends).
  const priorDates = (await db.listBriefDates()).filter((d) => d < dateKey);
  const priorBrief = priorDates.length ? await db.getBrief(priorDates[0]) : null;
  const lookbackMs = priorBrief
    ? Math.min(72 * 3600_000, Math.max(24 * 3600_000, now.getTime() - priorBrief.generatedAt))
    : 72 * 3600_000;
  const sinceMs = now.getTime() - lookbackMs;

  const myEmails = new Set((accounts || []).map((a) => a.email?.toLowerCase()).filter(Boolean));

  const [triage, allThreads, allEvents, allDocs, allTasks, allCanvas, settings] = await Promise.all([
    triageInbox({ sinceMs, myEmails }),
    db.getAll("threads"),
    db.getAll("events"),
    db.getAll("docs"),
    db.getAll("tasks"),
    db.getAll("canvas").catch(() => []),
    getSettings(),
  ]);

  const calendarVisibility = settings.calendarVisibility || {};
  const visibleEvents = allEvents.filter((e) => isCalendarVisible(e, calendarVisibility, true));
  let timeline = buildDayTimeline(allEvents, { calendarVisibility, now });

  const slipped = findSlipped(allThreads, now.getTime(), myEmails);

  const openTasks = allTasks
    .filter((t) => !t.completed)
    .sort((a, b) => (a.dueMs ?? Infinity) - (b.dueMs ?? Infinity) || b.updatedAt - a.updatedAt)
    .slice(0, 15);

  const skipAi = Boolean(triage.aiError);
  const [preppedTimeline, pinnedTodo, canvasCtx, suspenseRes] = await Promise.all([
    prepareMeetings(timeline, {
      threads: allThreads,
      docs: allDocs,
      allEvents: visibleEvents,
      skipAi,
      now,
    }),
    settings.todoDocUrl ? readPinnedDoc(accounts, settings.todoDocUrl) : null,
    prepareCanvasContext(allCanvas, { skipAi, now }),
    extractSuspenses({
      allThreads,
      allEvents,
      accounts,
      skipAi,
      now,
      digestEmail: settings.grokbotEmail || "",
      keywords: settings.suspenseKeywords || "",
      prefix: settings.suspensePrefix || "",
      accountFilter: settings.suspenseAccounts || {},
    }),
  ]);
  timeline = preppedTimeline;
  let { suspenses } = suspenseRes;
  if (settings.autoAddSuspenses && suspenses.some((s) => !s.onCalendar)) {
    const addedRes = await autoAddSuspensesToCalendar(suspenses, accounts, {
      prefix: settings.suspensePrefix || "",
    });
    suspenses = addedRes.suspenses;
    const todayAdded = addedRes.createdEvents.filter(
      (e) => e.endMs > dayStart && e.startMs < dayEnd && isCalendarVisible(e, calendarVisibility, true)
    );
    if (todayAdded.length) {
      timeline = flagCollisions(dedupeEvents([...timeline, ...todayAdded]));
    }
  }

  const needsReply = [];
  const fyi = [];
  let noiseCount = 0;

  for (const t of triage.inbox) {
    const tr = triage.results.get(t.id);
    if (!tr) continue;
    if (tr.category === "needs_reply" || tr.category === "vip") needsReply.push(summarizeThread(t, tr));
    else if (tr.category === "fyi") fyi.push(summarizeThread(t, tr));
    else noiseCount++;
  }
  needsReply.sort((a, b) => b.triage.urgency - a.triage.urgency || b.lastMessageAt - a.lastMessageAt);
  fyi.sort((a, b) => b.lastMessageAt - a.lastMessageAt);

  // Lookup map so priorities get grounded webUrls + accountIds.
  const urlById = new Map();
  for (const t of triage.inbox) {
    urlById.set(t.id, {
      webUrl: t.webUrl,
      accountId: t.accountId,
      isOutlook: Boolean(t.isOutlook || t.provider === "microsoft"),
    });
  }
  for (const e of timeline) urlById.set(e.id, { webUrl: e.webUrl, accountId: e.accountId });
  for (const k of openTasks) urlById.set(k.id, { webUrl: k.webUrl, accountId: k.accountId });
  if (pinnedTodo?.id) urlById.set(pinnedTodo.id, { webUrl: pinnedTodo.webUrl, accountId: pinnedTodo.accountId });
  const canvasById = new Map();
  for (const a of canvasCtx?.actionable || []) {
    urlById.set(a.id, { webUrl: a.htmlUrl, accountId: "canvas" });
    canvasById.set(a.id, a);
  }
  for (const sp of suspenses) urlById.set(sp.id, { webUrl: sp.webUrl, accountId: sp.accountId });

  let shapeOfDay = "";
  let priorities = [];
  let sectionSummaries = {};
  let canvasFocus = fallbackCanvasFocus(canvasCtx);
  let aiError = triage.aiError;

  const hasData =
    timeline.length ||
    needsReply.length ||
    fyi.length ||
    openTasks.length ||
    pinnedTodo?.text ||
    canvasCtx?.courses?.length ||
    suspenses.length;
  if (!hasData) {
    shapeOfDay = accounts.length
      ? "Nothing urgent on your calendar, inbox, or task lists right now."
      : "Connect a Gmail account in Settings to generate your morning brief.";
  } else if (triage.aiError) {
    const fb = fallbackBrief(timeline, needsReply, openTasks);
    shapeOfDay = fb.shapeOfDay;
    priorities = fb.priorities;
  } else {
    const promptData = {
      now: now.toLocaleString([], { weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
      eventsToday: timeline.map((e) => ({
        id: e.id,
        title: e.title,
        allDay: e.allDay,
        time: e.allDay ? "All day" : `${new Date(e.startMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}–${new Date(e.endMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
        myResponse: e.myResponse,
        attendeeCount: e.attendees.length,
        conflictsWith: e.conflicts || null,
        prep: e.prep?.summary || null,
      })),
      needsReplyOrVip: needsReply.slice(0, 15).map((t) => ({
        id: t.id,
        source: t.isOutlook ? "Outlook" : "Gmail",
        from: t.from?.name || t.from?.email,
        subject: t.subject,
        urgency: t.triage.urgency,
        summary: t.triage.summary,
        action: t.triage.action,
      })),
      openTasks: openTasks.slice(0, 10).map((k) => ({
        id: k.id,
        title: k.title,
        list: k.listTitle,
        due: k.dueMs ? new Date(k.dueMs).toISOString().slice(0, 10) : null,
      })),
      pinnedTodoDoc: pinnedTodo?.openItems?.length
        ? { id: pinnedTodo.id, title: pinnedTodo.title, openItems: pinnedTodo.openItems.slice(0, 25) }
        : null,
      trackedDeadlines: suspenses.length
        ? suspenses.slice(0, 10).map((s) => ({
            id: s.id,
            title: s.title,
            dueDate: s.dueDate,
            dueTime: s.dueTime || "All day",
            urgency: s.urgency,
            onCalendar: s.onCalendar,
            details: s.details,
          }))
        : null,
      canvas: canvasCtx
        ? {
            courses: canvasCtx.courses.map((c) => ({
              code: c.courseCode,
              name: c.courseName,
              currentScore: c.currentScore,
              currentGrade: c.currentGrade,
              groups: c.groups.map((g) => `${g.name}${g.weightPct ? ` (${g.weightPct}%${g.dropLowest ? `, drop ${g.dropLowest}` : ""})` : ""}`),
              syllabus: c.syllabusDigest || null,
            })),
            assignments: canvasCtx.actionable.map((a) => ({
              id: a.id,
              course: a.courseCode,
              title: a.title,
              dueAt: a.dueAtMs ? new Date(a.dueAtMs).toISOString() : null,
              points: a.pointsPossible,
              group: a.groupName || null,
              groupWeightPct: a.groupWeightPct,
              estimatedGradePct: a.gradeWeightPct,
              status: a.submissionState,
            })),
          }
        : null,
    };

    try {
      const res = await generate({
        system: SYSTEM,
        prompt: JSON.stringify(promptData),
        schema: SYNTH_SCHEMA,
        temperature: 0.3,
      });
      shapeOfDay = res.shapeOfDay || "";
      sectionSummaries = res.sectionSummaries || {};
      if (canvasCtx && res.canvasFocus?.focusItems?.length) {
        const items = res.canvasFocus.focusItems
          .map((f) => {
            const a = canvasById.get(f.assignmentId);
            if (!a) return null;
            return {
              id: a.id,
              courseCode: a.courseCode,
              title: a.title,
              dueAtMs: a.dueAtMs,
              pointsPossible: a.pointsPossible,
              groupName: a.groupName,
              groupWeightPct: a.groupWeightPct,
              gradeWeightPct: a.gradeWeightPct,
              submissionState: a.submissionState,
              htmlUrl: a.htmlUrl,
              reason: f.reason,
              impactLabel: f.impactLabel || (a.gradeWeightPct != null ? `~${a.gradeWeightPct}% grade` : ""),
            };
          })
          .filter(Boolean);
        if (items.length) {
          canvasFocus = {
            summary: res.canvasFocus.summary || canvasFocus?.summary || "",
            courses: canvasCtx.courses,
            focusItems: items,
            allUpcoming: canvasCtx.actionable,
          };
        }
      }
      priorities = (res.priorities || []).slice(0, 3).map((p) => {
        const ref = p.sourceId ? urlById.get(p.sourceId) : null;
        let id;
        if (p.sourceId && ref) {
          id =
            p.sourceId.startsWith(`${p.sourceType}:`) || p.sourceId.startsWith(`${p.sourceType}|`)
              ? p.sourceId
              : `${p.sourceType}:${p.sourceId}`;
        } else {
          id = `p:${hashString(p.title.toLowerCase().trim())}`;
        }
        return {
          id,
          title: p.title,
          reason: p.reason,
          urgency: p.urgency || "medium",
          sourceType: ref ? p.sourceType : "none",
          sourceId: ref ? p.sourceId : null,
          webUrl: ref?.webUrl || null,
          accountId: ref?.accountId || null,
          isOutlook: Boolean(ref?.isOutlook),
        };
      });
    } catch (err) {
      aiError = aiError || err.message;
      const fb = fallbackBrief(timeline, needsReply, openTasks);
      shapeOfDay = fb.shapeOfDay;
      priorities = fb.priorities;
    }
  }

  const defaultSummaries = {
    inbox: needsReply.length
      ? `${needsReply.length} thread${needsReply.length > 1 ? "s" : ""} need attention and ${fyi.length} FYI.`
      : fyi.length
        ? `No replies needed; ${fyi.length} FYI update${fyi.length > 1 ? "s" : ""}.`
        : "Inbox is clear of action items.",
    schedule: timeline.length
      ? `${timeline.length} event${timeline.length > 1 ? "s" : ""} scheduled today.`
      : "Your calendar is wide open today.",
    tasks:
      openTasks.length + (pinnedTodo?.openItems?.length || 0)
        ? `${openTasks.length + (pinnedTodo?.openItems?.length || 0)} open item${openTasks.length + (pinnedTodo?.openItems?.length || 0) > 1 ? "s" : ""} across your lists.`
        : "No open tasks right now.",
    slipped:
      slipped.unanswered.length + slipped.waitingOnReply.length
        ? `${slipped.unanswered.length} unanswered and ${slipped.waitingOnReply.length} waiting on a reply.`
        : "",
    suspenses: suspenses.length
      ? `${suspenses.length} tracked deadline${suspenses.length > 1 ? "s" : ""} found (${suspenses.filter((s) => !s.onCalendar).length} not yet on calendar).`
      : "",
  };

  return {
    generatedAt: Date.now(),
    dateKey: todayKey(now),
    trigger,
    accounts: accounts.map(publicView),
    counts: await db.counts(),
    shapeOfDay,
    sectionSummaries: { ...defaultSummaries, ...sectionSummaries },
    priorities,
    timeline,
    inbox: {
      needsReply,
      fyi: fyi.slice(0, 12),
      noiseCount,
    },
    tasks: openTasks.slice(0, 10),
    pinnedTodo,
    suspenses,
    slipped,
    canvas: canvasFocus,
    triageStats: triage.stats,
    aiError: aiError || null,
    status: "ready",
  };
}
