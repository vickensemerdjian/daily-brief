// Small shared helpers (no dependencies).

/** Run fn over items with at most `limit` in flight. Results keep input order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decode the HTML entities Gmail puts in snippets (&#39; &amp; ...). */
export function decodeEntities(s = "") {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Rough HTML -> text for event descriptions. */
export function stripHtml(s = "") {
  return decodeEntities(
    s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Parse an RFC 5322 address list: `"Doe, Jane" <jane@x.com>, bob@y.com, Team <t@z.org>`.
 * Returns [{ name, email }] with lowercase emails.
 */
export function parseAddressList(header = "") {
  const parts = [];
  let cur = "";
  let quoted = false;
  let angle = 0;
  for (const ch of header) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") angle++;
    else if (!quoted && ch === ">") angle = Math.max(0, angle - 1);
    if (ch === "," && !quoted && angle === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);

  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const m = p.match(/^(.*)<([^>]+)>\s*$/);
      const email = (m ? m[2] : p).trim().toLowerCase();
      const name = m ? m[1].trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"').trim() : "";
      return { name, email };
    })
    .filter((a) => a.email.includes("@"));
}

export const DAY = 24 * 60 * 60 * 1000;

export function startOfDay(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** Fast non-cryptographic hash (FNV-1a 32-bit hex) for content-hash caching. */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/**
 * Firefox suspends an idle MV3 event page after ~30s, and in-flight fetch() calls don't
 * reset the timer, but extension API calls do. Call the returned function when done.
 */
export function keepAlive() {
  const t = setInterval(() => browser.runtime.getPlatformInfo().catch(() => {}), 10_000);
  return () => clearInterval(t);
}

const AUTOMATED_BRIEF_SUBJECT_RE = /^(?:(?:re|fwd?):\s*)*morning brief\s*[—–-]\s*\d{4}-\d{2}-\d{2}\b/i;

function isGrokBotAddress(email = "", extraAddress = "") {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return false;
  const extra = String(extraAddress || "").trim().toLowerCase();
  return e.endsWith("@mail.grokbot.com") || (Boolean(extra) && e === extra);
}

/** True for Morning Brief's own automated digest emails that must never re-enter brief analysis. */
export function isAutomatedBriefThread(item, { digestEmail = "" } = {}) {
  if (!item || typeof item !== "object") return false;
  if (AUTOMATED_BRIEF_SUBJECT_RE.test(String(item.subject || "").trim())) return true;
  if (isGrokBotAddress(item.from?.email, digestEmail) || isGrokBotAddress(item.to?.email, digestEmail)) return true;
  for (const p of item.participants || []) {
    if (isGrokBotAddress(p?.email, digestEmail)) return true;
  }
  for (const m of item.messages || []) {
    if (isGrokBotAddress(m?.from?.email, digestEmail)) return true;
    const toList = Array.isArray(m?.to) ? m.to : parseAddressList(String(m?.to || ""));
    if (toList.some((r) => isGrokBotAddress(r?.email, digestEmail))) return true;
  }
  return false;
}

function normBriefTitle(s = "") {
  return String(s)
    .toLowerCase()
    .replace(/\[det\s*105\]/gi, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Strip/repair any items in a brief that originated from automated Grok Bot digest emails.
 * Returns { brief, changed, removedThreadIds }.
 */
export function sanitizeBrief(brief) {
  if (!brief || typeof brief !== "object" || brief.status === "empty") {
    return { brief, changed: false, removedThreadIds: [] };
  }

  let changed = false;
  const badIds = new Set();
  const badUrls = new Set();
  const removedThreadIds = new Set();

  const cleanSuspenses = [];
  for (const s of brief.suspenses || []) {
    if (isAutomatedBriefThread(s)) {
      changed = true;
      if (s.id) badIds.add(s.id);
      if (s.threadId) removedThreadIds.add(s.threadId);
      if (s.webUrl) badUrls.add(s.webUrl);
      continue;
    }
    cleanSuspenses.push(s);
  }

  const isPollutedRef = (item) =>
    !item ||
    badIds.has(item.id) ||
    badIds.has(item.sourceId) ||
    (item.webUrl && badUrls.has(item.webUrl)) ||
    isAutomatedBriefThread(item);

  const usedPriorityIds = new Set(
    (brief.priorities || []).filter((p) => !isPollutedRef(p)).map((p) => p.id)
  );
  const cleanPriorities = [];
  for (const p of brief.priorities || []) {
    if (!isPollutedRef(p)) {
      cleanPriorities.push(p);
      continue;
    }
    changed = true;
    const pNorm = normBriefTitle(p.title);
    const replacement =
      pNorm.length >= 6
        ? cleanSuspenses.find((s) => {
            if (usedPriorityIds.has(s.id)) return false;
            const sNorm = normBriefTitle(s.title);
            return sNorm.length >= 6 && (pNorm === sNorm || pNorm.includes(sNorm) || sNorm.includes(pNorm));
          })
        : null;
    if (replacement) {
      usedPriorityIds.add(replacement.id);
      cleanPriorities.push({
        ...p,
        id: replacement.id,
        sourceId: replacement.id,
        webUrl: replacement.webUrl,
        accountId: replacement.accountId,
        isOutlook: false,
      });
    }
  }

  const filterList = (list) => {
    const out = [];
    for (const item of list || []) {
      if (isPollutedRef(item)) {
        changed = true;
        if (item.threadId) removedThreadIds.add(item.threadId);
        if (item.id && String(item.id).includes("|")) removedThreadIds.add(item.id);
        continue;
      }
      out.push(item);
    }
    return out;
  };

  let cleanInbox = brief.inbox;
  if (brief.inbox) {
    const needsReply = filterList(brief.inbox.needsReply);
    const fyi = filterList(brief.inbox.fyi);
    cleanInbox = { ...brief.inbox, needsReply, fyi };
  }

  let cleanSlipped = brief.slipped;
  if (brief.slipped) {
    const unanswered = filterList(brief.slipped.unanswered);
    const waitingOnReply = filterList(brief.slipped.waitingOnReply);
    cleanSlipped = { ...brief.slipped, unanswered, waitingOnReply };
  }

  let cleanTimeline = brief.timeline;
  if (Array.isArray(brief.timeline)) {
    cleanTimeline = brief.timeline.map((ev) => {
      if (!ev?.prep?.threads?.length) return ev;
      const threads = filterList(ev.prep.threads);
      if (threads.length === ev.prep.threads.length) return ev;
      return { ...ev, prep: { ...ev.prep, threads } };
    });
  }

  if (!changed) return { brief, changed: false, removedThreadIds: [] };

  return {
    brief: {
      ...brief,
      suspenses: brief.suspenses ? cleanSuspenses : brief.suspenses,
      priorities: brief.priorities ? cleanPriorities : brief.priorities,
      inbox: cleanInbox,
      slipped: cleanSlipped,
      timeline: cleanTimeline,
    },
    changed: true,
    removedThreadIds: [...removedThreadIds],
  };
}

/** Account-scoped identifier for calendar visibility preferences. */
export function calendarKey(accountId = "", calendarId = "") {
  return `${accountId}|${calendarId}`;
}

/**
 * Determine whether a calendar catalog entry or synced CalendarEvent should be shown
 * given `calendarVisibility` (`{ "<accountId>|<calendarId>": boolean }`).
 */
export function isCalendarVisible(calOrEvent, visibilityMap = {}, defaultVisible = true) {
  const map = visibilityMap && typeof visibilityMap === "object" ? visibilityMap : {};
  if (typeof calOrEvent === "string") {
    return Object.prototype.hasOwnProperty.call(map, calOrEvent) ? Boolean(map[calOrEvent]) : Boolean(defaultVisible);
  }
  if (!calOrEvent || typeof calOrEvent !== "object") return Boolean(defaultVisible);
  const accountId = calOrEvent.accountId || "";
  const calId = calOrEvent.calendarId ?? calOrEvent.id ?? "";
  const key = calendarKey(accountId, calId);
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    return Boolean(map[key]);
  }
  if (calId === "primary" && accountId.startsWith("google:")) {
    const primaryKey = calendarKey(accountId, accountId.slice("google:".length));
    if (Object.prototype.hasOwnProperty.call(map, primaryKey)) {
      return Boolean(map[primaryKey]);
    }
  }
  return Boolean(defaultVisible);
}

const TRANSIENT_AI_ERROR_RE =
  /timed?\s*out|timeout|aborted|network connection was lost|not connected to the internet|internet connection appears to be offline|failed to fetch|load failed|connection reset|econnreset|etimedout|socket hang up/i;

/** True when an AI request failed due to a timeout or transient network interruption. */
export function isTransientAiError(errOrMsg) {
  if (!errOrMsg) return false;
  if (typeof errOrMsg === "object" && (errOrMsg.name === "TimeoutError" || errOrMsg.name === "AbortError")) {
    return true;
  }
  const msg = typeof errOrMsg === "string" ? errOrMsg : String(errOrMsg.message || "");
  return TRANSIENT_AI_ERROR_RE.test(msg);
}
