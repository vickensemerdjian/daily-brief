// IndexedDB cache for synced data. Lives in the extension origin, so the background
// page owns it; UI pages read it through messaging (src/lib/messaging.js).
//
// Stores: threads, events, tasks, docs, people (keyPath "id", index "accountId")
//         sync (keyPath "key" = "<accountId>|<source>"): cursors + last-run status

const DB_NAME = "morning-brief";
const DB_VERSION = 4;
const DATA_STORES = ["threads", "events", "tasks", "docs", "people", "canvas"];

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of DATA_STORES) {
        if (!db.objectStoreNames.contains(name)) {
          const s = db.createObjectStore(name, { keyPath: "id" });
          s.createIndex("accountId", "accountId");
        }
      }
      const threads = req.transaction.objectStore("threads");
      if (!threads.indexNames.contains("lastMessageAt")) threads.createIndex("lastMessageAt", "lastMessageAt");
      const events = req.transaction.objectStore("events");
      if (!events.indexNames.contains("startMs")) events.createIndex("startMs", "startMs");
      if (!db.objectStoreNames.contains("sync")) db.createObjectStore("sync", { keyPath: "key" });
      if (!db.objectStoreNames.contains("triage")) db.createObjectStore("triage", { keyPath: "id" });
      if (!db.objectStoreNames.contains("briefs")) db.createObjectStore("briefs", { keyPath: "dateKey" });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

const done = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });

const result = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** All records in a store, optionally for one account. */
export async function getAll(store, { accountId } = {}) {
  const db = await open();
  const s = db.transaction(store).objectStore(store);
  return result(accountId ? s.index("accountId").getAll(accountId) : s.getAll());
}

/** Records whose indexed field is within [lower, upper]. */
export async function getRange(store, index, lower, upper) {
  const db = await open();
  const range = IDBKeyRange.bound(lower, upper);
  return result(db.transaction(store).objectStore(store).index(index).getAll(range));
}

export async function get(store, id) {
  const db = await open();
  return result(db.transaction(store).objectStore(store).get(id));
}

export async function putMany(store, items) {
  if (!items.length) return;
  const db = await open();
  const tx = db.transaction(store, "readwrite");
  const s = tx.objectStore(store);
  for (const item of items) s.put(item);
  await done(tx);
}

export async function deleteMany(store, ids) {
  if (!ids.length) return;
  const db = await open();
  const tx = db.transaction(store, "readwrite");
  const s = tx.objectStore(store);
  for (const id of ids) s.delete(id);
  await done(tx);
}

/**
 * Make the account's records in `store` exactly `items` (one atomic transaction).
 * Use for sources we re-pull in full each sync (calendar window, tasks, docs, people).
 */
export async function replaceForAccount(store, accountId, items) {
  const db = await open();
  const tx = db.transaction(store, "readwrite");
  const s = tx.objectStore(store);
  const keep = new Set(items.map((i) => i.id));
  const req = s.index("accountId").getAllKeys(accountId);
  req.onsuccess = () => {
    for (const key of req.result) if (!keep.has(key)) s.delete(key);
    for (const item of items) s.put(item);
  };
  await done(tx);
}

/** Remove everything cached for an account (on disconnect). */
export async function clearAccount(accountId) {
  const db = await open();
  const tx = db.transaction([...DATA_STORES, "sync", "triage"], "readwrite");
  for (const name of DATA_STORES) {
    const s = tx.objectStore(name);
    const req = s.index("accountId").getAllKeys(accountId);
    req.onsuccess = () => req.result.forEach((k) => s.delete(k));
  }
  for (const name of ["sync", "triage"]) {
    const s = tx.objectStore(name);
    const req = s.getAllKeys();
    req.onsuccess = () => req.result.filter((k) => k.startsWith(`${accountId}|`)).forEach((k) => s.delete(k));
  }
  await done(tx);
}

export async function counts() {
  const db = await open();
  const tx = db.transaction(DATA_STORES);
  const out = {};
  await Promise.all(DATA_STORES.map(async (n) => (out[n] = await result(tx.objectStore(n).count()))));
  return out;
}

// ---------- sync state ----------

export async function getSyncState(accountId, source) {
  return (await get("sync", `${accountId}|${source}`)) || { key: `${accountId}|${source}`, accountId, source };
}

export async function patchSyncState(accountId, source, patch) {
  const cur = await getSyncState(accountId, source);
  const next = { ...cur, ...patch };
  await putMany("sync", [next]);
  return next;
}

export async function allSyncState() {
  return getAll("sync");
}

// ---------- dated brief history (last 5 days) ----------

const MAX_BRIEF_DAYS = 5;

export function briefCutoffKey(days = MAX_BRIEF_DAYS, now = new Date()) {
  const d = new Date(now);
  d.setDate(d.getDate() - (days - 1));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export async function pruneOldBriefs(days = MAX_BRIEF_DAYS) {
  const dates = await listBriefDates();
  const cutoff = briefCutoffKey(days);
  const stale = dates.filter((k, idx) => idx >= days || k < cutoff);
  if (stale.length) await deleteMany("briefs", stale);
  return dates.filter((k, idx) => idx < days && k >= cutoff);
}

export async function saveBrief(brief) {
  await putMany("briefs", [brief]);
  await pruneOldBriefs();
  return brief;
}

export async function getBrief(dateKey) {
  return get("briefs", dateKey);
}

export async function listBriefDates() {
  const all = await getAll("briefs");
  return all.map((b) => b.dateKey).sort((a, b) => b.localeCompare(a));
}

export async function latestBrief() {
  const dates = await listBriefDates();
  return dates.length ? getBrief(dates[0]) : null;
}

// ---------- persistent checkmarks / archived items ----------

export async function getArchivedItems() {
  const row = await get("sync", "app|archivedItems");
  return row?.items || {};
}

export async function saveArchivedItems(items) {
  await putMany("sync", [{ key: "app|archivedItems", items: items || {} }]);
}
