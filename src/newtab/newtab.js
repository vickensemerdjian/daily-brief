import { call } from "../lib/messaging.js";
import { resolveTheme, watchSystemTheme } from "../lib/sun.js";
import { isTransientAiError } from "../lib/util.js";

const $ = (id) => document.getElementById(id);
const setBgRefreshing = (active) => {
  const el = $("bg-refresh");
  if (el) el.hidden = !active;
};
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const DAY = 86400000;

const PALETTE = ["#6e56cf", "#0090ff", "#12a594", "#e5484d", "#f76b15", "#d6409f"];
const ARTWORKS = [
  {
    src: "art/chase-autumn.jpg",
    credit: "Gathering Autumn Flowers, William Merritt Chase, 1894/1895.<br />oil on canvas",
    dark: { bg: "#141312", card: "#1c1b19", spot: "#22201e", border: "rgba(255, 255, 255, 0.08)" },
  },
  {
    src: "art/monet-poppies.jpg",
    credit: "The Poppy Field near Argenteuil, Claude Monet, 1873.<br />oil on canvas",
    dark: { bg: "#141314", card: "#1c1a1c", spot: "#221f22", border: "rgba(255, 255, 255, 0.08)" },
  },
  {
    src: "art/pissarro-charing.jpg",
    credit: "Charing Cross Bridge, London, Camille Pissarro, 1890.<br />oil on canvas",
    dark: { bg: "#121315", card: "#1a1c20", spot: "#202227", border: "rgba(255, 255, 255, 0.08)" },
  },
  {
    src: "art/pissarro-orchard.jpg",
    credit: "The Orchard, Camille Pissarro, 1872.<br />oil on canvas",
    dark: { bg: "#131413", card: "#1b1d1b", spot: "#212321", border: "rgba(255, 255, 255, 0.08)" },
  },
  {
    src: "art/chase-shinnecock.jpg",
    credit: "Gathering Flowers, Shinnecock, Long Island, William Merritt Chase, c. 1897.<br />oil on canvas",
    dark: { bg: "#121315", card: "#1a1c1f", spot: "#202226", border: "rgba(255, 255, 255, 0.08)" },
  },
];
let artIndex = Math.floor(Date.now() / DAY) % ARTWORKS.length;
let manualArt = false;
let selectedDateKey = null;
let accountMeta = new Map();
let navTransitioning = false;

let artToken = 0;

let cachedThemeSettings = null;
function applyResolvedTheme(s) {
  const next = resolveTheme(s);
  if (document.documentElement.dataset.theme !== next) {
    document.documentElement.dataset.theme = next;
  }
}
async function syncTheme() {
  try {
    const s = await call("settings:get");
    cachedThemeSettings = s;
    applyResolvedTheme(s);
  } catch {
    // ignore
  }
}
syncTheme();
watchSystemTheme(() => {
  if (!cachedThemeSettings || (cachedThemeSettings.themeMode !== "light" && cachedThemeSettings.themeMode !== "dark")) {
    applyResolvedTheme(cachedThemeSettings);
  }
});
window.addEventListener("morningbrief:theme", () => {
  syncTheme();
});
applyArtwork(new Date());

function applyArtwork(viewDate, { animate = false } = {}) {
  if (!manualArt && viewDate) {
    artIndex = Math.floor(viewDate.getTime() / DAY) % ARTWORKS.length;
  }
  const art = ARTWORKS[((artIndex % ARTWORKS.length) + ARTWORKS.length) % ARTWORKS.length];
  if (art.dark) {
    const s = document.documentElement.style;
    s.setProperty("--dark-bg", art.dark.bg);
    s.setProperty("--dark-card", art.dark.card);
    s.setProperty("--dark-spot", art.dark.spot);
    s.setProperty("--dark-border", art.dark.border);
  }
  const img = $("hero-img");
  $("art-credit").innerHTML = art.credit;
  if (img.src.endsWith(art.src)) {
    if (img.complete && img.naturalWidth) img.classList.add("img-ready");
    return;
  }

  if (!animate || !img.complete || !img.naturalWidth) {
    img.classList.remove("img-ready");
    img.src = art.src;
    const reveal = () => img.classList.add("img-ready");
    if (img.complete && img.naturalWidth) reveal();
    else if (img.decode) img.decode().then(reveal, reveal);
    else img.addEventListener("load", reveal, { once: true });
    return;
  }

  const token = ++artToken;
  const host = $("hero-art");
  for (const old of host.querySelectorAll(".hero-img-fade")) old.remove();

  const overlay = document.createElement("img");
  overlay.src = img.src;
  overlay.alt = "";
  overlay.className = "hero-img-fade";
  host.insertBefore(overlay, host.querySelector(".hero-overlay"));

  img.src = art.src;
  const finish = () => {
    if (token !== artToken) {
      overlay.remove();
      return;
    }
    const anim = overlay.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 600,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    });
    anim.finished.then(() => overlay.remove(), () => overlay.remove());
  };
  if (img.decode) img.decode().then(finish, finish);
  else img.addEventListener("load", finish, { once: true });
}

function confirmAction(title, msg) {
  return new Promise((resolve) => {
    const dlg = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-msg").textContent = msg;
    const cleanup = (ok) => {
      dlg.close();
      $("confirm-ok").onclick = null;
      $("confirm-cancel").onclick = null;
      resolve(ok);
    };
    $("confirm-ok").onclick = () => cleanup(true);
    $("confirm-cancel").onclick = () => cleanup(false);
    dlg.showModal();
  });
}

function acctColor(id = "") {
  const custom = accountMeta.get(id)?.color;
  if (custom) return custom;
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
function acctLabel(id = "") {
  return accountMeta.get(id)?.label || id.split(":")[1]?.split("@")[0] || id;
}
function acctPill(id) {
  if (!id) return "";
  return `<span class="acct-pill"><span class="acct-dot" style="background:${acctColor(id)};margin-right:4px"></span>${esc(acctLabel(id))}</span>`;
}
function pillForItem(item) {
  if (item?.isOutlook || String(item?.accountId || "").startsWith("microsoft:")) {
    return `<span class="acct-pill"><span class="acct-dot" style="background:#0078d4;margin-right:4px"></span>Outlook</span>`;
  }
  return acctPill(item?.accountId);
}
function acctDots(ids = []) {
  return ids
    .map((id) => `<span class="acct-dot" style="background:${acctColor(id)}" title="${esc(acctLabel(id))}"></span>`)
    .join("");
}

function setSummary(id, text) {
  const el = $(id);
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || "";
}

function greetingFor(d) {
  const h = d.getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

function shortTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function shortDate(ms) {
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return shortTime(ms);
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function scallopPath(lobes, rOut, rIn) {
  const pts = [];
  for (let i = 0; i < lobes; i++) {
    const a0 = (i / lobes) * Math.PI * 2 - Math.PI / 2;
    const aMid = ((i + 0.5) / lobes) * Math.PI * 2 - Math.PI / 2;
    const a1 = ((i + 1) / lobes) * Math.PI * 2 - Math.PI / 2;
    const x0 = (50 + rIn * Math.cos(a0)).toFixed(1);
    const y0 = (50 + rIn * Math.sin(a0)).toFixed(1);
    const cx = (50 + rOut * Math.cos(aMid)).toFixed(1);
    const cy = (50 + rOut * Math.sin(aMid)).toFixed(1);
    const x1 = (50 + rIn * Math.cos(a1)).toFixed(1);
    const y1 = (50 + rIn * Math.sin(a1)).toFixed(1);
    if (i === 0) pts.push(`M${x0} ${y0}`);
    pts.push(`Q${cx} ${cy} ${x1} ${y1}`);
  }
  return pts.join(" ") + " Z";
}

const STICKER_SHAPES = [
  `M50 2 L58 12 L70 5 L73 17 L86 15 L84 28 L97 31 L90 42 L99 50 L90 58 L97 69 L84 72 L86 85 L73 83 L70 95 L58 88 L50 98 L42 88 L30 95 L27 83 L14 85 L16 72 L3 69 L10 58 L1 50 L10 42 L3 31 L16 28 L14 15 L27 17 L30 5 L42 12 Z`,
  scallopPath(10, 52, 39),
  `M14 14 Q50 3 86 14 Q97 50 86 86 Q50 97 14 86 Q3 50 14 14 Z`,
  scallopPath(6, 56, 36),
];

const webhookActions = new Map();

function renderMiniSpot(el, cfg) {
  if (!cfg) {
    el.hidden = true;
    return;
  }
  const shape = STICKER_SHAPES[(cfg.shapeIndex ?? 0) % STICKER_SHAPES.length];
  const tilt = cfg.tilt ?? 0;
  if (cfg.webhookKey && cfg.webhookAction) {
    webhookActions.set(cfg.webhookKey, cfg.webhookAction);
  }
  el.hidden = false;
  el.innerHTML = `<div class="spot-left">
      <div class="spot-heading">${esc(cfg.heading)}</div>
      <a class="sticker" href="${esc(cfg.url)}" target="_blank" style="--tilt:${tilt}deg">
        <svg viewBox="0 0 100 100" width="74" height="74" aria-hidden="true">
          <path fill="${cfg.color || "#f8e74c"}" d="${shape}" />
        </svg>
        <span>${cfg.ctaLabel}</span>
      </a>
    </div>
    <div class="spot-right">
      <div class="spot-title"><a href="${esc(cfg.url)}" target="_blank">${esc(cfg.title)}</a></div>
      ${cfg.reason ? `<div class="spot-reason">${esc(cfg.reason)}</div>` : ""}
      ${cfg.webhookKey && cfg.webhookAction ? `<div class="spot-actions"><button type="button" class="act-btn spot-webhook-btn" data-webhook-key="${esc(cfg.webhookKey)}">Send to agent</button></div>` : ""}
    </div>`;
}

let currentBrief = null;

function checkBox(item, checked = false) {
  return `<input type="checkbox" class="prio-check archive-check" data-arch-id="${esc(item.id)}" data-arch-title="${esc(item.title)}" data-arch-sec="${esc(item.section || "")}" data-arch-url="${esc(item.webUrl || "")}" data-arch-acct="${esc(item.accountId || "")}" ${checked ? "checked" : ""} />`;
}

function renderArchive(brief) {
  const sec = $("archive-section");
  const archived = Object.values(brief.archived || {}).sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
  if (!archived.length) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  $("archive-summary").textContent = `Completed archive (${archived.length})`;
  $("archive-list").innerHTML = archived
    .map(
      (item) => `<li class="checked">
        ${checkBox(item, true)}
        <div class="item-body">
          <div class="item-title">${item.webUrl ? `<a href="${esc(item.webUrl)}" target="_blank">${esc(item.title)}</a>` : esc(item.title)}</div>
          ${item.section ? `<div class="item-sub">${esc(item.section)}</div>` : ""}
        </div>
        <div class="item-right">${String(item.id || "").startsWith("mail:") ? pillForItem(item) : ""}</div>
      </li>`
    )
    .join("");
}

const revealObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add("in");
        revealObserver.unobserve(entry.target);
      }
    }
  },
  { threshold: 0.06, rootMargin: "0px 0px -6% 0px" }
);

function observeReveals() {
  for (const el of document.querySelectorAll(".items > li, .spotlight, .card-head, .section-summary")) {
    if (el.closest("[hidden]")) continue;
    if (!el.classList.contains("reveal")) el.classList.add("reveal");
    if (!el.classList.contains("in")) revealObserver.observe(el);
  }
}

function renderBriefSections(brief, { reveal = true } = {}) {
  renderSpotlight(brief);
  renderPriorities(brief);
  renderSuspenses(brief);
  renderCanvas(brief);
  renderTimeline(brief);
  renderInbox(brief);
  renderSlipped(brief);
  renderTasks(brief);
  renderArchive(brief);
  if (reveal) observeReveals();
}

function itemFlipKey(ul, li) {
  const cb = li.querySelector(":scope > .archive-check");
  if (cb?.dataset?.archId) return `${ul.id}::${cb.dataset.archId}`;
  const title = li.querySelector(":scope > .item-body > .item-title")?.textContent?.trim();
  return title ? `${ul.id}::title::${title}` : "";
}

function snapshotListPositions() {
  const positions = new Map();
  const counts = new Map();
  for (const li of document.querySelectorAll("ul.items[id] > li")) {
    const ul = li.parentElement;
    if (!ul || ul.closest("[hidden]")) continue;
    const key = itemFlipKey(ul, li);
    if (!key) continue;
    const seen = (counts.get(key) || 0) + 1;
    counts.set(key, seen);
    if (seen === 1) {
      positions.set(key, li.getBoundingClientRect().top);
    } else {
      positions.delete(key);
    }
  }
  return positions;
}

function updateBriefSectionsInPlace(brief) {
  document.body.classList.add("brief-switched");
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const before = reducedMotion ? null : snapshotListPositions();

  renderBriefSections(brief, { reveal: false });

  if (!before || !before.size) return;
  const seenAfter = new Set();
  for (const li of document.querySelectorAll("ul.items[id] > li")) {
    const ul = li.parentElement;
    if (!ul || ul.closest("[hidden]")) continue;
    const key = itemFlipKey(ul, li);
    if (!key || seenAfter.has(key)) continue;
    seenAfter.add(key);
    const prevTop = before.get(key);
    if (prevTop === undefined) continue;
    const deltaY = prevTop - li.getBoundingClientRect().top;
    if (Math.abs(deltaY) <= 1) continue;
    li.animate(
      [{ transform: `translateY(${deltaY}px)` }, { transform: "translateY(0)" }],
      { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  }
}

function formatSuspenseDate(dueDate, dueTime, allDay) {
  if (!dueDate) return "";
  const [y, m, d] = dueDate.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const label = dt.toLocaleDateString([], { month: "short", day: "numeric" });
  if (allDay || !dueTime) return label;
  const [hh, mm] = dueTime.split(":").map(Number);
  const t = new Date(y, m - 1, d, hh, mm);
  return `${label} · ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function renderSuspenses(brief) {
  const card = $("suspenses-card");
  const archived = brief.archived || {};
  const list = (brief.suspenses || []).filter((s) => !archived[s.id]);
  if (!list.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const pending = list.filter((s) => !s.onCalendar);
  $("suspenses-meta").textContent = pending.length
    ? `${pending.length} to add · ${list.length} total`
    : `${list.length} on calendar`;
  $("suspenses-add-all").hidden = !pending.length;

  const now = Date.now();
  $("suspenses-list").innerHTML = list
    .map((s) => {
      const overdue = s.dueMs && s.dueMs < now;
      const dueStr = formatSuspenseDate(s.dueDate, s.dueTime, s.allDay);
      return `<li>
        ${checkBox({ id: s.id, title: s.title, section: "Tracked Deadlines", webUrl: s.webUrl, accountId: s.accountId })}
        <div class="item-body">
          <div class="item-title"><a href="${esc(s.webUrl)}" target="_blank">${esc(s.title)}</a></div>
          <div class="item-sub">${esc(s.details || s.subject)}</div>
        </div>
        <div class="item-right">
          <span class="pill ${overdue ? "bad" : s.urgency === "high" ? "warn" : ""}">${esc(dueStr)}</span>
          ${
            s.onCalendar
              ? s.calendarUrl
                ? `<a class="pill ok" href="${esc(s.calendarUrl)}" target="_blank">On Calendar</a>`
                : `<span class="pill ok">On Calendar</span>`
              : `<button class="act-btn" data-suspense-add="${esc(s.id)}">Add to Calendar</button>`
          }
        </div>
      </li>`;
    })
    .join("");
}

function renderSpotlight(brief) {
  const spot = $("spotlight");
  const archived = brief.archived || {};
  const first = (brief.priorities || []).find((p) => !archived[p.id]);
  if (!first) {
    spot.hidden = true;
    return;
  }
  spot.hidden = false;
  const link = first.webUrl
    ? `<a href="${esc(first.webUrl)}" target="_blank">${esc(first.title)}</a>`
    : esc(first.title);
  $("spot-title").innerHTML = `<label style="display:flex;gap:10px;align-items:flex-start;margin:0;cursor:pointer">${checkBox({
    id: first.id,
    title: first.title,
    section: "Priority",
    webUrl: first.webUrl,
    accountId: first.accountId,
  })}<span>${link}</span></label>`;
  $("spot-reason").textContent = first.reason || "";
  const cta = $("spot-cta");
  const daySeed = brief.dateKey ? brief.dateKey.split("-").reduce((a, b) => a + Number(b), 0) : 0;
  const spotShape = STICKER_SHAPES[daySeed % STICKER_SHAPES.length];
  const spotPath = cta.querySelector("path");
  if (spotPath) spotPath.setAttribute("d", spotShape);
  cta.style.setProperty("--tilt", `${[-3, 2, -2, 3][daySeed % 4]}deg`);
  if (first.webUrl) {
    cta.href = first.webUrl;
    cta.target = "_blank";
  } else {
    cta.href = "#brief-grid";
    cta.removeAttribute("target");
  }
  webhookActions.set("spotlight", {
    type: "let's do it",
    target: {
      type: first.sourceType || "priority",
      id: first.sourceId || first.id,
      title: first.title,
      url: first.webUrl || null,
      accountId: first.accountId || null,
    },
    context: {
      urgency: first.urgency || "medium",
      reason: first.reason || "",
      shapeOfDay: brief.shapeOfDay || "",
    },
  });
  const spotBtn = $("spot-webhook");
  if (spotBtn) {
    spotBtn.hidden = false;
    spotBtn.disabled = false;
    spotBtn.textContent = "Send to agent";
  }
}

function renderPriorities(brief) {
  const card = $("prio-card");
  const list = $("priorities");
  const archived = brief.archived || {};
  const active = (brief.priorities || []).filter((p) => !archived[p.id]);
  const prios = active.slice(1); // #1 is featured in the Spotlight above
  if (!prios.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $("prio-count").textContent = `${prios.length} more`;

  list.innerHTML = prios
    .map((p) => {
      const title = p.webUrl
        ? `<a href="${esc(p.webUrl)}" target="_blank">${esc(p.title)}</a>`
        : esc(p.title);
      return `<li data-prio-id="${esc(p.id)}">
        ${checkBox({ id: p.id, title: p.title, section: "Priority", webUrl: p.webUrl, accountId: p.accountId, isOutlook: Boolean(p.isOutlook) })}
        <div class="item-body">
          <div class="item-title">${title}</div>
          ${p.reason ? `<div class="item-sub">${esc(p.reason)}</div>` : ""}
        </div>
        <div class="item-right">
          ${String(p.id || "").startsWith("mail:") ? pillForItem(p) : ""}
          <span class="urg ${esc(p.urgency || "medium")}" title="${esc(p.urgency || "medium")} urgency"></span>
        </div>
      </li>`;
    })
    .join("");
}

function renderTimeline(brief) {
  const list = $("timeline");
  const events = brief.timeline || [];
  const now = Date.now();
  $("cal-meta").textContent = events.length ? `${events.length} event${events.length > 1 ? "s" : ""}` : "Clear";

  if (!events.length) {
    list.innerHTML = `<li class="muted">Nothing on your calendar today.</li>`;
    return;
  }

  list.innerHTML = events
    .map((e) => {
      const isNow = !e.allDay && e.startMs <= now && e.endMs >= now;
      const when = e.allDay ? "All day" : shortTime(e.startMs);
      const others = (e.attendees || []).filter((a) => !a.self);
      const tip = [
        e.calendarName,
        e.location,
        others.length ? `Guests: ${others.map((a) => a.name || a.email).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const subParts = [];
      if (!e.allDay) subParts.push(`${shortTime(e.startMs)}–${shortTime(e.endMs)}`);
      if (e.location) subParts.push(e.location);
      else if (others.length) subParts.push(`${others.length} guest${others.length > 1 ? "s" : ""}`);

      const prepHtml = e.prep
        ? `<div class="prep-box">
            <div>${esc(e.prep.summary)}</div>
            ${
              e.prep.threads?.length || e.prep.docs?.length
                ? `<div class="prep-links">
                    ${(e.prep.threads || []).slice(0, 2).map((t) => `<a class="prep-chip" href="${esc(t.webUrl)}" target="_blank">✉ ${esc(t.subject.slice(0, 28))}</a>`).join("")}
                    ${(e.prep.docs || []).slice(0, 2).map((d) => `<a class="prep-chip" href="${esc(d.webUrl)}" target="_blank">📄 ${esc(d.title.slice(0, 28))}</a>`).join("")}
                  </div>`
                : ""
            }
          </div>`
        : "";

      return `<li class="${isNow ? "now" : ""}" title="${esc(tip)}">
        <span class="when-col">${esc(when)}</span>
        <div class="item-body">
          <div class="item-title"><a href="${esc(e.webUrl)}" target="_blank">${esc(e.title)}</a></div>
          ${subParts.length ? `<div class="item-sub">${esc(subParts.join(" · "))}</div>` : ""}
          ${prepHtml}
        </div>
        <div class="item-right">
          ${acctDots(e.accounts || [e.accountId])}
          ${e.conflicts?.length ? `<span class="pill bad" title="Overlaps with: ${esc(e.conflicts.join(", "))}">Conflict</span>` : ""}
          ${e.myResponse === "needsAction" ? `<button class="act-btn" data-rsvp="accepted" data-acct="${esc(e.accountId)}" data-cal="${esc(e.calendarId)}" data-ev="${esc(e.eventId)}" data-title="${esc(e.title)}">Accept</button><button class="act-btn" data-rsvp="tentative" data-acct="${esc(e.accountId)}" data-cal="${esc(e.calendarId)}" data-ev="${esc(e.eventId)}" data-title="${esc(e.title)}">Maybe</button>` : ""}
          ${e.myResponse === "tentative" ? `<span class="pill">Maybe</span>` : ""}
          ${e.meetUrl ? `<a class="join-btn" href="${esc(e.meetUrl)}" target="_blank">Join</a>` : ""}
        </div>
      </li>`;
    })
    .join("");
}

function threadIdFromRecord(id = "") {
  return id.split("|")[1] || "";
}

function renderThreadRow(t) {
  const who = t.from?.name || t.from?.email || "Unknown";
  const tid = threadIdFromRecord(t.id);
  const canWrite = !String(t.accountId || "").startsWith("microsoft:");
  return `<li class="${t.unread ? "unread" : ""}">
    ${checkBox({ id: `mail:${t.id}`, title: t.subject, section: "Inbox", webUrl: t.webUrl, accountId: t.accountId, isOutlook: Boolean(t.isOutlook) })}
    <div class="item-body">
      <div class="item-title"><a href="${esc(t.webUrl)}" target="_blank">${esc(t.subject)}</a></div>
      <div class="item-sub"><b>${esc(who)}</b> · ${esc(t.triage?.summary || t.snippet)}</div>
    </div>
    <div class="item-right">
      <span class="muted small">${shortDate(t.lastMessageAt)}</span>
      ${t.triage?.category === "vip" ? `<span class="pill vip">VIP</span>` : ""}
      ${canWrite && t.unread && tid ? `<button class="act-btn" data-mail-act="read" data-acct="${esc(t.accountId)}" data-tid="${esc(tid)}" data-fullid="${esc(t.id)}" data-title="${esc(t.subject)}">Read</button>` : ""}
      ${canWrite && tid ? `<button class="act-btn" data-mail-act="archive" data-acct="${esc(t.accountId)}" data-tid="${esc(tid)}" data-fullid="${esc(t.id)}" data-title="${esc(t.subject)}">Archive</button>` : ""}
      ${pillForItem(t)}
    </div>
  </li>`;
}

function renderInbox(brief) {
  const archived = brief.archived || {};
  const needsReply = (brief.inbox?.needsReply || []).filter((t) => !archived[`mail:${t.id}`]);
  const fyi = (brief.inbox?.fyi || []).filter((t) => !archived[`mail:${t.id}`]);
  const noiseCount = brief.inbox?.noiseCount || 0;
  $("inbox-meta").textContent = `${needsReply.length} action · ${noiseCount} noise filtered`;

  // Dynamic hero: only highlight an email if it's VIP, high urgency (>=4), or starred+unread.
  const topMail = needsReply.find(
    (t) => t.triage?.category === "vip" || (t.triage?.urgency || 0) >= 4 || (t.starred && t.unread)
  );
  const topMailReason = topMail
    ? [
        `From ${topMail.from?.name || topMail.from?.email || "Unknown"} (${shortDate(topMail.lastMessageAt)})`,
        topMail.triage?.summary || topMail.snippet,
        topMail.triage?.action ? `Suggested next step: ${topMail.triage.action}` : "",
      ]
        .filter(Boolean)
        .join(" — ")
    : "";

  renderMiniSpot(
    $("inbox-spot"),
    topMail
      ? {
          heading: topMail.triage?.category === "vip" ? "VIP message" : "Needs attention",
          title: topMail.subject,
          reason: topMailReason,
          url: topMail.webUrl,
          ctaLabel: "Read &amp;<br />reply →",
          color: "#d7e8cf",
          shapeIndex: 1,
          tilt: 3,
          webhookKey: "inbox",
          webhookAction: {
            type: "read and reply",
            target: {
              type: "email",
              threadId: topMail.threadId || topMail.id,
              id: topMail.id,
              subject: topMail.subject,
              from: topMail.from || null,
              url: topMail.webUrl || null,
              accountId: topMail.accountId || null,
            },
            context: {
              lastMessageAt: topMail.lastMessageAt || null,
              category: topMail.triage?.category || null,
              urgency: topMail.triage?.urgency || null,
              summary: topMail.triage?.summary || "",
              suggestedAction: topMail.triage?.action || "",
              snippet: topMail.snippet || "",
            },
          },
        }
      : null
  );

  const rest = topMail ? needsReply.filter((t) => t.id !== topMail.id) : needsReply;
  $("needs-reply").innerHTML = !needsReply.length
    ? `<li class="muted">Inbox zero for replies — nice.</li>`
    : rest.map(renderThreadRow).join("");

  const fyiWrap = $("fyi-wrap");
  if (fyi.length) {
    fyiWrap.hidden = false;
    $("fyi-summary").textContent = `FYI (${fyi.length})`;
    $("fyi-list").innerHTML = fyi.map(renderThreadRow).join("");
  } else {
    fyiWrap.hidden = true;
  }
}

const stripParentTag = (s = "") => String(s).replace(/\s*\[Parent\]\s*/gi, " ").trim();

function renderDocSubtasks(children) {
  if (!children?.length) return "";
  return `<ul class="doc-subtasks">${children
    .map(
      (c) => `<li>
        <span>${esc(stripParentTag(c.title))}</span>
        ${renderDocSubtasks(c.children)}
      </li>`
    )
    .join("")}</ul>`;
}

function renderTasks(brief) {
  const pinnedEl = $("pinned-todo");
  const archived = brief.archived || {};
  const pt = brief.pinnedTodo;
  const docItems = (pt?.openItems || []).map((item) => ({ ...item, _id: `doc:${pt.id}:${item.title}` }));
  const tasks = (brief.tasks || []).filter((t) => !archived[`task:${t.id}`]);
  const now = Date.now();
  const total = docItems.length + tasks.length;
  $("tasks-meta").textContent = total ? `${total} open` : "";

  if (pt?.error) {
    pinnedEl.hidden = false;
    pinnedEl.innerHTML = `<div class="pinned-head">
        <a href="${esc(pt.webUrl)}" target="_blank">📋 ${esc(pt.title || "Pinned to-do list")}</a>
      </div>
      <div class="item-sub">${esc(pt.error)}</div>`;
  } else {
    pinnedEl.hidden = true;
  }

  // Dynamic hero: only highlight a task if it's overdue, due today, or marked urgent/high-priority.
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  const urgentTask = tasks.find((t) => t.dueMs && t.dueMs <= endOfToday.getTime());
  const urgentDoc = docItems.find((d) => /urgent|asap|today|important|due|!/i.test(`${d.section} ${d.title}`));

  const topTask = urgentTask
    ? {
        heading: urgentTask.dueMs < now - DAY ? "Overdue task" : "Due today",
        title: urgentTask.title,
        reason: [
          urgentTask.listTitle,
          urgentTask.dueMs ? `Due ${new Date(urgentTask.dueMs).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" })}` : "",
          urgentTask.notes ? urgentTask.notes.slice(0, 140) : "",
        ]
          .filter(Boolean)
          .join(" · "),
        url: urgentTask.webUrl,
        ctaLabel: "Open<br />task →",
        color: "#d3e4f4",
        shapeIndex: 2,
        tilt: -4,
        webhookKey: "tasks",
        webhookAction: {
          type: "open task",
          target: {
            type: "task",
            id: urgentTask.taskId || urgentTask.id,
            listId: urgentTask.listId || null,
            title: urgentTask.title,
            url: urgentTask.webUrl || null,
            accountId: urgentTask.accountId || null,
          },
          context: {
            listTitle: urgentTask.listTitle || "",
            dueMs: urgentTask.dueMs || null,
            notes: urgentTask.notes || "",
          },
        },
      }
    : urgentDoc
      ? {
          heading: "Important on list",
          title: stripParentTag(urgentDoc.title),
          reason: urgentDoc.section || "",
          url: pt.webUrl,
          ctaLabel: "Open<br />list →",
          color: "#d3e4f4",
          shapeIndex: 3,
          tilt: 2,
          webhookKey: "tasks",
          webhookAction: {
            type: "open list",
            target: {
              type: "Drive file",
              id: pt.id,
              title: stripParentTag(urgentDoc.title),
              url: pt.webUrl || null,
              accountId: pt.accountId || null,
            },
            context: {
              listTitle: pt.title || "Pinned to-do list",
              section: urgentDoc.section || "",
              subtasks: (urgentDoc.children || []).map((c) => stripParentTag(c.title)),
            },
          },
        }
      : null;
  renderMiniSpot($("tasks-spot"), topTask);

  const list = $("tasks");
  if (!total) {
    list.innerHTML = `<li class="muted">No open tasks.</li>`;
    return;
  }

  const docRows = (urgentDoc && !urgentTask ? docItems.filter((d) => d._id !== urgentDoc._id) : docItems).map(
    (item) => `<li class="doc-item">
      <div class="item-body">
        <div class="item-title"><a href="${esc(pt.webUrl)}" target="_blank">${esc(stripParentTag(item.title))}</a></div>
        ${renderDocSubtasks(item.children)}
      </div>
    </li>`
  );

  const taskRows = (urgentTask ? tasks.filter((t) => t.id !== urgentTask.id) : tasks).map((t) => {
    const overdue = t.dueMs && t.dueMs < now - DAY;
    const due = t.dueMs
      ? new Date(t.dueMs).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" })
      : "";
    return `<li>
      ${checkBox({ id: `task:${t.id}`, title: t.title, section: t.listTitle || "Tasks", webUrl: t.webUrl, accountId: t.accountId })}
      <div class="item-body">
        <div class="item-title"><a href="${esc(t.webUrl)}" target="_blank">${esc(t.title)}</a></div>
        <div class="item-sub">${esc(t.listTitle)}${due ? ` · ${due}` : ""}</div>
      </div>
      <div class="item-right">
        ${overdue ? `<span class="pill bad">Overdue</span>` : ""}
        <button class="act-btn" data-task-done="1" data-acct="${esc(t.accountId)}" data-list="${esc(t.listId)}" data-task="${esc(t.taskId)}" data-fullid="${esc(t.id)}" data-title="${esc(t.title)}">✓ Google</button>
      </div>
    </li>`;
  });

  list.innerHTML = [...docRows, ...taskRows].join("");
}

function renderSlipped(brief) {
  const card = $("slipped-card");
  const archived = brief.archived || {};
  const unanswered = (brief.slipped?.unanswered || []).filter((t) => !archived[`mail:${t.id}`]);
  const waitingOnReply = (brief.slipped?.waitingOnReply || []).filter((t) => !archived[`mail:${t.id}`]);
  const total = unanswered.length + waitingOnReply.length;
  if (!total) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $("slipped-meta").textContent = `${unanswered.length} unanswered · ${waitingOnReply.length} awaiting reply`;

  const row = (t, kind) => {
    const person = kind === "unanswered" ? t.from?.name || t.from?.email : t.to?.name || t.to?.email;
    return `<li>
      ${checkBox({ id: `mail:${t.id}`, title: t.subject, section: "Slipped", webUrl: t.webUrl, accountId: t.accountId, isOutlook: Boolean(t.isOutlook) })}
      <div class="item-body">
        <div class="item-title"><a href="${esc(t.webUrl)}" target="_blank">${esc(t.subject)}</a></div>
        <div class="item-sub">${kind === "unanswered" ? "From" : "Waiting on"} <b>${esc(person || "unknown")}</b></div>
      </div>
      <div class="item-right">
        <span class="pill ${kind === "unanswered" ? "warn" : ""}">${t.daysAgo}d ago</span>
        ${pillForItem(t)}
      </div>
    </li>`;
  };

  $("slipped-list").innerHTML = [
    ...unanswered.map((t) => row(t, "unanswered")),
    ...waitingOnReply.map((t) => row(t, "waiting")),
  ].join("");
}

function formatDue(ms) {
  if (!ms) return "No due date";
  const d = new Date(ms);
  const now = Date.now();
  const diffH = Math.round((ms - now) / 3600_000);
  const dateStr = d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  const timeStr = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (diffH < 0) return `Overdue (${dateStr})`;
  if (diffH < 24) return `Due ${timeStr}`;
  return `Due ${dateStr}, ${timeStr}`;
}

function renderCanvas(brief) {
  const card = $("canvas-card");
  const canvas = brief.canvas;
  if (!canvas || (!canvas.courses?.length && !canvas.focusItems?.length)) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const courses = canvas.courses || [];
  const focus = canvas.focusItems || [];
  const allUpcoming = canvas.allUpcoming || [];
  const archived = brief.archived || {};

  $("canvas-meta").textContent = `${courses.length} course${courses.length === 1 ? "" : "s"}${allUpcoming.length ? ` · ${allUpcoming.length} open` : ""}`;
  setSummary("canvas-summary", canvas.summary);

  const coursesEl = $("canvas-courses");
  if (courses.length) {
    coursesEl.hidden = false;
    coursesEl.innerHTML = courses
      .map((c) => {
        const grade = c.currentScore != null ? `${c.currentScore}%${c.currentGrade ? ` (${c.currentGrade})` : ""}` : c.currentGrade || "";
        return `<a class="course-chip" href="${esc(c.htmlUrl)}" target="_blank" title="${esc(c.courseName)}">
          <span>${esc(c.courseCode)}</span>
          ${grade ? `<span class="score">${esc(grade)}</span>` : ""}
        </a>`;
      })
      .join("");
  } else {
    coursesEl.hidden = true;
  }

  const visibleFocus = focus.filter((a) => !archived[a.id]);
  $("canvas-list").innerHTML = visibleFocus.length
    ? visibleFocus
        .map((a) => {
          const pct = a.gradeWeightPct;
          const weightCls = pct != null && pct >= 10 ? "vip" : pct != null && pct >= 5 ? "warn" : "";
          const badge = a.impactLabel || (pct != null ? `~${pct}% grade` : a.pointsPossible ? `${a.pointsPossible} pts` : "");
          return `<li>
            ${checkBox({ id: a.id, title: `${a.courseCode}: ${a.title}`, section: "Coursework", webUrl: a.htmlUrl })}
            <div class="item-body">
              <div class="item-title"><a href="${esc(a.htmlUrl)}" target="_blank">${esc(a.courseCode)} — ${esc(a.title)}</a></div>
              <div class="item-sub">${esc(formatDue(a.dueAtMs))}${a.reason ? ` · ${esc(a.reason)}` : ""}</div>
            </div>
            <div class="item-right">
              ${a.submissionState === "missing" ? `<span class="pill bad">Missing</span>` : ""}
              ${badge ? `<span class="pill ${weightCls}">${esc(badge)}</span>` : ""}
            </div>
          </li>`;
        })
        .join("")
    : `<li class="muted small">No urgent upcoming assignments right now.</li>`;

  const focusIds = new Set(focus.map((f) => f.id));
  const extraUpcoming = allUpcoming.filter((a) => !focusIds.has(a.id) && !archived[a.id]);
  const syllabiCourses = courses.filter((c) => c.syllabusDigest || c.groups?.some((g) => g.weightPct > 0));
  const moreWrap = $("canvas-more-wrap");
  if (extraUpcoming.length || syllabiCourses.length) {
    moreWrap.hidden = false;
    $("canvas-more-summary").textContent = `Syllabi & ${extraUpcoming.length} more upcoming`;
    const sylRows = syllabiCourses.map((c) => {
      const grpText = (c.groups || [])
        .filter((g) => g.weightPct > 0)
        .map((g) => `${g.name} ${g.weightPct}%`)
        .join(" · ");
      const detail = [grpText, c.syllabusDigest].filter(Boolean).join(" — ");
      return `<li>
        <div class="item-body">
          <div class="item-title"><a href="${esc(c.htmlUrl)}" target="_blank">${esc(c.courseCode)} · ${esc(c.courseName)}</a></div>
          <div class="item-sub">${esc(detail)}</div>
        </div>
        <div class="item-right"><span class="pill">Syllabus</span></div>
      </li>`;
    });
    const moreRows = extraUpcoming.map(
      (a) => `<li>
        ${checkBox({ id: a.id, title: `${a.courseCode}: ${a.title}`, section: "Coursework", webUrl: a.htmlUrl })}
        <div class="item-body">
          <div class="item-title"><a href="${esc(a.htmlUrl)}" target="_blank">${esc(a.courseCode)} — ${esc(a.title)}</a></div>
          <div class="item-sub">${esc(formatDue(a.dueAtMs))}${a.groupName ? ` · ${esc(a.groupName)}` : ""}</div>
        </div>
        <div class="item-right">
          ${a.gradeWeightPct != null ? `<span class="pill">~${a.gradeWeightPct}% grade</span>` : a.pointsPossible ? `<span class="pill">${a.pointsPossible} pts</span>` : ""}
        </div>
      </li>`
    );
    $("canvas-more-list").innerHTML = [...moreRows, ...sylRows].join("");
  } else {
    moreWrap.hidden = true;
  }
}

function toDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function briefSlideTargets() {
  return [
    $("hero-title"),
    document.querySelector(".hero-meta"),
    $("spotlight"),
    $("brief-grid"),
    $("empty-state"),
  ].filter(Boolean);
}

function briefFadeTargets() {
  return [$("rail-date"), $("rail-time")].filter(Boolean);
}

async function navigateToBrief(nextDateKey, dir) {
  if (navTransitioning) return;
  navTransitioning = true;
  document.body.classList.add("brief-switched");
  const slideTargets = briefSlideTargets();
  const fadeTargets = briefFadeTargets();
  const exitCls = dir < 0 ? "brief-exit-prev" : "brief-exit-next";
  const enterCls = dir < 0 ? "brief-enter-prev" : "brief-enter-next";

  for (const el of slideTargets) {
    el.classList.add("brief-anim-target");
    el.classList.remove("brief-enter-prev", "brief-enter-next");
    el.classList.add(exitCls);
  }
  for (const el of fadeTargets) {
    el.classList.remove("brief-fade-enter");
    el.classList.add("brief-fade-exit");
  }

  selectedDateKey = nextDateKey;
  const prefetchedPromise = call("brief:get", selectedDateKey ? { dateKey: selectedDateKey } : {});
  await new Promise((r) => setTimeout(r, 150));
  const prefetchedBrief = await prefetchedPromise;

  for (const el of slideTargets) el.classList.remove(exitCls);
  for (const el of fadeTargets) el.classList.remove("brief-fade-exit");
  await render(prefetchedBrief);

  for (const el of document.querySelectorAll(".reveal")) el.classList.add("in");
  for (const el of slideTargets) {
    if (!el.hidden) {
      el.classList.add(enterCls);
      el.addEventListener("animationend", () => el.classList.remove(enterCls), { once: true });
    }
  }
  for (const el of fadeTargets) {
    el.classList.add("brief-fade-enter");
    el.addEventListener("animationend", () => el.classList.remove("brief-fade-enter"), { once: true });
  }
  navTransitioning = false;
}

async function render(prefetchedBrief = null) {
  syncTheme();
  const accounts = await call("accounts:list");
  accountMeta = new Map(accounts.map((a) => [a.id, a]));
  const fullName = accounts[0]?.name?.trim();
  if (fullName) $("name-mark").textContent = fullName;

  // Reconnect banner
  const broken = accounts.filter((a) => a.needsReconnect);
  const banner = $("banner");
  if (broken.length) {
    banner.hidden = false;
    banner.innerHTML = `<span>Google needs you to reconnect <b>${broken.map((a) => esc(a.email)).join(", ")}</b> (weekly for personal Gmail).</span>
      <button class="primary" id="fix">Reconnect</button>`;
    $("fix").onclick = async () => {
      for (const a of broken) await call("accounts:addGoogle", { loginHint: a.email }).catch(() => {});
      render();
    };
  } else {
    banner.hidden = true;
  }

  $("accounts-inline").innerHTML = accounts
    .map((a) => `${esc(a.email)} ${a.needsReconnect ? `<span class="pill bad">Reconnect</span>` : `<span class="pill ok">OK</span>`}`)
    .join(" · ");

  const brief = prefetchedBrief || (await call("brief:get", selectedDateKey ? { dateKey: selectedDateKey } : {}));
  if (brief) {
    setBgRefreshing(Boolean(brief.refreshing));
  } else {
    call("brief:state").then((s) => setBgRefreshing(Boolean(s?.refreshing))).catch(() => {});
  }
  const viewDate = brief?.dateKey ? new Date(`${brief.dateKey}T12:00:00`) : new Date();
  applyArtwork(viewDate, { animate: document.body.classList.contains("brief-switched") });
  const weekday = viewDate.toLocaleDateString("en-US", { weekday: "long" });
  const monthDay = viewDate.toLocaleDateString("en-US", { month: "long", day: "numeric" });
  const railDate = `${String(viewDate.getDate()).padStart(2, "0")} ${viewDate
    .toLocaleDateString("en-US", { month: "short" })
    .toUpperCase()} ${viewDate.getFullYear()}`;

  document.title = `The ${weekday} Brief`;
  if ($("crumb-title")) $("crumb-title").textContent = `The ${weekday} Brief - ${monthDay}`;
  $("hero-title").textContent = `${weekday} Brief`;
  $("rail-date").textContent = railDate;

  const todayKey = toDateKey(new Date());
  const cachedDates = (brief?.dates || []).slice().sort((a, b) => b.localeCompare(a));
  const activeDateKey = selectedDateKey || brief?.dateKey || todayKey;
  const prevDate = cachedDates.find((d) => d < activeDateKey) || null;
  const nextDate = [...cachedDates].reverse().find((d) => d > activeDateKey) || null;

  const picker = $("date-picker");
  const pickerDates = cachedDates.includes(activeDateKey) ? cachedDates : [activeDateKey, ...cachedDates];
  picker.innerHTML = pickerDates
    .map((d) => {
      const dt = new Date(`${d}T12:00:00`);
      const dayName = dt.toLocaleDateString("en-US", { weekday: "long" });
      const label = d === todayKey ? "Today" : dayName;
      return `<option value="${esc(d)}">${esc(label)}</option>`;
    })
    .join("");
  picker.value = activeDateKey;
  picker.hidden = cachedDates.length === 0;
  picker.onchange = () => {
    const picked = picker.value;
    if (!picked || picked === activeDateKey) return;
    const dir = picked < activeDateKey ? -1 : 1;
    navigateToBrief(picked === todayKey ? null : picked, dir);
  };

  const prevBtn = $("prev-brief");
  prevBtn.hidden = !prevDate;
  prevBtn.onclick = () => {
    if (prevDate) navigateToBrief(prevDate, -1);
  };

  const nextBtn = $("next-brief");
  nextBtn.hidden = !nextDate;
  nextBtn.onclick = () => {
    if (nextDate) navigateToBrief(nextDate === todayKey ? null : nextDate, 1);
  };

  const todayBtn = $("today-brief");
  todayBtn.hidden = !cachedDates.includes(todayKey) || activeDateKey === todayKey;
  todayBtn.onclick = () => navigateToBrief(null, 1);

  const railClock = new Date(brief?.generatedAt || Date.now())
    .toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true })
    .toUpperCase();
  $("rail-time").textContent = railClock;

  if (!brief || brief.status === "stub" || brief.status === "empty") {
    $("spotlight").hidden = true;
    $("brief-grid").hidden = true;
    $("empty-state").hidden = false;
    if (brief?.status === "empty") {
      $("shape").textContent = `No brief saved for ${monthDay}, ${viewDate.getFullYear()}.`;
      $("brief-status").textContent = "Choose another date above or return to Today.";
    } else {
      $("shape").textContent = accounts.length
        ? "Ready when you are — generate your first AI brief."
        : "Connect your Gmail accounts in Settings to get started.";
      $("brief-status").textContent = "No AI brief generated yet.";
    }
    return;
  }

  $("empty-state").hidden = true;
  $("brief-grid").hidden = false;
  $("shape").textContent = brief.shapeOfDay || "Here is your day.";

  const warn = $("ai-warn");
  const warnParts = [];
  if (brief.aiError && !isTransientAiError(brief.aiError)) warnParts.push(`AI note: ${brief.aiError} (showing fallback triage)`);
  if (brief.grokBot?.lastError && brief.grokBot?.lastSentDate !== brief.dateKey) {
    warnParts.push(`Brief email failed: ${brief.grokBot.lastError}`);
  }
  if (warnParts.length) {
    warn.hidden = false;
    warn.textContent = warnParts.join(" · ");
  } else {
    warn.hidden = true;
  }

  const s = brief.sectionSummaries || {};
  setSummary("cal-summary", s.schedule);
  setSummary("suspenses-summary", s.suspenses);
  setSummary("inbox-summary", s.inbox);
  setSummary("tasks-summary", s.tasks);
  setSummary("slipped-summary", s.slipped);

  currentBrief = brief;
  renderBriefSections(brief, { reveal: !document.body.classList.contains("brief-switched") });

  const st = brief.triageStats;
  const statsText = st ? ` · ${st.cached} cached, ${st.aiCalls} AI call${st.aiCalls === 1 ? "" : "s"}` : "";
  $("brief-status").textContent = `Built ${new Date(brief.generatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} (${brief.trigger})${statsText}`;
}

async function triggerRebuild() {
  const btns = [$("rebuild"), $("empty-rebuild")].filter(Boolean);
  for (const b of btns) b.disabled = true;
  $("ai-warn").hidden = true;
  $("shape").textContent = "Syncing & triaging with AI…";
  try {
    selectedDateKey = null;
    await call("brief:rebuild");
    await render();
  } catch (e) {
    if (isTransientAiError(e)) {
      await render().catch(() => {});
    } else {
      $("ai-warn").hidden = false;
      $("ai-warn").textContent = `Rebuild failed: ${e.message}`;
      $("shape").textContent = "Could not build brief.";
    }
  } finally {
    for (const b of btns) b.disabled = false;
  }
}

$("rebuild").onclick = triggerRebuild;
$("empty-rebuild").onclick = triggerRebuild;
$("open-options").onclick = $("empty-options").onclick = (e) => {
  e.preventDefault();
  browser.runtime.openOptionsPage();
};

document.addEventListener("change", async (e) => {
  const cb = e.target.closest(".archive-check");
  if (!cb || !currentBrief) return;
  const item = {
    id: cb.dataset.archId,
    title: cb.dataset.archTitle,
    section: cb.dataset.archSec,
    webUrl: cb.dataset.archUrl,
    accountId: cb.dataset.archAcct,
  };
  currentBrief.archived = await call("brief:archiveItem", { item, archived: cb.checked });
  updateBriefSectionsInPlace(currentBrief);
});

$("hero-art").onclick = () => {
  manualArt = true;
  artIndex = (artIndex + 1) % ARTWORKS.length;
  applyArtwork(null, { animate: true });
};

document.addEventListener("click", async (e) => {
  const mailBtn = e.target.closest("button[data-mail-act]");
  if (mailBtn && currentBrief) {
    const { mailAct, acct, tid, fullid, title } = mailBtn.dataset;
    const verb = mailAct === "archive" ? "Archive" : "Mark as read";
    if (!(await confirmAction(`${verb} in Gmail?`, `${verb} "${title}" in Gmail?`))) return;
    await call(mailAct === "archive" ? "action:archiveThread" : "action:markRead", { accountId: acct, threadId: tid });
    const updateThread = (t) => (t.id === fullid ? { ...t, unread: false, inInbox: mailAct !== "archive" } : t);
    if (mailAct === "archive") {
      currentBrief.inbox.needsReply = (currentBrief.inbox.needsReply || []).filter((t) => t.id !== fullid);
      currentBrief.inbox.fyi = (currentBrief.inbox.fyi || []).filter((t) => t.id !== fullid);
    } else {
      currentBrief.inbox.needsReply = (currentBrief.inbox.needsReply || []).map(updateThread);
      currentBrief.inbox.fyi = (currentBrief.inbox.fyi || []).map(updateThread);
    }
    updateBriefSectionsInPlace(currentBrief);
    return;
  }

  const taskBtn = e.target.closest("button[data-task-done]");
  if (taskBtn && currentBrief) {
    const { acct, list, task, fullid, title } = taskBtn.dataset;
    if (!(await confirmAction("Complete Google Task?", `Mark "${title}" as completed in Google Tasks?`))) return;
    await call("action:completeTask", { accountId: acct, listId: list, taskId: task });
    currentBrief.tasks = (currentBrief.tasks || []).filter((t) => t.id !== fullid);
    updateBriefSectionsInPlace(currentBrief);
    return;
  }

  const rsvpBtn = e.target.closest("button[data-rsvp]");
  if (rsvpBtn && currentBrief) {
    const { rsvp, acct, cal, ev, title } = rsvpBtn.dataset;
    const label = rsvp === "accepted" ? "Accept" : "Reply Maybe to";
    if (!(await confirmAction("Send calendar RSVP?", `${label} "${title}"?`))) return;
    await call("action:rsvp", { accountId: acct, calendarId: cal, eventId: ev, response: rsvp });
    currentBrief.timeline = (currentBrief.timeline || []).map((x) =>
      x.accountId === acct && x.calendarId === cal && x.eventId === ev ? { ...x, myResponse: rsvp } : x
    );
    updateBriefSectionsInPlace(currentBrief);
    return;
  }

  const suspBtn = e.target.closest("button[data-suspense-add]");
  if (suspBtn && currentBrief) {
    const sid = suspBtn.dataset.suspenseAdd;
    const item = (currentBrief.suspenses || []).find((s) => s.id === sid);
    if (!item) return;
    const when = formatSuspenseDate(item.dueDate, item.dueTime, item.allDay);
    if (!(await confirmAction("Add deadline to Google Calendar?", `Create "${item.title}" on ${when}?`))) return;
    suspBtn.disabled = true;
    try {
      const { event, htmlLink } = await call("action:addSuspenseToCalendar", { suspense: item });
      currentBrief.suspenses = (currentBrief.suspenses || []).map((s) =>
        s.id === sid ? { ...s, onCalendar: true, calendarUrl: htmlLink } : s
      );
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = dayStart.getTime() + DAY;
      if (event && event.endMs > dayStart.getTime() && event.startMs < dayEnd) {
        currentBrief.timeline = [...(currentBrief.timeline || []), event].sort((a, b) => a.startMs - b.startMs);
      }
      updateBriefSectionsInPlace(currentBrief);
    } finally {
      suspBtn.disabled = false;
    }
    return;
  }

  const addAllBtn = e.target.closest("#suspenses-add-all");
  if (addAllBtn && currentBrief) {
    const pending = (currentBrief.suspenses || []).filter((s) => !s.onCalendar && !(currentBrief.archived || {})[s.id]);
    if (!pending.length) return;
    if (!(await confirmAction("Add all deadlines to Google Calendar?", `Create ${pending.length} calendar event(s)?`))) return;
    addAllBtn.disabled = true;
    try {
      const res = await call("action:addAllSuspensesToCalendar", { suspenses: pending });
      const byId = new Map((res.suspenses || []).map((s) => [s.id, s]));
      currentBrief.suspenses = (currentBrief.suspenses || []).map((s) => byId.get(s.id) || s);
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const dayEnd = dayStart.getTime() + DAY;
      const todayEvents = (res.createdEvents || []).filter((ev) => ev.endMs > dayStart.getTime() && ev.startMs < dayEnd);
      if (todayEvents.length) {
        currentBrief.timeline = [...(currentBrief.timeline || []), ...todayEvents].sort((a, b) => a.startMs - b.startMs);
      }
      updateBriefSectionsInPlace(currentBrief);
    } finally {
      addAllBtn.disabled = false;
    }
    return;
  }

  const webhookBtn = e.target.closest(".spot-webhook-btn");
  if (webhookBtn) {
    const action = webhookActions.get(webhookBtn.dataset.webhookKey);
    if (!action) return;
    webhookBtn.disabled = true;
    webhookBtn.textContent = "Sending…";
    try {
      const { grokbotWebhookUrl } = await call("settings:get");
      if (!grokbotWebhookUrl) throw new Error("Configure the Agent Webhook URL in Settings first.");
      const parsed = new URL(grokbotWebhookUrl);
      if (parsed.protocol !== "https:") throw new Error("Webhook URL must use https://.");
      await call("grokbot:triggerAction", { action });
      webhookBtn.textContent = "Sent ✓";
    } catch (err) {
      webhookBtn.disabled = false;
      webhookBtn.textContent = "Send to agent";
      setBriefStatus(err?.message || String(err), "err");
    }
  }
});

window.addEventListener("morningbrief:refresh", () => {
  document.documentElement.classList.remove("intro-pending");
  document.body.classList.add("brief-switched");
  render().catch(() => {});
});

window.addEventListener("morningbrief:state", (e) => {
  setBgRefreshing(Boolean(e.detail?.refreshing));
});

render();
