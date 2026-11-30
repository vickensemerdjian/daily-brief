// Canvas coursework preparation: caches syllabus grading breakdowns by content hash
// in IndexedDB and ranks upcoming/missing assignments by grade impact and urgency.

import { generate } from "./gemini.js";
import * as db from "../model/db.js";
import { DAY } from "../lib/util.js";

const SYL_SYSTEM = `Extract the grading breakdown and key course policies from each course syllabus.
For each course, return 1 to 3 concise sentences listing: category weights (e.g. Exams 40%, Homework 30%, Final 30%), any drop-lowest rules, and late/attendance policies if stated. No filler.`;

const SYL_SCHEMA = {
  type: "OBJECT",
  properties: {
    courses: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          courseId: { type: "STRING" },
          summary: { type: "STRING" },
        },
        required: ["courseId", "summary"],
      },
    },
  },
  required: ["courses"],
};

async function getSyllabusDigests(courses, { skipAi }) {
  const digests = new Map();
  const uncached = [];

  for (const c of courses) {
    if (!c.syllabusText || c.syllabusText.length < 40) continue;
    const cacheId = `canvas-syl|${c.courseId}`;
    const cached = await db.get("triage", cacheId);
    if (cached && cached.hash === c.syllabusHash) {
      if (cached.summary) digests.set(c.courseId, cached.summary);
    } else if (!skipAi) {
      uncached.push(c);
    }
  }

  if (!uncached.length) return digests;

  try {
    const res = await generate({
      system: SYL_SYSTEM,
      schema: SYL_SCHEMA,
      prompt: JSON.stringify(
        uncached.map((c) => ({
          courseId: String(c.courseId),
          course: `${c.courseCode} (${c.courseName})`,
          syllabus: c.syllabusText.slice(0, 3500),
        }))
      ),
      temperature: 0.1,
      retries: 1,
    });
    const toCache = [];
    for (const item of res?.courses || []) {
      const match = uncached.find((c) => String(c.courseId) === String(item.courseId));
      const summary = String(item.summary || "").trim();
      if (!match || !summary) continue;
      digests.set(match.courseId, summary);
      toCache.push({
        id: `canvas-syl|${match.courseId}`,
        hash: match.syllabusHash,
        summary,
        at: Date.now(),
      });
    }
    if (toCache.length) await db.putMany("triage", toCache);
  } catch {
    // Non-fatal: assignment group weights still work without syllabus text
  }

  return digests;
}

export function scoreAssignment(a, nowMs = Date.now()) {
  const weight = a.gradeWeightPct != null ? a.gradeWeightPct : a.pointsPossible ? Math.min(15, a.pointsPossible / 10) : 1;
  const daysLeft = a.dueAtMs ? Math.max(0.25, (a.dueAtMs - nowMs) / DAY) : 10;
  const missingBoost = a.submissionState === "missing" ? 2.4 : a.dueAtMs && a.dueAtMs < nowMs ? 1.8 : 1;
  return (Math.max(0.5, weight) * missingBoost) / Math.sqrt(daysLeft);
}

export async function prepareCanvasContext(records, { skipAi = false, now = new Date() } = {}) {
  const nowMs = now.getTime();
  const courses = (records || []).filter((r) => r.kind === "course");
  const assignments = (records || []).filter((r) => r.kind === "assignment");

  if (!courses.length && !assignments.length) return null;

  const syllabusDigests = await getSyllabusDigests(courses, { skipAi });

  const actionable = assignments
    .filter((a) => {
      if (a.submissionState === "submitted" || a.submissionState === "graded" || a.submissionState === "excused") {
        return false;
      }
      if (a.submissionState === "missing") {
        return !a.dueAtMs || nowMs - a.dueAtMs <= 30 * DAY;
      }
      if (!a.dueAtMs) return (a.gradeWeightPct ?? 0) >= 5;
      return a.dueAtMs >= nowMs - 3 * DAY && a.dueAtMs <= nowMs + 14 * DAY;
    })
    .map((a) => ({ ...a, priorityScore: scoreAssignment(a, nowMs) }))
    .sort((a, b) => b.priorityScore - a.priorityScore)
    .slice(0, 15);

  const enrichedCourses = courses.map((c) => ({
    courseId: c.courseId,
    courseCode: c.courseCode,
    courseName: c.courseName,
    currentScore: c.currentScore,
    currentGrade: c.currentGrade,
    applyWeights: c.applyWeights,
    groups: (c.groups || []).filter((g) => g.weightPct > 0 || g.assignmentCount > 0),
    syllabusDigest: syllabusDigests.get(c.courseId) || "",
    htmlUrl: c.htmlUrl,
  }));

  return { courses: enrichedCourses, actionable };
}

export function fallbackCanvasFocus(ctx) {
  if (!ctx) return null;
  const { courses, actionable } = ctx;
  const missingCount = actionable.filter((a) => a.submissionState === "missing").length;
  const top = actionable[0];

  const parts = [];
  if (missingCount) parts.push(`${missingCount} missing assignment${missingCount > 1 ? "s" : ""}`);
  if (actionable.length) {
    parts.push(`${actionable.length} upcoming/open deliverable${actionable.length > 1 ? "s" : ""} across ${courses.length} course${courses.length > 1 ? "s" : ""}`);
  } else {
    parts.push(`No urgent Canvas deadlines in the next 14 days across ${courses.length} course${courses.length > 1 ? "s" : ""}`);
  }
  if (top?.gradeWeightPct) {
    parts.push(`highest impact: ${top.courseCode} ${top.title} (~${top.gradeWeightPct}% of grade)`);
  }

  return {
    summary: `${parts.join("; ")}.`,
    courses,
    focusItems: actionable.slice(0, 6).map((a) => ({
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
      reason:
        a.gradeWeightPct != null
          ? `Worth ~${a.gradeWeightPct}% of your ${a.courseCode} grade${a.groupName ? ` (${a.groupName})` : ""}.`
          : a.groupName
            ? `${a.groupName}${a.pointsPossible ? ` · ${a.pointsPossible} pts` : ""}`
            : a.pointsPossible
              ? `${a.pointsPossible} pts`
              : "",
    })),
    allUpcoming: actionable,
  };
}
