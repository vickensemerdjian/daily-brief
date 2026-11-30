import { call } from "../lib/messaging.js";
import { getSunTimes, resolveTheme } from "../lib/sun.js";

const $ = (id) => document.getElementById(id);

const ORIGINS = browser.runtime.getManifest().host_permissions;

function status(el, text, kind = "") {
  el.textContent = text;
  el.className = `status ${kind}`;
}

// ---------- host permissions (MV3 makes them user-grantable) ----------

async function checkPerms() {
  const has = await browser.permissions.contains({ origins: ORIGINS });
  $("perm-card").hidden = has;
  return has;
}
$("grant-perms").onclick = async () => {
  await browser.permissions.request({ origins: ORIGINS });
  await checkPerms();
};

// ---------- settings ----------

async function loadSettings() {
  const s = await call("settings:get");
  for (const k of ["googleClientId", "googleClientSecret", "googleRedirectMode", "microsoftClientId", "microsoftTenant", "geminiApiKey", "briefTime", "todoDocUrl", "grokbotEmail", "canvasBaseUrl", "canvasToken", "grokbotWebhookUrl", "grokbotWebhookKey", "themeMode", "locationName", "locationLat", "locationLng"]) {
    $(k).value = s[k] ?? "";
  }
  document.documentElement.dataset.theme = resolveTheme(s);
  showSunPreview(s);
  $("autoBuildEnabled").checked = s.autoBuildEnabled !== false;
  $("openOnStartup").checked = Boolean(s.openOnStartup);
  $("autoAddSuspenses").checked = Boolean(s.autoAddSuspenses);
  if ($("soundEnabled")) $("soundEnabled").checked = s.soundEnabled !== false;
  if (s.geminiModel) {
    $("geminiModel").innerHTML = `<option value="${s.geminiModel}">${s.geminiModel}</option>`;
  }
  const uris = await call("auth:redirectUris");
  $("uri-loopback").textContent = uris.loopback;
  $("uri-extension").textContent = uris.extension;
  $("uri-ms-extension").textContent = uris.microsoft;
  await showSchedule();
}

async function showSchedule() {
  const [when, gb] = await Promise.all([
    call("schedule:get"),
    call("grokbot:status").catch(() => null),
  ]);
  const parts = [];
  if (when) parts.push(`Next brief: ${new Date(when).toLocaleString()}`);
  if (gb?.lastSentDate) parts.push(`Last email: ${gb.lastSentDate}`);
  if (gb?.lastError) parts.push(`Email error: ${gb.lastError}`);
  if (parts.length) {
    status($("schedule-status"), parts.join(" · "), gb?.lastError ? "err" : "");
  }
}

function showSunPreview(s) {
  const lat = Number(s?.locationLat);
  const lng = Number(s?.locationLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const { sunrise, sunset } = getSunTimes(new Date(), lat, lng);
  if (sunrise && sunset) {
    const fmt = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    status($("theme-status"), `Sunrise ${fmt(sunrise)} · Sunset ${fmt(sunset)}`);
  }
}

$("save-theme").onclick = async () => {
  const lat = parseFloat($("locationLat").value);
  const lng = parseFloat($("locationLng").value);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    status($("theme-status"), "Enter valid latitude (-90..90) and longitude (-180..180)", "err");
    return;
  }
  const s = await call("settings:save", {
    patch: {
      themeMode: $("themeMode").value,
      soundEnabled: $("soundEnabled")?.checked !== false,
      locationName: $("locationName").value.trim(),
      locationLat: lat,
      locationLng: lng,
    },
  });
  document.documentElement.dataset.theme = resolveTheme(s);
  showSunPreview(s);
};

$("detect-location").onclick = () => {
  if (!navigator.geolocation) {
    status($("theme-status"), "Geolocation unavailable; enter coordinates manually", "err");
    return;
  }
  status($("theme-status"), "Detecting location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      $("locationLat").value = pos.coords.latitude.toFixed(4);
      $("locationLng").value = pos.coords.longitude.toFixed(4);
      if (!$("locationName").value.trim()) $("locationName").value = "Current location";
      showSunPreview({ locationLat: pos.coords.latitude, locationLng: pos.coords.longitude });
    },
    (err) => status($("theme-status"), err.message || "Location permission denied", "err"),
    { timeout: 10_000 }
  );
};

$("save-google").onclick = async () => {
  try {
    await call("settings:save", {
      patch: {
        googleClientId: $("googleClientId").value.trim(),
        googleClientSecret: $("googleClientSecret").value.trim(),
        googleRedirectMode: $("googleRedirectMode").value,
      },
    });
    status($("google-status"), "Saved", "ok");
  } catch (e) {
    status($("google-status"), e.message, "err");
  }
};

$("save-ms").onclick = async () => {
  try {
    await call("settings:save", {
      patch: {
        microsoftClientId: $("microsoftClientId").value.trim(),
        microsoftTenant: $("microsoftTenant").value.trim() || "common",
      },
    });
    status($("ms-status"), "Saved", "ok");
  } catch (e) {
    status($("ms-status"), e.message, "err");
  }
};

$("save-schedule").onclick = async () => {
  await call("settings:save", {
    patch: {
      briefTime: $("briefTime").value || "06:00",
      autoBuildEnabled: $("autoBuildEnabled").checked,
      openOnStartup: $("openOnStartup").checked,
      autoAddSuspenses: $("autoAddSuspenses").checked,
      todoDocUrl: $("todoDocUrl").value.trim(),
      grokbotEmail: $("grokbotEmail").value.trim(),
    },
  });
  await showSchedule();
  if (!$("schedule-status").textContent) status($("schedule-status"), "Saved", "ok");
};

$("send-grokbot").onclick = async () => {
  status($("schedule-status"), "Sending to Grok Bot…");
  try {
    const res = await call("grokbot:sendNow");
    status($("schedule-status"), `Sent to ${res.to} from ${res.from}`, "ok");
  } catch (e) {
    status($("schedule-status"), e.message, "err");
  }
};

$("save-webhook").onclick = async () => {
  const grokbotWebhookUrl = $("grokbotWebhookUrl").value.trim();
  const grokbotWebhookKey = $("grokbotWebhookKey").value.trim();
  try {
    if (grokbotWebhookUrl) {
      let parsed;
      try {
        parsed = new URL(grokbotWebhookUrl);
      } catch {
        throw new Error("Enter a valid HTTPS webhook URL.");
      }
      if (parsed.protocol !== "https:") {
        throw new Error("Webhook URL must use https://.");
      }
      const origin = `${parsed.origin}/*`;
      const granted = await browser.permissions.request({ origins: [origin] });
      if (!granted) throw new Error(`Host permission denied for ${parsed.origin}`);
    }
    await call("settings:save", { patch: { grokbotWebhookUrl, grokbotWebhookKey } });
    status($("webhook-status"), "Saved", "ok");
  } catch (e) {
    status($("webhook-status"), e.message, "err");
  }
};

// ---------- Gemini ----------

$("load-models").onclick = async () => {
  const key = $("geminiApiKey").value.trim();
  status($("gemini-status"), "Loading models…");
  try {
    const models = await call("gemini:models", { key });
    const current = $("geminiModel").value;
    $("geminiModel").innerHTML = models
      .map((m) => `<option value="${m.id}">${m.label} (${m.id})</option>`)
      .join("");
    const preferred = models.find((m) => m.id === current) || models.find((m) => /flash/.test(m.id) && !/lite|image|tts|live/.test(m.id));
    if (preferred) $("geminiModel").value = preferred.id;
    status($("gemini-status"), `${models.length} models available`, "ok");
  } catch (e) {
    status($("gemini-status"), e.message, "err");
  }
};

$("save-gemini").onclick = async () => {
  await call("settings:save", {
    patch: { geminiApiKey: $("geminiApiKey").value.trim(), geminiModel: $("geminiModel").value },
  });
  status($("gemini-status"), "Saved", "ok");
};

$("test-gemini").onclick = async () => {
  status($("gemini-status"), "Testing…");
  try {
    const text = await call("gemini:test");
    status($("gemini-status"), text.trim(), "ok");
  } catch (e) {
    status($("gemini-status"), e.message, "err");
  }
};

// ---------- Canvas LMS ----------

function canvasOrigin(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  return u.origin;
}

$("save-canvas").onclick = async () => {
  try {
    const rawUrl = $("canvasBaseUrl").value.trim();
    const token = $("canvasToken").value.trim();
    const origin = rawUrl ? canvasOrigin(rawUrl) : "";
    if (origin) {
      $("canvasBaseUrl").value = origin;
      // Call permissions.request synchronously in the click handler before any await.
      const ok = await browser.permissions.request({ origins: [`${origin}/*`] });
      if (!ok) {
        status($("canvas-status"), "Permission denied for Canvas host", "err");
        return;
      }
    }
    await call("settings:save", { patch: { canvasBaseUrl: origin, canvasToken: token } });
    status($("canvas-status"), origin ? (token ? "Saved (token)" : "Saved (browser session)") : "Cleared", "ok");
  } catch (e) {
    status($("canvas-status"), e.message, "err");
  }
};

$("test-canvas").onclick = async () => {
  status($("canvas-status"), "Testing…");
  try {
    const origin = canvasOrigin($("canvasBaseUrl").value);
    const token = $("canvasToken").value.trim();
    if (!origin) throw new Error("Enter your Canvas URL first");
    const ok = await browser.permissions.request({ origins: [`${origin}/*`] });
    if (!ok) throw new Error("Host permission denied for Canvas");
    const res = await call("canvas:test", { baseUrl: origin, token });
    status($("canvas-status"), `Connected as ${res.userName} · ${res.courseCount} active courses`, "ok");
  } catch (e) {
    status($("canvas-status"), e.message, "err");
  }
};

if (window.__MORNING_BRIEF_MACOS__) {
  const signinBtn = $("signin-canvas");
  if (signinBtn) {
    signinBtn.hidden = false;
    signinBtn.onclick = async () => {
      try {
        const origin = canvasOrigin($("canvasBaseUrl").value);
        if (!origin) throw new Error("Enter your Canvas URL first");
        $("canvasBaseUrl").value = origin;
        status($("canvas-status"), "Opening Canvas sign-in window…");
        await browser.identity.openCanvasLogin(origin);
        status($("canvas-status"), "Canvas sign-in window closed — click Test to verify");
      } catch (e) {
        status($("canvas-status"), e.message, "err");
      }
    };
  }
}

// ---------- accounts ----------

const PALETTE = ["#6e56cf", "#0090ff", "#12a594", "#e5484d", "#f76b15", "#d6409f"];
function defaultColor(id = "") {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function avatar(a) {
  return a.picture
    ? `<img src="${a.picture}" alt="" referrerpolicy="no-referrer" />`
    : `<span class="avatar">${(a.name || a.email)[0].toUpperCase()}</span>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function renderAccounts() {
  const list = $("accounts");
  const accounts = await call("accounts:list");
  if (!accounts.length) {
    list.innerHTML = `<li class="empty">No accounts connected yet</li>`;
    return;
  }
  list.innerHTML = accounts
    .map((a) => {
      const pill = a.needsReconnect
        ? `<span class="pill bad">Reconnect needed</span>`
        : `<span class="pill ok">Connected</span>`;
      const color = a.color || defaultColor(a.id);
      const label = a.label || "";
      const placeholder = a.email.split("@")[0];
      return `<li data-id="${escapeHtml(a.id)}" data-email="${escapeHtml(a.email)}">
        ${avatar(a)}
        <div class="who">${escapeHtml(a.name)}<small>${escapeHtml(a.email)} · ${pill}</small>
          <div class="acct-meta">
            <input type="color" class="acct-color" value="${escapeHtml(color)}" title="Account badge color" />
            <input type="text" class="acct-label" value="${escapeHtml(label)}" placeholder="${escapeHtml(placeholder)}" title="Display label" />
          </div>
          <small class="test-result"></small></div>
        ${a.needsReconnect ? `<button class="primary" data-act="reconnect">Reconnect</button>` : `<button data-act="test">Test</button>`}
        <button class="danger" data-act="remove">Remove</button>
      </li>`;
    })
    .join("");
}

$("accounts").onchange = async (ev) => {
  const input = ev.target.closest(".acct-color, .acct-label");
  if (!input) return;
  const li = input.closest("li");
  const patch = input.classList.contains("acct-color")
    ? { color: input.value }
    : { label: input.value.trim() };
  await call("accounts:update", { id: li.dataset.id, ...patch });
  const out = li.querySelector(".test-result");
  out.textContent = "Saved label/color";
};

$("accounts").onclick = async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (!btn) return;
  const li = btn.closest("li");
  const { id, email } = li.dataset;
  const out = li.querySelector(".test-result");
  btn.disabled = true;
  try {
    if (btn.dataset.act === "remove") {
      await call("accounts:remove", { id });
    } else if (btn.dataset.act === "reconnect") {
      await call(id.startsWith("microsoft:") ? "accounts:addMicrosoft" : "accounts:addGoogle", { loginHint: email });
    } else if (btn.dataset.act === "test") {
      out.textContent = "Testing…";
      const r = await call("accounts:test", { id });
      out.textContent = r.readOnly
        ? `✓ ${r.inboxUnread} unread (read-only mail)`
        : `✓ ${r.inboxUnread} unread · ${r.eventsToday} events today · ${r.taskLists} task lists`;
      btn.disabled = false;
      return;
    }
    await renderAccounts();
    await renderCalendars().catch(() => {});
  } catch (e) {
    out.textContent = e.message;
    btn.disabled = false;
    if (e.reconnect) await renderAccounts();
  }
};

$("add-google").onclick = async () => {
  const btn = $("add-google");
  btn.disabled = true;
  try {
    if (!(await checkPerms())) throw new Error("Grant network access first (top of page).");
    await call("accounts:addGoogle", {});
    await renderAccounts();
    await renderCalendars().catch(() => {});
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
};

$("add-microsoft").onclick = async () => {
  const btn = $("add-microsoft");
  btn.disabled = true;
  try {
    if (!(await checkPerms())) throw new Error("Grant network access first (top of page).");
    await call("accounts:addMicrosoft", {});
    await renderAccounts();
    await renderCalendars().catch(() => {});
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
};

// ---------- desktop login sync ----------

async function renderSyncCard() {
  const card = $("sync-card");
  if (!card) return;
  try {
    const { desktopSyncStatus, extensionSyncMeta } = await call("desktop:status");
    card.hidden = false;
    if (window.__MORNING_BRIEF_MACOS__) {
      $("sync-card-title").textContent = "Synced from Zen Extension";
      $("sync-card-desc").textContent =
        "Logins, OAuth tokens, Canvas sessions, and settings sync automatically from the Morning Brief extension in Zen Browser.";
      $("sync-desktop-now").hidden = true;
      if (extensionSyncMeta?.lastSyncedAt) {
        const when = new Date(extensionSyncMeta.lastSyncedAt).toLocaleString();
        const accts = extensionSyncMeta.accountCount ?? 0;
        const cookies = extensionSyncMeta.canvasCookieCount ?? 0;
        const cookiePart = cookies ? ` · ${cookies} Canvas cookie(s)` : "";
        status($("sync-desktop-status"), `Last synced ${when} · ${accts} account(s)${cookiePart}`, "ok");
      } else {
        status(
          $("sync-desktop-status"),
          "Waiting for first sync from Zen — reload the extension in Zen or click “Sync logins to Mac App” there."
        );
      }
      return;
    }

    $("options-subtitle").textContent = "Login & sync companion for Morning Brief.app";
    $("sync-card-title").textContent = "Mac App Login Sync";
    $("sync-card-desc").textContent =
      "Connected accounts, Canvas browser sessions, and settings sync automatically to Morning Brief.app (even when it is closed).";
    $("sync-desktop-now").hidden = false;

    if (desktopSyncStatus?.ok) {
      const when = new Date(desktopSyncStatus.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      const accts = desktopSyncStatus.accounts ?? 0;
      const cookies = desktopSyncStatus.canvasCookies ?? 0;
      const cookiePart = cookies ? ` · ${cookies} Canvas cookie(s)` : "";
      status($("sync-desktop-status"), `Synced at ${when} · ${accts} account(s)${cookiePart}`, "ok");
    } else if (desktopSyncStatus?.error) {
      status($("sync-desktop-status"), `Sync error: ${desktopSyncStatus.error}`, "err");
    } else {
      status($("sync-desktop-status"), "Not synced yet — click “Sync logins to Mac App” after installing Morning Brief.app.");
    }
  } catch {
    // ignore if status handler unavailable
  }
}

$("sync-desktop-now").onclick = async () => {
  const btn = $("sync-desktop-now");
  btn.disabled = true;
  status($("sync-desktop-status"), "Syncing to Morning Brief.app…");
  try {
    await call("desktop:syncNow");
    await renderSyncCard();
  } catch (e) {
    status($("sync-desktop-status"), e.message, "err");
  } finally {
    btn.disabled = false;
  }
};

// ---------- calendars ----------

function safeCssColor(color) {
  return /^#[0-9a-f]{3,8}$/i.test(String(color || "").trim()) ? color.trim() : "var(--accent)";
}

async function renderCalendars({ refresh = false } = {}) {
  const card = $("calendars-card");
  const listEl = $("calendars-list");
  if (!card || !listEl) return;

  let res;
  try {
    res = await call("calendars:list", { refresh });
  } catch {
    card.hidden = true;
    return;
  }

  card.hidden = false;
  const groups = res?.accounts || [];
  const saveBtn = $("save-calendars");
  if (!groups.length) {
    listEl.innerHTML = `<p class="cal-empty">Connect a Google account above to choose calendars.</p>`;
    if (saveBtn) saveBtn.disabled = true;
    return;
  }

  let hasAnyCalendar = false;
  listEl.innerHTML = groups
    .map((g) => {
      const heading = g.label && g.label !== g.email ? `${g.label} (${g.email})` : g.email;
      let body;
      if (g.needsReconnect) {
        body = `<p class="cal-empty">Reconnect account to view calendars.</p>`;
      } else if (!g.calendars?.length) {
        body = `<p class="cal-empty">${g.error ? escapeHtml(g.error) : "No calendars found — click Refresh list."}</p>`;
      } else {
        hasAnyCalendar = true;
        body = `<ul class="cal-items">${g.calendars
          .map((c) => {
            const badge = c.primary ? `<span class="pill">Primary</span>` : "";
            return `<li><label class="check-row"><input type="checkbox" data-cal-key="${escapeHtml(c.key)}" ${c.visible ? "checked" : ""} /><span class="cal-swatch" style="background:${safeCssColor(c.color)}"></span><span>${escapeHtml(c.name)}</span>${badge}</label></li>`;
          })
          .join("")}</ul>`;
      }
      const errNote = g.error && g.calendars?.length ? `<p class="status err">${escapeHtml(g.error)}</p>` : "";
      return `<div class="cal-group"><div class="cal-group-head"><span>${escapeHtml(heading)}</span></div>${body}${errNote}</div>`;
    })
    .join("");
  if (saveBtn) saveBtn.disabled = !hasAnyCalendar;
}

if ($("refresh-calendars")) {
  $("refresh-calendars").onclick = async () => {
    const btn = $("refresh-calendars");
    btn.disabled = true;
    status($("calendars-status"), "Refreshing calendars…");
    try {
      await renderCalendars({ refresh: true });
      status($("calendars-status"), "List refreshed", "ok");
    } catch (e) {
      status($("calendars-status"), e.message, "err");
    } finally {
      btn.disabled = false;
    }
  };
}

if ($("save-calendars")) {
  $("save-calendars").onclick = async () => {
    const btn = $("save-calendars");
    const boxes = [...$("calendars-list").querySelectorAll('input[type="checkbox"][data-cal-key]')];
    btn.disabled = true;
    status($("calendars-status"), "Saving & updating schedule…");
    try {
      const current = (await call("settings:get")).calendarVisibility || {};
      const visibility = { ...current };
      for (const cb of boxes) {
        visibility[cb.dataset.calKey] = cb.checked;
      }
      const res = await call("calendars:save", { visibility });
      const shown = boxes.filter((cb) => cb.checked).length;
      const summary = `Saved · ${shown} of ${boxes.length} shown`;
      if (res?.errors?.length) {
        status($("calendars-status"), `${summary} (sync note: ${res.errors[0].error})`, "err");
      } else {
        status($("calendars-status"), summary, "ok");
      }
    } catch (e) {
      status($("calendars-status"), e.message, "err");
    } finally {
      btn.disabled = false;
    }
  };
}

// ---------- boot ----------

if (window.__MORNING_BRIEF_MACOS__) {
  const manualWrap = $("manual-auth-wrap");
  if (manualWrap) manualWrap.open = false;
  const manualSummary = $("manual-auth-summary");
  if (manualSummary) manualSummary.textContent = "Manual account & OAuth overrides (synced from Zen)";
  const previewBtn = $("preview-sound");
  if (previewBtn) {
    previewBtn.hidden = false;
    previewBtn.onclick = () => browser.runtime?.playSound?.("open", { force: true }).catch(() => {});
  }
}

await checkPerms();
await renderSyncCard();
await loadSettings();
await renderAccounts();
await renderCalendars();
