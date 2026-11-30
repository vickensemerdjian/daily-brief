// Data inspector: shows exactly what the sync layer has cached, merged across accounts.
// Phase 2 "done when": raw merged inbox and calendar viewable here.

import { call } from "../lib/messaging.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const DAY = 86400000;

let tab = "status";
let status = null;
const cache = {};

// ---------- formatting ----------

const PALETTE = ["#6e56cf", "#0090ff", "#12a594", "#e5484d", "#f76b15", "#d6409f"];
function acctColor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
const acct = (id) => `<span class="acct" style="background:${acctColor(id)}">${esc(id.split(":")[1]?.split("@")[0] || id)}</span>`;
const tag = (t, hot) => `<span class="tag${hot ? " hot" : ""}">${esc(t)}</span>`;
const who = (p) => esc(p?.name || p?.email || "");

function ago(ms) {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function shortDate(ms) {
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// ---------- data ----------

async function load(store, opts = {}) {
  if (!cache[store]) cache[store] = await call("data:list", { store, ...opts });
  return cache[store];
}

function matches(obj, q) {
  if (!q) return true;
  return JSON.stringify(obj).toLowerCase().includes(q.toLowerCase());
}

// ---------- views ----------

function renderStatus() {
  if (!status) return `<p class="empty">Loading…</p>`;
  if (!status.accounts.length) return `<p class="empty">No accounts connected. Open Settings to connect Gmail.</p>`;
  const sources = Object.keys(status.accounts[0].sources);
  return `<table>
    <tr><th>Account</th><th>Source</th><th class="num">Items</th><th>Mode</th><th>Last success</th><th class="num">Took</th><th>Error</th></tr>
    ${status.accounts
      .map((a) =>
        sources
          .map((s, i) => {
            const st = a.sources[s] || {};
            return `<tr>
              <td>${i === 0 ? `${acct(a.id)} ${a.needsReconnect ? tag("reconnect", true) : ""}` : ""}</td>
              <td>${esc(s)}</td>
              <td class="num">${st.count ?? "–"}</td>
              <td class="muted">${esc(st.mode || "")}</td>
              <td class="${st.error ? "" : "okc"}">${ago(st.lastSuccessAt)}</td>
              <td class="num muted">${st.durationMs != null ? `${(st.durationMs / 1000).toFixed(1)}s` : ""}</td>
              <td class="err">${esc(st.error || "")}</td>
            </tr>`;
          })
          .join("")
      )
      .join("")}
  </table>`;
}

async function renderThreads() {
  const q = $("q").value;
  const inboxOnly = $("inbox-only").checked;
  const hideNoise = $("hide-noise").checked;
  const rows = (await load("threads")).filter(
    (t) =>
      (!inboxOnly || t.inInbox) &&
      (!hideNoise || !["promotions", "social"].includes(t.category)) &&
      matches({ s: t.subject, f: t.from, p: t.participants, n: t.snippet }, q)
  );
  if (!rows.length) return `<p class="empty">No threads match.</p>`;
  return `<ul class="list">${rows
    .map(
      (t) => `<li class="${t.unread ? "unread" : ""}">
        <span class="when">${shortDate(t.lastMessageAt)}</span>
        <div>
          <div class="title"><a href="${esc(t.webUrl)}" target="_blank">${esc(t.subject)}</a></div>
          <div class="sub">${t.lastFromMe ? "You" : who(t.from)}${t.messageCount > 1 ? ` (${t.messageCount})` : ""}: ${esc(t.snippet)}</div>
        </div>
        <div class="meta">${acct(t.accountId)}${tag(t.category)}${t.important ? tag("important", true) : ""}${
          t.starred ? tag("★") : ""
        }${t.lastFromMe ? tag("awaiting reply") : ""}${t.inInbox ? "" : tag("archived")}</div>
      </li>`
    )
    .join("")}</ul>`;
}

async function renderEvents() {
  const q = $("q").value;
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const all = await load("events", { fromMs: from.getTime() - DAY, toMs: from.getTime() + 8 * DAY });

  // The same meeting on both calendars shares an iCalUID: show it once with both accounts.
  const merged = new Map();
  for (const e of all) {
    const key = `${e.iCalUID}|${e.startMs}`;
    if (merged.has(key)) merged.get(key).accounts.add(e.accountId);
    else merged.set(key, { ...e, accounts: new Set([e.accountId]) });
  }
  const rows = [...merged.values()].filter(
    (e) => e.endMs >= from.getTime() && matches({ t: e.title, a: e.attendees, l: e.location }, q)
  );
  if (!rows.length) return `<p class="empty">No events in the next 7 days.</p>`;

  let html = "";
  let lastDay = "";
  for (const e of rows) {
    const day = new Date(Math.max(e.startMs, from.getTime())).toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
    if (day !== lastDay) {
      html += `${lastDay ? "</ul>" : ""}<h4 class="day">${esc(day)}</h4><ul class="list">`;
      lastDay = day;
    }
    const others = e.attendees.filter((a) => !a.self);
    html += `<li class="${e.myResponse === "declined" ? "done" : ""}">
      <span class="when">${e.allDay ? "All day" : `${time(e.startMs)}–${time(e.endMs)}`}</span>
      <div>
        <div class="title"><a href="${esc(e.webUrl)}" target="_blank">${esc(e.title)}</a></div>
        <div class="sub">${esc(e.calendarName)}${others.length ? ` · ${others.length} guest${others.length > 1 ? "s" : ""}: ${others.slice(0, 4).map(who).join(", ")}${others.length > 4 ? "…" : ""}` : ""}${e.location ? ` · ${esc(e.location)}` : ""}</div>
      </div>
      <div class="meta">${[...e.accounts].map(acct).join("")}${e.meetUrl ? `<a class="tag" href="${esc(e.meetUrl)}" target="_blank">join</a>` : ""}${
        ["needsAction", "tentative"].includes(e.myResponse) ? tag(e.myResponse === "needsAction" ? "RSVP?" : "maybe", true) : ""
      }${e.type !== "default" ? tag(e.type) : ""}</div>
    </li>`;
  }
  return html + "</ul>";
}

async function renderTasks() {
  const q = $("q").value;
  const rows = (await load("tasks")).filter((t) => matches({ t: t.title, n: t.notes, l: t.listTitle }, q));
  if (!rows.length) return `<p class="empty">No tasks.</p>`;
  const now = Date.now();
  return `<ul class="list">${rows
    .map((t) => {
      const overdue = !t.completed && t.dueMs && t.dueMs < now - DAY;
      return `<li class="${t.completed ? "done" : ""}">
        <span class="when">${t.dueMs ? new Date(t.dueMs).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" }) : "no date"}</span>
        <div><div class="title"><a href="${esc(t.webUrl)}" target="_blank">${esc(t.title)}</a></div>
          ${t.notes ? `<div class="sub">${esc(t.notes)}</div>` : ""}</div>
        <div class="meta">${acct(t.accountId)}${tag(t.listTitle)}${overdue ? tag("overdue", true) : ""}</div>
      </li>`;
    })
    .join("")}</ul>`;
}

async function renderDocs() {
  const q = $("q").value;
  const rows = (await load("docs")).filter((d) => matches({ t: d.title, o: d.owners, s: d.sharedBy }, q));
  if (!rows.length) return `<p class="empty">No recent docs.</p>`;
  return `<ul class="list">${rows
    .map(
      (d) => `<li>
        <span class="when">${shortDate(Math.max(d.modifiedAt || 0, d.sharedWithMeAt || 0))}</span>
        <div><div class="title"><a href="${esc(d.webUrl)}" target="_blank">${esc(d.title)}</a></div>
          <div class="sub">${d.sharedBy ? `Shared by ${who(d.sharedBy)} · ` : ""}${d.lastModifiedBy ? `Edited by ${who(d.lastModifiedBy)}` : ""}</div></div>
        <div class="meta">${acct(d.accountId)}${tag(d.kind)}${d.reasons.map((r) => tag(r)).join("")}</div>
      </li>`
    )
    .join("")}</ul>`;
}

async function renderPeople() {
  const q = $("q").value;
  const rows = (await load("people")).filter((p) => matches(p, q));
  if (!rows.length) return `<p class="empty">No contacts.</p>`;
  return `<table><tr><th>Name</th><th>Email</th><th>Account</th></tr>${rows
    .slice(0, 500)
    .map((p) => `<tr><td>${esc(p.name)}</td><td class="muted">${esc(p.email)}</td><td>${acct(p.accountId)}</td></tr>`)
    .join("")}</table>${rows.length > 500 ? `<p class="muted">Showing 500 of ${rows.length}.</p>` : ""}`;
}

const VIEWS = { status: renderStatus, threads: renderThreads, events: renderEvents, tasks: renderTasks, docs: renderDocs, people: renderPeople };

async function render() {
  $("filters").hidden = tab === "status";
  $("inbox-only-wrap").hidden = $("hide-noise-wrap").hidden = tab !== "threads";
  try {
    $("view").innerHTML = await VIEWS[tab]();
  } catch (e) {
    $("view").innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

function renderSummary() {
  if (!status) return;
  const c = status.counts;
  $("summary").textContent = status.syncing
    ? "Syncing…"
    : `Last sync ${ago(status.lastSyncAt)} · ${c.threads} threads · ${c.events} events · ${c.tasks} tasks · ${c.docs} docs · ${c.people} contacts`;
  for (const b of document.querySelectorAll("#tabs button")) {
    const n = c[b.dataset.tab];
    b.dataset.label ||= b.textContent;
    b.innerHTML = `${esc(b.dataset.label)}${n != null ? `<span class="n">${n}</span>` : ""}`;
  }
}

async function refresh() {
  status = await call("sync:status");
  for (const k of Object.keys(cache)) delete cache[k];
  renderSummary();
  await render();
}

async function runSync(full) {
  for (const b of [$("sync"), $("full")]) b.disabled = true;
  $("summary").textContent = full ? "Full resync… (first run can take ~30s)" : "Syncing…";
  try {
    status = await call("sync:run", { full });
  } catch (e) {
    $("summary").textContent = e.message;
  } finally {
    for (const b of [$("sync"), $("full")]) b.disabled = false;
  }
  await refresh();
}

// ---------- wiring ----------

$("tabs").onclick = (e) => {
  const b = e.target.closest("button[data-tab]");
  if (!b) return;
  tab = b.dataset.tab;
  document.querySelectorAll("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
  render();
};
let debounce;
$("q").oninput = () => {
  clearTimeout(debounce);
  debounce = setTimeout(render, 150);
};
$("inbox-only").onchange = $("hide-noise").onchange = render;
$("sync").onclick = () => runSync(false);
$("full").onclick = () => runSync(true);

await refresh();
