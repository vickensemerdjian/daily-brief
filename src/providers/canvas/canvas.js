// Canvas LMS REST API v1 adapter.
// Syncs active courses (including syllabus HTML + current scores), assignment groups
// (for grade weights and drop rules), and assignments with submission status.

import { hashString } from "../../lib/util.js";

export function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  const u = new URL(withProto);
  return u.origin;
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

async function canvasFetch(baseUrl, token, path, { paginate = false, maxPages = 5 } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let url = path.startsWith("http") ? path : `${baseUrl}/api/v1${path}`;
  const items = [];
  for (let page = 0; page < maxPages && url; page++) {
    const res = await fetch(url, {
      headers,
      credentials: token ? "omit" : "include",
    });
    if (res.status === 401) {
      throw new Error(token ? "Canvas token is invalid or expired (401)" : "Not signed in to Canvas — open Canvas in a tab and log in first.");
    }
    if (res.status === 403) throw new Error("Canvas access denied (403)");
    if (!res.ok) throw new Error(`Canvas API error ${res.status}: ${res.statusText}`);
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      throw new Error("Canvas redirected to login — open Canvas in a tab and sign in first.");
    }
    const raw = await res.text();
    const cleaned = raw.replace(/^while\s*\(1\)\s*;\s*/, "");
    const data = JSON.parse(cleaned);
    if (!paginate || !Array.isArray(data)) return data;
    items.push(...data);
    url = parseNextLink(res.headers.get("Link"));
  }
  return items;
}

export function htmlToText(html, maxLen = 6000) {
  if (!html) return "";
  const text = String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6])[^>]*>/gi, "\n")
    .replace(/<t[dh][^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function isCurrentTermName(termName, nowMs = Date.now()) {
  if (!termName) return true;
  const m = String(termName).match(/\b(Spring|Summer|Fall|Winter)\s+(20\d{2})\b/i);
  if (!m) return true;
  const season = m[1].toLowerCase();
  const year = Number(m[2]);
  const d = new Date(nowMs);
  const curYear = d.getFullYear();
  const month = d.getMonth() + 1; // 1-12
  if (year < curYear - 1 || year > curYear + 1) return false;
  if (year < curYear) {
    // Only Winter of previous year could spill into Jan, otherwise past year is ended
    return season === "winter" && month <= 1;
  }
  if (year > curYear) {
    return season === "spring" && month === 12;
  }
  // Same year: rough academic calendar bounds
  if (season === "spring" && month > 6) return false;
  if (season === "summer" && (month < 5 || month > 8)) return false;
  if (season === "fall" && month < 7) return false;
  return true;
}

export function isActiveCourse(c, nowMs = Date.now()) {
  if (!c?.id || c.access_restricted_by_date) return false;
  if (c.workflow_state && c.workflow_state !== "available") return false;
  if (Array.isArray(c.enrollments) && c.enrollments.length) {
    const hasActive = c.enrollments.some((e) => !e.enrollment_state || e.enrollment_state === "active");
    if (!hasActive) return false;
  }
  if (c.end_at && Date.parse(c.end_at) < nowMs) return false;
  if (c.term?.end_at && Date.parse(c.term.end_at) < nowMs) return false;
  if (c.term?.start_at && Date.parse(c.term.start_at) > nowMs + 21 * 24 * 3600_000) return false;
  if (!isCurrentTermName(c.term?.name, nowMs)) return false;
  return true;
}

export async function testCanvas({ baseUrl, token }) {
  const origin = normalizeBaseUrl(baseUrl);
  if (!origin) throw new Error("Enter your Canvas URL first");
  const [user, courses] = await Promise.all([
    canvasFetch(origin, token, "/users/self"),
    canvasFetch(origin, token, "/courses?enrollment_state=active&include[]=term&include[]=favorites&per_page=50", { paginate: true }),
  ]);
  const active = (courses || []).filter((c) => isActiveCourse(c));
  return {
    userName: user?.name || user?.short_name || "Canvas user",
    courseCount: active.length,
    courses: active.map((c) => c.course_code || c.name),
  };
}

function classifySubmission(a) {
  const sub = a.submission;
  if (!sub) return a.due_at && Date.parse(a.due_at) < Date.now() ? "unsubmitted" : "unsubmitted";
  if (sub.excused) return "excused";
  if (sub.missing) return "missing";
  if (sub.workflow_state === "graded" || sub.score != null) return "graded";
  if (sub.workflow_state === "submitted" || sub.submitted_at) return "submitted";
  return "unsubmitted";
}

export async function syncCanvas({ baseUrl, token }) {
  const origin = normalizeBaseUrl(baseUrl);
  if (!origin) return { records: [], courseCount: 0, assignmentCount: 0 };

  const coursesRaw = await canvasFetch(
    origin,
    token,
    "/courses?enrollment_state=active&include[]=syllabus_body&include[]=total_scores&include[]=term&include[]=favorites&per_page=50",
    { paginate: true }
  );
  const nowMs = Date.now();
  const courses = (coursesRaw || []).filter((c) => isActiveCourse(c, nowMs));

  const records = [];
  let activeCourseCount = 0;
  let assignmentCount = 0;

  await Promise.all(
    courses.map(async (c) => {
      const [groupsRaw, assignmentsRaw] = await Promise.all([
        canvasFetch(
          origin,
          token,
          `/courses/${c.id}/assignment_groups?include[]=assignments&include[]=rules&per_page=50`,
          { paginate: true }
        ).catch(() => []),
        canvasFetch(
          origin,
          token,
          `/courses/${c.id}/assignments?include[]=submission&per_page=100`,
          { paginate: true }
        ).catch(() => []),
      ]);

      // Skip timeless/Default Term shells (e.g. orientation/advising) unless favorited or actively due
      const isTimeless = !c.term?.end_at || /default/i.test(c.term?.name || "");
      if (isTimeless && !c.is_favorite) {
        const hasRecentOrUpcomingDue = (assignmentsRaw || []).some(
          (a) => a.due_at && Math.abs(Date.parse(a.due_at) - nowMs) <= 45 * 24 * 3600_000
        );
        if (!hasRecentOrUpcomingDue) return;
      }
      activeCourseCount++;

      const subById = new Map();
      for (const a of assignmentsRaw || []) subById.set(a.id, a);

      const useWeighted = Boolean(
        c.apply_assignment_group_weights || (groupsRaw || []).some((g) => Number(g.group_weight) > 0)
      );

      let totalCoursePts = 0;
      for (const a of assignmentsRaw || []) {
        if (a.published !== false && !a.omit_from_final_grade && a.points_possible > 0) {
          totalCoursePts += Number(a.points_possible);
        }
      }

      const groupSummaries = [];
      const seenAssignmentIds = new Set();

      for (const g of groupsRaw || []) {
        const groupWeight = Number(g.group_weight || 0);
        const dropLowest = Number(g.rules?.drop_lowest || 0);
        const groupAssignments = (g.assignments || []).map((ga) => subById.get(ga.id) || ga);
        const eligiblePts = groupAssignments
          .filter((a) => a.published !== false && !a.omit_from_final_grade && a.points_possible > 0)
          .reduce((sum, a) => sum + Number(a.points_possible), 0);

        groupSummaries.push({
          id: g.id,
          name: g.name,
          weightPct: groupWeight,
          dropLowest,
          assignmentCount: groupAssignments.length,
        });

        for (const a of groupAssignments) {
          seenAssignmentIds.add(a.id);
          if (a.published === false) continue;
          const pts = Number(a.points_possible || 0);
          let gradeWeightPct = null;
          if (!a.omit_from_final_grade && pts > 0) {
            if (useWeighted && groupWeight > 0 && eligiblePts > 0) {
              gradeWeightPct = Math.round(((pts / eligiblePts) * groupWeight) * 10) / 10;
            } else if (!useWeighted && totalCoursePts > 0) {
              gradeWeightPct = Math.round(((pts / totalCoursePts) * 100) * 10) / 10;
            }
          }

          const submissionState = classifySubmission(a);
          assignmentCount++;
          records.push({
            id: `canvas|asgn|${c.id}|${a.id}`,
            accountId: "canvas",
            provider: "canvas",
            kind: "assignment",
            courseId: c.id,
            courseCode: c.course_code || c.name,
            courseName: c.name,
            assignmentId: a.id,
            title: a.name,
            dueAtMs: a.due_at ? Date.parse(a.due_at) : null,
            pointsPossible: pts,
            groupName: g.name || "",
            groupWeightPct: useWeighted ? groupWeight : null,
            dropLowest,
            gradeWeightPct,
            omitFromFinalGrade: Boolean(a.omit_from_final_grade),
            submissionState,
            late: Boolean(a.submission?.late),
            score: a.submission?.score ?? null,
            htmlUrl: a.html_url || `${origin}/courses/${c.id}/assignments/${a.id}`,
            descriptionText: htmlToText(a.description, 400),
          });
        }
      }

      // Catch any assignments not returned inside assignment_groups
      for (const a of assignmentsRaw || []) {
        if (seenAssignmentIds.has(a.id) || a.published === false) continue;
        const pts = Number(a.points_possible || 0);
        const gradeWeightPct =
          !useWeighted && !a.omit_from_final_grade && pts > 0 && totalCoursePts > 0
            ? Math.round(((pts / totalCoursePts) * 100) * 10) / 10
            : null;
        assignmentCount++;
        records.push({
          id: `canvas|asgn|${c.id}|${a.id}`,
          accountId: "canvas",
          provider: "canvas",
          kind: "assignment",
          courseId: c.id,
          courseCode: c.course_code || c.name,
          courseName: c.name,
          assignmentId: a.id,
          title: a.name,
          dueAtMs: a.due_at ? Date.parse(a.due_at) : null,
          pointsPossible: pts,
          groupName: "",
          groupWeightPct: null,
          dropLowest: 0,
          gradeWeightPct,
          omitFromFinalGrade: Boolean(a.omit_from_final_grade),
          submissionState: classifySubmission(a),
          late: Boolean(a.submission?.late),
          score: a.submission?.score ?? null,
          htmlUrl: a.html_url || `${origin}/courses/${c.id}/assignments/${a.id}`,
          descriptionText: htmlToText(a.description, 400),
        });
      }

      const enrollment = (c.enrollments || []).find((e) => e.type === "student") || c.enrollments?.[0] || null;
      const syllabusText = htmlToText(c.syllabus_body || "");
      const syllabusHash = syllabusText ? hashString(syllabusText) : "";

      records.push({
        id: `canvas|course|${c.id}`,
        accountId: "canvas",
        provider: "canvas",
        kind: "course",
        courseId: c.id,
        courseCode: c.course_code || c.name,
        courseName: c.name,
        currentScore: enrollment?.computed_current_score ?? null,
        currentGrade: enrollment?.computed_current_grade ?? null,
        applyWeights: useWeighted,
        groups: groupSummaries,
        syllabusText,
        syllabusHash,
        htmlUrl: `${origin}/courses/${c.id}`,
      });
    })
  );

  return { records, courseCount: activeCourseCount, assignmentCount };
}
