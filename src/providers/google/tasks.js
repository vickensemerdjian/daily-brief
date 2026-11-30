// Google Tasks adapter. Task lists are small, so each sync re-pulls them in full.

import { googleFetch } from "../../auth/google-auth.js";
import { recordId } from "../../model/types.js";
import { DAY } from "../../lib/util.js";

const API = "https://tasks.googleapis.com/tasks/v1";
const KEEP_COMPLETED_DAYS = 7;
const MAX_PAGES = 5;

const ts = (s) => (s ? Date.parse(s) : null);

/** @returns {import("../../model/types.js").Task} */
export function normalizeTask(account, list, t) {
  return {
    id: recordId(account.id, t.id),
    accountId: account.id,
    provider: "google",
    listId: list.id,
    listTitle: list.title || "",
    taskId: t.id,
    title: t.title || "(untitled task)",
    notes: t.notes || "",
    dueMs: ts(t.due),
    completed: t.status === "completed",
    completedAt: ts(t.completed),
    updatedAt: ts(t.updated) || 0,
    parentId: t.parent ? recordId(account.id, t.parent) : null,
    webUrl: t.webViewLink || "https://tasks.google.com/",
  };
}

export async function syncAll(account, now = Date.now()) {
  const lists = (await googleFetch(account.id, `${API}/users/@me/lists?maxResults=100`)).items || [];
  const cutoff = now - KEEP_COMPLETED_DAYS * DAY;
  const tasks = [];
  for (const list of lists) {
    let pageToken;
    let pages = 0;
    do {
      const params = new URLSearchParams({
        maxResults: "100",
        showCompleted: "true",
        showHidden: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const r = await googleFetch(account.id, `${API}/lists/${encodeURIComponent(list.id)}/tasks?${params}`);
      for (const t of r.items || []) {
        if (t.deleted || !t.title?.trim()) continue;
        const task = normalizeTask(account, list, t);
        if (task.completed && (task.completedAt || 0) < cutoff) continue;
        tasks.push(task);
      }
      pageToken = r.nextPageToken;
    } while (pageToken && ++pages < MAX_PAGES);
  }
  return { tasks, lists: lists.length };
}
