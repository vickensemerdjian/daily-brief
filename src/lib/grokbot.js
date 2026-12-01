// Sends the daily Morning Brief, all source items, and hero callout / mini-spotlight
// actions to the configured brief digest email via Gmail users.messages.send.

import * as db from "../model/db.js";
import { sendGmailMessage } from "../providers/google/actions.js";
import { getSettings } from "./settings.js";
import { isAutomatedBriefThread } from "./util.js";

const DAY = 86_400_000;

function fmtTime(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}

function accountInfo(accountId, acctById) {
  const a = accountId ? acctById.get(accountId) : null;
  if (!a) return { account: accountId || "unknown", servicePrefix: "Google" };
  return {
    account: a.email || a.label || a.id,
    servicePrefix: a.provider === "microsoft" ? "Outlook" : "Google",
  };
}

function formatDocItemsText(items, indent = "  ") {
  const lines = [];
  for (const item of items || []) {
    const clean = String(item.title || "").replace(/\s*\[Parent\]\s*/gi, " ").trim();
    if (!clean) continue;
    lines.push(`${indent}- ${clean}`);
    if (item.children?.length) {
      lines.push(...formatDocItemsText(item.children, `${indent}  `));
    }
  }
  return lines;
}

export function formatBriefText(brief, acctById) {
  const lines = [];
  lines.push(`Morning Brief — ${brief.dateKey}`);
  lines.push(`Generated: ${new Date(brief.generatedAt || Date.now()).toLocaleString()}`);
  lines.push("");

  if (brief.shapeOfDay) {
    lines.push("SHAPE OF THE DAY");
    lines.push(brief.shapeOfDay);
    lines.push("");
  }

  const summaries = brief.sectionSummaries || {};
  const summaryLines = [
    summaries.inbox ? `- Inbox: ${summaries.inbox}` : "",
    summaries.schedule ? `- Schedule: ${summaries.schedule}` : "",
    summaries.tasks ? `- Tasks: ${summaries.tasks}` : "",
    summaries.slipped ? `- Slipped: ${summaries.slipped}` : "",
    summaries.suspenses ? `- Suspenses: ${summaries.suspenses}` : "",
  ].filter(Boolean);
  if (summaryLines.length) {
    lines.push("SECTION SUMMARIES");
    lines.push(...summaryLines);
    lines.push("");
  }

  if (brief.priorities?.length) {
    lines.push("TOP PRIORITIES");
    brief.priorities.forEach((p, i) => {
      lines.push(`${i + 1}. [${p.urgency || "medium"}] ${p.title}`);
      if (p.reason) lines.push(`   ${p.reason}`);
      if (p.webUrl) lines.push(`   Link: ${p.webUrl}`);
    });
    lines.push("");
  }

  lines.push("TODAY'S SCHEDULE");
  if (brief.timeline?.length) {
    for (const ev of brief.timeline) {
      const when = ev.allDay ? "All day" : `${fmtTime(ev.startMs)}–${fmtTime(ev.endMs)}`;
      const where = ev.meetingUrl || ev.location ? ` (${ev.meetingUrl || ev.location})` : "";
      lines.push(`- ${when}: ${ev.title}${where}`);
    }
  } else {
    lines.push("- No events scheduled today.");
  }
  lines.push("");

  const needsReply = brief.inbox?.needsReply || [];
  const fyi = brief.inbox?.fyi || [];
  lines.push(`INBOX — NEEDS ATTENTION (${needsReply.length})`);
  if (needsReply.length) {
    for (const t of needsReply) {
      const { account } = accountInfo(t.accountId, acctById);
      const from = t.from?.name || t.from?.email || "Unknown";
      lines.push(`- ${t.subject} — from ${from} (${account})`);
      if (t.triage?.summary || t.snippet) lines.push(`  Summary: ${t.triage?.summary || t.snippet}`);
      if (t.triage?.action) lines.push(`  Suggested action: ${t.triage.action}`);
    }
  } else {
    lines.push("- Inbox zero for replies.");
  }
  lines.push("");

  if (fyi.length) {
    lines.push(`INBOX — FYI (${fyi.length})`);
    for (const t of fyi) {
      const { account } = accountInfo(t.accountId, acctById);
      lines.push(`- ${t.subject} (${account})${t.triage?.summary ? ` — ${t.triage.summary}` : ""}`);
    }
    lines.push("");
  }

  const unanswered = brief.slipped?.unanswered || [];
  const waiting = brief.slipped?.waitingOnReply || [];
  if (unanswered.length || waiting.length) {
    lines.push("SLIPPED THROUGH THE CRACKS");
    for (const t of unanswered) lines.push(`- [Unanswered] ${t.subject} (${fmtDate(t.lastMessageAt)})`);
    for (const t of waiting) lines.push(`- [Awaiting reply] ${t.subject} (${fmtDate(t.lastMessageAt)})`);
    lines.push("");
  }

  if (brief.suspenses?.length) {
    lines.push(`TRACKED DEADLINES (${brief.suspenses.length})`);
    for (const s of brief.suspenses) {
      lines.push(`- ${s.title} | due: ${s.dueDate || "unspecified"} | urgency: ${s.urgency || "medium"} | onCalendar: ${Boolean(s.onCalendar)}`);
      if (s.details) lines.push(`  ${s.details}`);
    }
    lines.push("");
  }

  const pt = brief.pinnedTodo;
  const openTasks = brief.tasks || [];
  if (pt?.openItems?.length || openTasks.length) {
    lines.push("TASKS & TO-DO LIST");
    if (pt?.openItems?.length) {
      lines.push(`Drive To-Do (${pt.title || "Pinned list"}):`);
      lines.push(...formatDocItemsText(pt.openItems, "  "));
    }
    if (openTasks.length) {
      lines.push("Google Tasks:");
      for (const t of openTasks) {
        lines.push(`  - ${t.title}${t.listTitle ? ` [${t.listTitle}]` : ""}${t.dueMs ? ` (due ${fmtDate(t.dueMs)})` : ""}`);
      }
    }
    lines.push("");
  }

  if (brief.canvas?.summary || brief.canvas?.focusItems?.length) {
    lines.push("CANVAS");
    if (brief.canvas.summary) lines.push(brief.canvas.summary);
    for (const c of brief.canvas.focusItems || []) {
      lines.push(`- ${c.title}${c.courseName ? ` (${c.courseName})` : ""}${c.reason ? ` — ${c.reason}` : ""}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

export async function collectSources(brief, acctById) {
  const [dbDocs, dbTasks, dbPeople] = await Promise.all([
    db.getAll("docs").catch(() => []),
    db.getAll("tasks").catch(() => []),
    db.getAll("people").catch(() => []),
  ]);

  const sources = [];
  const seen = new Set();
  const push = (item) => {
    const key = `${item.type}:${item.id || item.ref || item.title}`;
    if (seen.has(key)) return;
    seen.add(key);
    sources.push(item);
  };

  // Emails drawn into the brief
  const mailThreads = [
    ...(brief.inbox?.needsReply || []),
    ...(brief.inbox?.fyi || []),
    ...(brief.slipped?.unanswered || []),
    ...(brief.slipped?.waitingOnReply || []),
  ];
  for (const t of mailThreads) {
    if (isAutomatedBriefThread(t)) continue;
    const { account, servicePrefix } = accountInfo(t.accountId, acctById);
    push({
      type: "email",
      id: t.threadId || t.id,
      title: t.subject || "(No subject)",
      account,
      service: servicePrefix === "Outlook" ? "Outlook Mail" : "Gmail",
      ref: t.webUrl || t.threadId || t.id,
    });
  }
  for (const s of brief.suspenses || []) {
    if (isAutomatedBriefThread(s)) continue;
    const { account } = accountInfo(s.accountId, acctById);
    push({
      type: "email",
      id: s.threadId || s.id,
      title: s.subject || s.title,
      account,
      service: "Gmail",
      ref: s.webUrl || s.threadId || s.id,
    });
  }

  // Calendar events
  for (const ev of brief.timeline || []) {
    const { account } = accountInfo(ev.accountId, acctById);
    push({
      type: "event",
      id: ev.eventId || ev.id,
      title: ev.title || "(Untitled event)",
      account,
      service: "Google Calendar",
      ref: ev.webUrl || ev.eventId || ev.id,
    });
  }

  // Drive files (pinned todo + recent Drive docs)
  if (brief.pinnedTodo?.id) {
    const pt = brief.pinnedTodo;
    const { account } = accountInfo(pt.accountId, acctById);
    push({
      type: "Drive file",
      id: pt.id,
      title: pt.title || "Pinned to-do list",
      account,
      service: "Google Drive",
      ref: pt.webUrl || pt.id,
    });
  }
  for (const d of dbDocs) {
    const { account } = accountInfo(d.accountId, acctById);
    push({
      type: "Drive file",
      id: d.id,
      title: d.title || d.name || "(Untitled file)",
      account,
      service: "Google Drive",
      ref: d.webUrl || d.id,
    });
  }

  // Tasks (brief tasks + open tasks in DB)
  for (const t of [...(brief.tasks || []), ...dbTasks.filter((x) => !x.completed)]) {
    const { account } = accountInfo(t.accountId, acctById);
    push({
      type: "task",
      id: t.taskId || t.id,
      title: t.title || "(Untitled task)",
      account,
      service: "Google Tasks",
      ref: t.webUrl || t.taskId || t.id,
    });
  }

  // Contacts
  for (const p of dbPeople) {
    const { account } = accountInfo(p.accountId, acctById);
    const label = p.name && p.email ? `${p.name} <${p.email}>` : p.name || p.email || p.id;
    push({
      type: "contact",
      id: p.id,
      title: label,
      account,
      service: "Google Contacts",
      ref: p.email || p.id,
    });
  }

  return sources;
}

export function collectActions(brief, acctById) {
  const actions = [];

  // 1. Main Hero Callout ("Let's do it")
  const first = brief.priorities?.[0];
  if (first) {
    const { account } = accountInfo(first.accountId, acctById);
    const serviceMap = {
      mail: "Gmail",
      event: "Google Calendar",
      task: "Google Tasks",
      doc: "Google Drive",
      canvas: "Canvas",
    };
    actions.push({
      actionType: "let's do it",
      callout: "Hero spotlight",
      target: {
        type: first.sourceType || "priority",
        id: first.sourceId || first.id,
        title: first.title,
        url: first.webUrl || null,
      },
      account,
      service: serviceMap[first.sourceType] || "Morning Brief",
      context: {
        urgency: first.urgency || "medium",
        reason: first.reason || "",
        shapeOfDay: brief.shapeOfDay || "",
      },
    });
  }

  // 2. Inbox Mini-Spotlight ("Read & reply")
  const needsReply = brief.inbox?.needsReply || [];
  const topMail = needsReply.find((t) => t.triage?.category === "vip") || needsReply[0];
  if (topMail) {
    const { account, servicePrefix } = accountInfo(topMail.accountId, acctById);
    actions.push({
      actionType: "read and reply",
      callout: topMail.triage?.category === "vip" ? "VIP message" : "Needs attention",
      target: {
        type: "email",
        threadId: topMail.threadId || topMail.id,
        id: topMail.id,
        subject: topMail.subject,
        from: topMail.from || null,
        url: topMail.webUrl || null,
      },
      account,
      service: servicePrefix === "Outlook" ? "Outlook Mail" : "Gmail",
      context: {
        lastMessageAt: topMail.lastMessageAt || null,
        category: topMail.triage?.category || null,
        urgency: topMail.triage?.urgency || null,
        summary: topMail.triage?.summary || "",
        suggestedAction: topMail.triage?.action || "",
        snippet: topMail.snippet || "",
      },
    });
  }

  // 3. Tasks Mini-Spotlight ("Open task" / "Open list")
  const now = Date.now();
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  const urgentTask = (brief.tasks || []).find((t) => t.dueMs && t.dueMs <= endOfToday.getTime());
  const pt = brief.pinnedTodo;
  const urgentDoc = (pt?.openItems || []).find((d) =>
    /urgent|asap|today|important|due|!/i.test(`${d.section} ${d.title}`)
  );

  if (urgentTask) {
    const { account } = accountInfo(urgentTask.accountId, acctById);
    actions.push({
      actionType: "open task",
      callout: urgentTask.dueMs < now - DAY ? "Overdue task" : "Due today",
      target: {
        type: "task",
        id: urgentTask.taskId || urgentTask.id,
        listId: urgentTask.listId || null,
        title: urgentTask.title,
        url: urgentTask.webUrl || null,
      },
      account,
      service: "Google Tasks",
      context: {
        listTitle: urgentTask.listTitle || "",
        dueMs: urgentTask.dueMs || null,
        notes: urgentTask.notes || "",
      },
    });
  } else if (urgentDoc && pt) {
    const { account } = accountInfo(pt.accountId, acctById);
    actions.push({
      actionType: "open list",
      callout: "Important on list",
      target: {
        type: "Drive file",
        id: pt.id,
        title: String(urgentDoc.title || "").replace(/\s*\[Parent\]\s*/gi, " ").trim(),
        url: pt.webUrl || null,
      },
      account,
      service: "Google Drive",
      context: {
        listTitle: pt.title || "Pinned to-do list",
        section: urgentDoc.section || "",
        subtasks: (urgentDoc.children || []).map((c) => c.title),
      },
    });
  }

  return actions;
}

export async function sendBriefToGrokBot(brief, accounts, { to } = {}) {
  const recipient = String(to ?? (await getSettings()).grokbotEmail ?? "").trim();
  if (!recipient) {
    return { skipped: "no_recipient_email" };
  }

  const candidates = accounts.filter((a) => a.provider === "google" && !a.needsReconnect);
  if (!candidates.length) {
    console.warn("[GrokBot] Skipping send: no connected primary Google account");
    return { skipped: "no_primary_google_account" };
  }

  const acctById = new Map(accounts.map((a) => [a.id, a]));
  const subject = `Morning Brief — ${brief.dateKey}`;
  const briefText = formatBriefText(brief, acctById);
  const sources = await collectSources(brief, acctById);
  const actions = collectActions(brief, acctById);

  const sourceLines = sources.length
    ? sources.map((s) => `- [${s.type}] ${s.title} | account: ${s.account} | service: ${s.service} | ref: ${s.ref}`)
    : ["- (none)"];

  const actionBlocks = actions.length
    ? actions.map((a, idx) => {
        const t = a.target || {};
        return [
          `[${idx + 1}] Action Type: ${a.actionType} (${a.callout})`,
          `    Target: [${t.type}] ${t.title || t.subject || t.id} (ID: ${t.threadId || t.id || "none"})`,
          t.url ? `    URL: ${t.url}` : "",
          `    Account: ${a.account} | Service: ${a.service}`,
          `    Context: ${JSON.stringify(a.context)}`,
        ]
          .filter(Boolean)
          .join("\n");
      })
    : ["(none)"];

  const textBody = [
    briefText,
    "",
    "SOURCES:",
    ...sourceLines,
    "",
    "ACTIONS:",
    ...actionBlocks,
  ].join("\n");

  const attachmentPayload = {
    dateKey: brief.dateKey,
    generatedAt: brief.generatedAt,
    subject,
    briefText,
    sources,
    actions,
    brief,
  };
  const attachments = [
    {
      filename: "brief.json",
      mimeType: "application/json",
      content: JSON.stringify(attachmentPayload, null, 2),
    },
  ];

  let lastErr = null;
  for (const acct of candidates) {
    try {
      const res = await sendGmailMessage(acct.id, {
        to: recipient,
        from: acct.email,
        subject,
        textBody,
        attachments,
      });
      await browser.storage.local.set({ grokBotLastSentDate: brief.dateKey });
      return { sent: true, messageId: res?.id || null, to: recipient, from: acct.email };
    } catch (err) {
      lastErr = err;
      const authFailure = err?.name === "ReconnectRequired" || err?.status === 401 || err?.status === 403;
      if (!authFailure) throw err;
    }
  }
  throw lastErr || new Error("No Google account was able to send brief email.");
}
