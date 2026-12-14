import { call } from "../lib/messaging.js";
import { resolveTheme, watchSystemTheme } from "../lib/sun.js";
import { AI_PROVIDERS } from "../ai/llm.js";

const $ = (id) => document.getElementById(id);

function status(el, text, kind = "") {
  el.textContent = text;
  el.className = `status ${kind}`;
}

// ---------- settings ----------

let activeAiProvider = "google";
const aiState = {
  google: { key: "", model: "", models: null },
  openai: { key: "", model: "", models: null },
  anthropic: { key: "", model: "", models: null },
};

async function loadSettings() {
  const s = await call("settings:get");
  for (const k of ["googleClientId", "googleClientSecret", "googleRedirectMode", "microsoftClientId", "microsoftTenant", "briefTime", "todoDocUrl", "grokbotEmail", "suspenseKeywords", "suspensePrefix", "canvasBaseUrl", "canvasToken", "grokbotWebhookUrl", "grokbotWebhookKey"]) {
    $(k).value = s[k] ?? "";
  }
  const mode = s.themeMode === "light" || s.themeMode === "dark" ? s.themeMode : "system";
  $("themeMode").value = mode;
  document.documentElement.dataset.theme = resolveTheme({ ...s, themeMode: mode });
  showThemeStatus(mode);
  $("autoBuildEnabled").checked = s.autoBuildEnabled !== false;
  $("openOnStartup").checked = Boolean(s.openOnStartup);
  $("autoAddSuspenses").checked = Boolean(s.autoAddSuspenses);
  if ($("soundEnabled")) $("soundEnabled").checked = s.soundEnabled !== false;

  for (const [pid, spec] of Object.entries(AI_PROVIDERS)) {
    aiState[pid].key = s[spec.keyField] || "";
    aiState[pid].model = s[spec.modelField] || "";
  }
  activeAiProvider = AI_PROVIDERS[s.aiProvider] ? s.aiProvider : "google";
  if ($("aiProvider")) $("aiProvider").value = activeAiProvider;
  renderAiProvider(activeAiProvider);

  const oauthWrap = $("oauth-clients-wrap");
  if (oauthWrap) oauthWrap.open = !String(s.googleClientId || "").trim();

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

function showThemeStatus(mode) {
  const resolved = resolveTheme({ themeMode: mode });
  if (mode === "light" || mode === "dark") {
    status($("theme-status"), `Always ${resolved}`);
  } else {
    status($("theme-status"), `Matching device (${resolved})`);
  }
}

watchSystemTheme(() => {
  const mode = $("themeMode")?.value || "system";
  if (mode === "system") {
    document.documentElement.dataset.theme = resolveTheme({ themeMode: "system" });
    showThemeStatus("system");
  }
});

$("save-theme").onclick = async () => {
  const s = await call("settings:save", {
    patch: {
      themeMode: $("themeMode").value,
      soundEnabled: $("soundEnabled")?.checked !== false,
    },
  });
  document.documentElement.dataset.theme = resolveTheme(s);
  showThemeStatus(s.themeMode);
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
  const current = (await call("settings:get")).suspenseAccounts || {};
  const suspenseAccounts = { ...current };
  for (const cb of document.querySelectorAll('#suspense-accounts input[type="checkbox"][data-suspense-acct]')) {
    suspenseAccounts[cb.dataset.suspenseAcct] = cb.checked;
  }
  await call("settings:save", {
    patch: {
      briefTime: $("briefTime").value || "06:00",
      autoBuildEnabled: $("autoBuildEnabled").checked,
      openOnStartup: $("openOnStartup").checked,
      autoAddSuspenses: $("autoAddSuspenses").checked,
      suspenseKeywords: $("suspenseKeywords").value.trim(),
      suspensePrefix: $("suspensePrefix").value.trim(),
      suspenseAccounts,
      todoDocUrl: $("todoDocUrl").value.trim(),
      grokbotEmail: $("grokbotEmail").value.trim(),
    },
  });
  await showSchedule();
  if (!$("schedule-status").textContent) status($("schedule-status"), "Saved", "ok");
};

$("send-grokbot").onclick = async () => {
  status($("schedule-status"), "Sending to agent…");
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
    }
    await call("settings:save", { patch: { grokbotWebhookUrl, grokbotWebhookKey } });
    status($("webhook-status"), "Saved", "ok");
  } catch (e) {
    status($("webhook-status"), e.message, "err");
  }
};

// ---------- AI Provider ----------

const AI_HELP = {
  google: 'Key from <a href="https://aistudio.google.com/apikey" target="_blank">aistudio.google.com</a>. Recommend a lightweight model (e.g. Gemini Flash) for fast, low-cost daily triage.',
  openai: 'Key from <a href="https://platform.openai.com/api-keys" target="_blank">platform.openai.com</a>. Recommend a lightweight model (e.g. GPT-4.1 mini or GPT-4o mini) for fast, low-cost daily triage.',
  anthropic: 'Key from <a href="https://console.anthropic.com/settings/keys" target="_blank">console.anthropic.com</a>. Recommend a lightweight model (e.g. Claude Haiku) for fast, low-cost daily triage.',
};

function preferredAiModel(providerId, models, current) {
  if (current && models.some((m) => m.id === current)) return current;
  if (providerId === "openai") {
    return (
      models.find((m) => /^gpt-4\.1-mini$/i.test(m.id)) ||
      models.find((m) => /^gpt-4o-mini$/i.test(m.id)) ||
      models.find((m) => /^gpt-5-mini$/i.test(m.id)) ||
      models.find((m) => /^gpt-4o$/i.test(m.id)) ||
      models[0]
    )?.id || "";
  }
  if (providerId === "anthropic") {
    return (
      models.find((m) => /claude.*haiku/i.test(m.id)) ||
      models.find((m) => /claude.*sonnet/i.test(m.id)) ||
      models[0]
    )?.id || "";
  }
  return (models.find((m) => /flash/i.test(m.id) && !/lite|image|tts|live/i.test(m.id)) || models[0])?.id || "";
}

function stashCurrentAiInputs() {
  const st = aiState[activeAiProvider];
  if (!st) return;
  if ($("aiApiKey")) st.key = $("aiApiKey").value.trim();
  if ($("aiModel")) st.model = $("aiModel").value;
}

function renderAiProvider(providerId) {
  const spec = AI_PROVIDERS[providerId] || AI_PROVIDERS.google;
  const st = aiState[spec.id];
  if ($("ai-provider-help")) $("ai-provider-help").innerHTML = AI_HELP[spec.id] || "";
  if ($("aiApiKey")) {
    $("aiApiKey").placeholder = spec.keyPlaceholder;
    $("aiApiKey").value = st.key || "";
  }
  const select = $("aiModel");
  if (!select) return;
  if (Array.isArray(st.models) && st.models.length) {
    select.innerHTML = st.models
      .map((m) => {
        const text = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
        return `<option value="${escapeHtml(m.id)}">${escapeHtml(text)}</option>`;
      })
      .join("");
    const chosen = preferredAiModel(spec.id, st.models, st.model);
    if (chosen) {
      select.value = chosen;
      st.model = chosen;
    }
  } else if (st.model) {
    select.innerHTML = `<option value="${escapeHtml(st.model)}">${escapeHtml(st.model)}</option>`;
  } else {
    select.innerHTML = `<option value="">— load models —</option>`;
  }
}

$("aiProvider").onchange = () => {
  stashCurrentAiInputs();
  activeAiProvider = AI_PROVIDERS[$("aiProvider").value] ? $("aiProvider").value : "google";
  status($("ai-status"), "");
  renderAiProvider(activeAiProvider);
};

$("load-models").onclick = async () => {
  stashCurrentAiInputs();
  const spec = AI_PROVIDERS[activeAiProvider];
  const key = aiState[spec.id].key;
  status($("ai-status"), `Loading ${spec.name} models…`);
  try {
    const models = await call("ai:models", { provider: spec.id, key });
    aiState[spec.id].models = models;
    renderAiProvider(spec.id);
    status($("ai-status"), `${models.length} models available`, "ok");
  } catch (e) {
    status($("ai-status"), e.message, "err");
  }
};

$("save-ai").onclick = async () => {
  stashCurrentAiInputs();
  const patch = { aiProvider: activeAiProvider };
  for (const [pid, spec] of Object.entries(AI_PROVIDERS)) {
    patch[spec.keyField] = aiState[pid].key;
    patch[spec.modelField] = aiState[pid].model;
  }
  await call("settings:save", { patch });
  status($("ai-status"), `Saved (${AI_PROVIDERS[activeAiProvider].name})`, "ok");
};

$("test-ai").onclick = async () => {
  stashCurrentAiInputs();
  const spec = AI_PROVIDERS[activeAiProvider];
  const { key, model } = aiState[spec.id];
  status($("ai-status"), `Testing ${spec.name}…`);
  try {
    const text = await call("ai:test", { provider: spec.id, key, model });
    status($("ai-status"), text.trim(), "ok");
  } catch (e) {
    status($("ai-status"), e.message, "err");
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
    if (origin) $("canvasBaseUrl").value = origin;
    await call("settings:save", { patch: { canvasBaseUrl: origin, canvasToken: token } });
    if (origin) call("sync:run", { accountId: "canvas" }).catch(() => {});
    status($("canvas-status"), origin ? (token ? "Saved (token)" : "Saved (Canvas session)") : "Cleared", "ok");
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
    const res = await call("canvas:test", { baseUrl: origin, token });
    call("sync:run", { accountId: "canvas" }).catch(() => {});
    status($("canvas-status"), `Connected as ${res.userName} · ${res.courseCount} active courses`, "ok");
  } catch (e) {
    status($("canvas-status"), e.message, "err");
  }
};

if ($("signin-canvas")) {
  $("signin-canvas").onclick = async () => {
    try {
      const origin = canvasOrigin($("canvasBaseUrl").value);
      if (!origin) throw new Error("Enter your Canvas URL first");
      $("canvasBaseUrl").value = origin;
      status($("canvas-status"), "Opening Canvas sign-in window…");
      await browser.identity.openCanvasLogin(origin);
      call("sync:run", { accountId: "canvas" }).catch(() => {});
      status($("canvas-status"), "Canvas sign-in window closed — syncing grades (click Test to verify)");
    } catch (e) {
      status($("canvas-status"), e.message, "err");
    }
  };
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

function renderSuspenseAccounts(accounts = [], savedMap = null) {
  const wrap = $("suspense-accounts-wrap");
  const list = $("suspense-accounts");
  if (!wrap || !list) return;
  if (!accounts.length) {
    wrap.hidden = true;
    list.innerHTML = "";
    return;
  }
  wrap.hidden = false;
  list.innerHTML = accounts
    .map((a) => {
      const checked = savedMap?.[a.id] !== false;
      const badge = a.label ? `<span class="pill">${escapeHtml(a.label)}</span>` : "";
      return `<label class="check-row">
        <input type="checkbox" data-suspense-acct="${escapeHtml(a.id)}" ${checked ? "checked" : ""} />
        <span>${escapeHtml(a.email)}</span>
        ${badge}
      </label>`;
    })
    .join("");
}

async function renderAccounts() {
  const list = $("accounts");
  const [accounts, s] = await Promise.all([call("accounts:list"), call("settings:get")]);
  renderSuspenseAccounts(accounts, s.suspenseAccounts || {});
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
    await call("accounts:addMicrosoft", {});
    await renderAccounts();
    await renderCalendars().catch(() => {});
  } catch (e) {
    alert(e.message);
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
    refreshSectionNav();
    return;
  }

  card.hidden = false;
  refreshSectionNav();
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

// ---------- section rail ----------

let refreshSectionNav = () => {};

function initSectionNav() {
  const nav = $("section-nav");
  if (!nav) return;
  const entries = [...nav.querySelectorAll('a[href^="#"]')]
    .map((link) => ({ link, section: document.getElementById(link.getAttribute("href").slice(1)) }))
    .filter((x) => x.section);
  if (!entries.length) return;

  const sync = () => {
    const visible = entries.filter(({ link, section }) => {
      link.hidden = section.hidden;
      return !section.hidden;
    });
    if (!visible.length) return;
    const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 24;
    let current = visible[0];
    if (atBottom) {
      current = visible[visible.length - 1];
    } else {
      for (const item of visible) {
        if (item.section.getBoundingClientRect().top <= 120) current = item;
      }
    }
    for (const { link } of entries) {
      link.classList.toggle("is-active", link === current.link);
    }
  };

  refreshSectionNav = sync;
  window.addEventListener("scroll", sync, { passive: true });
  window.addEventListener("resize", sync, { passive: true });
  sync();
}

// ---------- boot ----------

if ($("preview-sound")) {
  $("preview-sound").onclick = () => browser.runtime?.playSound?.("open", { force: true }).catch(() => {});
}

initSectionNav();
await loadSettings();
await renderAccounts();
await renderCalendars();
refreshSectionNav();
