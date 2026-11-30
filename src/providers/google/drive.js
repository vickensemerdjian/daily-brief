// Google Drive adapter: files recently modified (by anyone) and files recently shared
// with the user. Comments / @mentions come in Phase 4.

import { googleFetch } from "../../auth/google-auth.js";
import { person, recordId } from "../../model/types.js";
import { DAY, mapLimit } from "../../lib/util.js";

const API = "https://www.googleapis.com/drive/v3/files";
const RECENT_DAYS = 14;
const SHARED_DAYS = 30;
const NOT_FOLDER = "mimeType != 'application/vnd.google-apps.folder'";

const FILE_FIELDS =
  "files(id,name,mimeType,webViewLink,iconLink,modifiedTime,modifiedByMeTime,viewedByMeTime," +
  "sharedWithMeTime,starred,owners(displayName,emailAddress),lastModifyingUser(displayName,emailAddress)," +
  "sharingUser(displayName,emailAddress))";

const KIND = [
  [/document$/, "doc"],
  [/spreadsheet$/, "sheet"],
  [/presentation$/, "slides"],
  [/form$/, "form"],
  [/pdf$/, "pdf"],
  [/^image\//, "image"],
];

const ts = (s) => (s ? Date.parse(s) : null);
const who = (u) => (u ? person(u.displayName, u.emailAddress) : null);

/** @returns {import("../../model/types.js").DocRef} */
export function normalizeFile(account, f, reason) {
  return {
    id: recordId(account.id, f.id),
    accountId: account.id,
    provider: "google",
    fileId: f.id,
    title: f.name || "(untitled)",
    mimeType: f.mimeType,
    kind: (KIND.find(([re]) => re.test(f.mimeType)) || [null, "file"])[1],
    webUrl: f.webViewLink || `https://drive.google.com/open?id=${f.id}`,
    iconUrl: f.iconLink || null,
    modifiedAt: ts(f.modifiedTime),
    modifiedByMeAt: ts(f.modifiedByMeTime),
    viewedByMeAt: ts(f.viewedByMeTime),
    sharedWithMeAt: ts(f.sharedWithMeTime),
    sharedBy: who(f.sharingUser),
    lastModifiedBy: who(f.lastModifyingUser),
    owners: (f.owners || []).map(who),
    starred: Boolean(f.starred),
    reasons: [reason],
    comments: [],
    mentionsMe: false,
  };
}

async function fetchComments(account, fileId, cutoffMs) {
  try {
    const params = new URLSearchParams({
      pageSize: "20",
      fields: "comments(id,content,resolved,createdTime,author(displayName,emailAddress))",
    });
    const r = await googleFetch(account.id, `${API}/${fileId}/comments?${params}`);
    const meEmail = account.email.toLowerCase();
    const meName = (account.name || "").toLowerCase().split(" ")[0];
    return (r.comments || [])
      .filter((c) => !c.resolved && Date.parse(c.createdTime) >= cutoffMs)
      .map((c) => {
        const text = (c.content || "").trim();
        const lower = text.toLowerCase();
        const mentionsMe =
          lower.includes(`@${meEmail}`) ||
          lower.includes(`+${meEmail}`) ||
          (meName.length >= 3 && new RegExp(`[@+]${meName}\\b`, "i").test(text));
        return {
          id: c.id,
          author: who(c.author),
          content: text.slice(0, 240),
          createdAt: ts(c.createdTime),
          mentionsMe,
        };
      });
  } catch {
    return [];
  }
}

async function query(account, q, orderBy, pageSize) {
  const params = new URLSearchParams({ q, orderBy, pageSize: String(pageSize), fields: FILE_FIELDS });
  return (await googleFetch(account.id, `${API}?${params}`)).files || [];
}

export async function syncRecent(account, now = Date.now()) {
  const since = (days) => new Date(now - days * DAY).toISOString();
  const recent = await query(
    account,
    `trashed = false and ${NOT_FOLDER} and modifiedTime > '${since(RECENT_DAYS)}'`,
    "modifiedTime desc",
    50
  );
  const shared = await query(
    account,
    `sharedWithMe = true and trashed = false and ${NOT_FOLDER}`,
    "sharedWithMeTime desc",
    30
  );

  const byId = new Map();
  for (const f of recent) byId.set(f.id, normalizeFile(account, f, "recent"));
  const sharedCutoff = now - SHARED_DAYS * DAY;
  for (const f of shared) {
    if (!f.sharedWithMeTime || Date.parse(f.sharedWithMeTime) < sharedCutoff) continue;
    const existing = byId.get(f.id);
    if (existing) existing.reasons.push("shared");
    else byId.set(f.id, normalizeFile(account, f, "shared"));
  }
  const docs = [...byId.values()];
  const commentTargets = docs.filter((d) => ["doc", "sheet", "slides"].includes(d.kind)).slice(0, 10);
  const cutoff = now - RECENT_DAYS * DAY;
  await mapLimit(commentTargets, 4, async (doc) => {
    const comments = await fetchComments(account, doc.fileId, cutoff);
    if (comments.length) {
      doc.comments = comments;
      doc.mentionsMe = comments.some((c) => c.mentionsMe);
    }
  });
  return { docs };
}

export function parseOpenTodoItems(text = "") {
  const items = [];
  let section = "";
  let inDoneSection = false;
  let stack = []; // [{ indent, item }]
  let skippedIndent = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const indent = rawLine.match(/^([ \t]*)/)[1].replace(/\t/g, "    ").length;
    const line = rawLine.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;

    // Markdown or plain section headings (e.g. "## Done", "Completed:")
    const heading = line.match(/^#{1,6}\s+(.+)$/) || line.match(/^([A-Za-z][A-Za-z0-9 &/-]{1,30}):$/);
    if (heading) {
      section = heading[1].trim();
      inDoneSection = /^(done|completed|finished|archive)\b/i.test(section);
      stack = [];
      skippedIndent = null;
      continue;
    }
    if (inDoneSection) continue;

    if (skippedIndent !== null) {
      if (indent > skippedIndent) continue;
      skippedIndent = null;
    }

    // Skip checked / completed / strikethrough items (and their nested children)
    if (/^([-*•◦▪▫‣⁃]\s*)?\[[xX]\]/.test(line) || /^[☑✅✓✔]/.test(line) || /^~~.+~~$/.test(line)) {
      skippedIndent = indent;
      continue;
    }

    const cleaned = line
      .replace(/^([-*•◦▪▫‣⁃]|\d+[.)])\s*/, "")
      .replace(/^(\[\s*\]|☐)\s*/, "")
      .replace(/\s*\[Parent\]\s*/gi, " ")
      .trim();
    if (!cleaned) continue;

    while (stack.length && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const item = { title: cleaned, section, children: [] };
    if (stack.length) {
      stack[stack.length - 1].item.children.push(item);
    } else {
      items.push(item);
    }
    stack.push({ indent, item });
  }
  return items;
}

export function extractDriveFileId(urlOrId = "") {
  const s = urlOrId.trim();
  if (!s) return null;
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{10,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9_-]{10,}$/.test(s) ? s : null;
}

/** Read a pinned Drive file (e.g. a personal to-do list) across connected Google accounts. */
export async function readPinnedDoc(accounts, urlOrId) {
  const fileId = extractDriveFileId(urlOrId);
  if (!fileId) return null;

  for (const account of accounts) {
    if (account.provider !== "google" || account.needsReconnect) continue;
    try {
      const meta = await googleFetch(
        account.id,
        `${API}/${fileId}?fields=id,name,mimeType,webViewLink,modifiedTime`
      );
      let text = "";
      if (meta.mimeType === "application/vnd.google-apps.document") {
        text = await googleFetch(account.id, `${API}/${fileId}/export?mimeType=text/plain`, { raw: true });
      } else if (meta.mimeType === "application/vnd.google-apps.spreadsheet") {
        text = await googleFetch(account.id, `${API}/${fileId}/export?mimeType=text/csv`, { raw: true });
      } else if (/^text\/|json|markdown/.test(meta.mimeType || "")) {
        text = await googleFetch(account.id, `${API}/${fileId}?alt=media`, { raw: true });
      }
      const trimmed = (text || "").trim().slice(0, 8000);
      return {
        id: meta.id,
        accountId: account.id,
        title: meta.name || "Pinned to-do list",
        mimeType: meta.mimeType,
        webUrl: meta.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
        modifiedAt: ts(meta.modifiedTime),
        text: trimmed,
        openItems: parseOpenTodoItems(trimmed),
      };
    } catch (err) {
      if (err.status === 404 || err.status === 403) continue; // try next account
      return { id: fileId, webUrl: `https://drive.google.com/file/d/${fileId}/view`, error: err.message };
    }
  }
  return {
    id: fileId,
    webUrl: `https://drive.google.com/file/d/${fileId}/view`,
    error: "File not accessible from connected accounts",
  };
}
