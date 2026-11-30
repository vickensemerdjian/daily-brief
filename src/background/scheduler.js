// Daily brief scheduling. One-shot alarm recomputed each time (handles DST correctly).
// If the machine was asleep at brief time, Firefox fires the missed alarm on wake,
// and onStartup catches the "browser was closed" case.

const ALARM = "daily-brief";
const SYNC_ALARM = "delta-sync";

export function todayKey(d = new Date()) {
  return d.toLocaleDateString("en-CA"); // YYYY-MM-DD in local time
}

function nextOccurrence(timeStr, from = new Date()) {
  const [h, m] = timeStr.split(":").map(Number);
  const next = new Date(from);
  next.setHours(h, m, 0, 0);
  if (next <= from) next.setDate(next.getDate() + 1);
  return next;
}

export async function scheduleDaily(timeStr) {
  const when = nextOccurrence(timeStr).getTime();
  await browser.alarms.create(ALARM, { when });
  await browser.alarms.create(SYNC_ALARM, { periodInMinutes: 15 });
  return when;
}

/** True if today's brief hasn't been built yet and we're past brief time. */
export async function isBriefDue(timeStr) {
  const { lastBriefDate } = await browser.storage.local.get("lastBriefDate");
  if (lastBriefDate === todayKey()) return false;
  const [h, m] = timeStr.split(":").map(Number);
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes() >= h * 60 + m;
}

export async function markBriefBuilt() {
  await browser.storage.local.set({ lastBriefDate: todayKey() });
}

export const ALARMS = { ALARM, SYNC_ALARM };
