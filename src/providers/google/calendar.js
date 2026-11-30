// Google Calendar adapter.
//
// We re-pull a rolling window (yesterday-ish back PAST_DAYS, forward FUTURE_DAYS) on each
// sync instead of using syncTokens: syncTokens can't be combined with a time window, so
// they'd force us to download every event ever. The window is a handful of requests per
// calendar, well inside Calendar API quota even every 15 minutes.

import { googleFetch } from "../../auth/google-auth.js";
import { person, recordId } from "../../model/types.js";
import { stripHtml, startOfDay, DAY, calendarKey, isCalendarVisible } from "../../lib/util.js";

const API = "https://www.googleapis.com/calendar/v3";
const PAST_DAYS = 14; // for meeting prep ("last time you met with ...")
const FUTURE_DAYS = 14;
const SKIP_TYPES = new Set(["workingLocation"]);

const EVENT_FIELDS =
  "nextPageToken,items(id,iCalUID,status,summary,description,location,start,end,attendees," +
  "organizer,creator,hangoutLink,conferenceData/entryPoints,htmlLink,eventType,colorId)";

/** List all readable calendars on the Google account with visibility metadata. */
export async function listAccountCalendars(account) {
  const params = new URLSearchParams({
    minAccessRole: "reader",
    fields: "items(id,summary,summaryOverride,primary,selected,hidden,backgroundColor)",
  });
  const r = await googleFetch(account.id, `${API}/users/me/calendarList?${params}`);
  return (r.items || [])
    .map((c) => ({
      key: calendarKey(account.id, c.id),
      accountId: account.id,
      id: c.id,
      name: c.summaryOverride || c.summary || c.id,
      primary: Boolean(c.primary),
      selected: Boolean(c.selected),
      hidden: Boolean(c.hidden),
      defaultVisible: Boolean((c.primary || c.selected) && !c.hidden),
      color: c.backgroundColor || "",
    }))
    .sort(
      (a, b) =>
        Number(b.primary) - Number(a.primary) ||
        Number(b.defaultVisible) - Number(a.defaultVisible) ||
        a.name.localeCompare(b.name)
    );
}

const ZOOM_TEAMS = /https:\/\/(?:[\w-]+\.)?(?:zoom\.us\/[jw]\/|teams\.microsoft\.com\/l\/meetup-join\/|meet\.google\.com\/)[^\s"'<>)]+/i;

function joinUrl(ev) {
  if (ev.hangoutLink) return ev.hangoutLink;
  const video = ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video");
  if (video?.uri) return video.uri;
  const m = `${ev.location || ""} ${ev.description || ""}`.match(ZOOM_TEAMS);
  return m ? m[0] : null;
}

function parseWhen(w) {
  if (w?.dateTime) return { ms: Date.parse(w.dateTime), allDay: false };
  if (w?.date) {
    const [y, m, d] = w.date.split("-").map(Number);
    return { ms: new Date(y, m - 1, d).getTime(), allDay: true }; // local midnight
  }
  return { ms: 0, allDay: false };
}

/** @returns {import("../../model/types.js").CalendarEvent} */
export function normalizeEvent(account, cal, ev) {
  const me = account.email.toLowerCase();
  const start = parseWhen(ev.start);
  const end = parseWhen(ev.end);
  const attendees = (ev.attendees || [])
    .filter((a) => !a.resource)
    .map((a) => ({
      email: (a.email || "").toLowerCase(),
      name: a.displayName || "",
      response: a.responseStatus || "needsAction",
      self: Boolean(a.self) || (a.email || "").toLowerCase() === me,
      organizer: Boolean(a.organizer),
      optional: Boolean(a.optional),
    }));
  const self = attendees.find((a) => a.self);
  const organizerEmail = (ev.organizer?.email || "").toLowerCase();
  const iOwn = !attendees.length || organizerEmail === me || ev.organizer?.self;

  return {
    id: recordId(account.id, cal.id, ev.id),
    accountId: account.id,
    provider: "google",
    calendarId: cal.id,
    calendarName: cal.summaryOverride || cal.summary || "",
    eventId: ev.id,
    iCalUID: ev.iCalUID || ev.id,
    title: ev.summary || "(no title)",
    startMs: start.ms,
    endMs: end.ms,
    allDay: start.allDay,
    location: ev.location || "",
    description: stripHtml(ev.description || "").slice(0, 2000),
    attendees,
    organizer: ev.organizer ? person(ev.organizer.displayName, ev.organizer.email) : null,
    myResponse: self ? self.response : iOwn ? "owner" : "needsAction",
    meetUrl: joinUrl(ev),
    webUrl: ev.htmlLink
      ? `${ev.htmlLink}${ev.htmlLink.includes("?") ? "&" : "?"}authuser=${encodeURIComponent(account.email)}`
      : "https://calendar.google.com/",
    color: cal.backgroundColor || "",
    type: ev.eventType || "default",
  };
}

async function listEvents(account, cal, timeMin, timeMax) {
  const out = [];
  let pageToken;
  do {
    const params = new URLSearchParams({
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
      fields: EVENT_FIELDS,
    });
    if (pageToken) params.set("pageToken", pageToken);
    const r = await googleFetch(account.id, `${API}/calendars/${encodeURIComponent(cal.id)}/events?${params}`);
    out.push(...(r.items || []));
    pageToken = r.nextPageToken;
  } while (pageToken);
  return out;
}

/** All events in the window across the account's enabled calendars. */
export async function syncWindow(account, now = new Date(), { calendarVisibility = {} } = {}) {
  const timeMin = new Date(startOfDay(now).getTime() - PAST_DAYS * DAY);
  const timeMax = new Date(startOfDay(now).getTime() + (FUTURE_DAYS + 1) * DAY);
  const calendarList = await listAccountCalendars(account);
  const calendars = calendarList.filter((c) => isCalendarVisible(c.key, calendarVisibility, c.defaultVisible));
  const events = [];
  for (const cal of calendars) {
    const rawCal = { id: cal.id, summary: cal.name, backgroundColor: cal.color };
    for (const ev of await listEvents(account, rawCal, timeMin, timeMax)) {
      if (ev.status === "cancelled" || SKIP_TYPES.has(ev.eventType)) continue;
      events.push(normalizeEvent(account, rawCal, ev));
    }
  }
  return { events, calendars: calendars.length, calendarList };
}
