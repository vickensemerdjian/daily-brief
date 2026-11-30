import { call } from "../lib/messaging.js";

const $ = (id) => document.getElementById(id);
const ORIGINS = browser.runtime.getManifest().host_permissions;

function setStatus(el, text, kind = "") {
  el.textContent = text;
  el.className = `status ${kind}`;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

async function checkPerms() {
  const has = await browser.permissions.contains({ origins: ORIGINS });
  $("perm-card").hidden = has;
  return has;
}

$("grant-perms").onclick = async () => {
  await browser.permissions.request({ origins: ORIGINS });
  await checkPerms();
};

$("open-tab").onclick = async () => {
  await browser.runtime.openOptionsPage();
  window.close();
};

async function renderSyncStatus() {
  try {
    const { desktopSyncStatus } = await call("desktop:status");
    if (desktopSyncStatus?.ok) {
      const when = new Date(desktopSyncStatus.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      const accts = desktopSyncStatus.accounts ?? 0;
      const cookies = desktopSyncStatus.canvasCookies ?? 0;
      const cookiePart = cookies ? ` · ${cookies} Canvas cookie(s)` : "";
      setStatus($("sync-status"), `Synced ${when} · ${accts} acct(s)${cookiePart}`, "ok");
    } else if (desktopSyncStatus?.error) {
      setStatus($("sync-status"), `Sync error: ${desktopSyncStatus.error}`, "err");
    } else {
      setStatus($("sync-status"), "Not synced yet");
    }
  } catch {
    setStatus($("sync-status"), "Sync status unavailable");
  }
}

$("sync-now").onclick = async () => {
  const btn = $("sync-now");
  btn.disabled = true;
  setStatus($("sync-status"), "Syncing…");
  try {
    await call("desktop:syncNow");
    await renderSyncStatus();
  } catch (e) {
    setStatus($("sync-status"), e.message, "err");
  } finally {
    btn.disabled = false;
  }
};

function canvasOrigin(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).origin;
}

$("save-canvas").onclick = async () => {
  try {
    const rawUrl = $("canvasBaseUrl").value.trim();
    const token = $("canvasToken").value.trim();
    const origin = rawUrl ? canvasOrigin(rawUrl) : "";
    if (origin) {
      $("canvasBaseUrl").value = origin;
      const ok = await browser.permissions.request({ origins: [`${origin}/*`] });
      if (!ok) throw new Error(`Host permission denied for ${origin}`);
    }
    await call("settings:save", { patch: { canvasBaseUrl: origin, canvasToken: token } });
    setStatus($("canvas-status"), origin ? (token ? "Saved (token)" : "Saved (Zen session)") : "Cleared", "ok");
    setTimeout(renderSyncStatus, 800);
  } catch (e) {
    setStatus($("canvas-status"), e.message, "err");
  }
};

$("test-canvas").onclick = async () => {
  setStatus($("canvas-status"), "Testing…");
  try {
    const origin = canvasOrigin($("canvasBaseUrl").value);
    const token = $("canvasToken").value.trim();
    if (!origin) throw new Error("Enter your Canvas URL first.");
    const ok = await browser.permissions.request({ origins: [`${origin}/*`] });
    if (!ok) throw new Error(`Host permission denied for ${origin}`);
    const res = await call("canvas:test", { baseUrl: origin, token });
    setStatus($("canvas-status"), `✓ ${res.userName}`, "ok");
  } catch (e) {
    setStatus($("canvas-status"), e.message, "err");
  }
};

$("save-oauth").onclick = async () => {
  try {
    await call("settings:save", {
      patch: {
        googleClientId: $("googleClientId").value.trim(),
        googleClientSecret: $("googleClientSecret").value.trim(),
        googleRedirectMode: $("googleRedirectMode").value,
        microsoftClientId: $("microsoftClientId").value.trim(),
        microsoftTenant: $("microsoftTenant").value.trim() || "common",
      },
    });
    setStatus($("oauth-status"), "Saved", "ok");
    setTimeout(renderSyncStatus, 800);
  } catch (e) {
    setStatus($("oauth-status"), e.message, "err");
  }
};

function avatarHtml(a) {
  if (a.picture) return `<img class="avatar-img" src="${escapeHtml(a.picture)}" alt="" referrerpolicy="no-referrer" />`;
  return `<span class="avatar">${escapeHtml((a.name || a.email || "?")[0].toUpperCase())}</span>`;
}

async function renderAccounts() {
  const list = $("accounts");
  const accounts = await call("accounts:list");
  if (!accounts.length) {
    list.innerHTML = `<li class="empty">No accounts connected</li>`;
    return;
  }
  list.innerHTML = accounts
    .map((a) => {
      const pill = a.needsReconnect ? `<span class="pill bad">Reconnect</span>` : `<span class="pill ok">OK</span>`;
      const actionBtn = a.needsReconnect
        ? `<button class="primary small-btn" data-act="reconnect">Reconnect</button>`
        : `<button class="small-btn" data-act="test">Test</button>`;
      return `<li data-id="${escapeHtml(a.id)}" data-email="${escapeHtml(a.email)}">
        ${avatarHtml(a)}
        <div class="who">
          <div class="who-name">${escapeHtml(a.name || a.email)} ${pill}</div>
          <div class="who-sub">${escapeHtml(a.email)}</div>
          <div class="who-msg"></div>
        </div>
        ${actionBtn}
        <button class="danger small-btn" data-act="remove" title="Remove account">×</button>
      </li>`;
    })
    .join("");
}

$("accounts").onclick = async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (!btn) return;
  const li = btn.closest("li");
  const { id, email } = li.dataset;
  const msg = li.querySelector(".who-msg");
  btn.disabled = true;
  try {
    if (btn.dataset.act === "remove") {
      await call("accounts:remove", { id });
      await renderAccounts();
      setTimeout(renderSyncStatus, 800);
    } else if (btn.dataset.act === "reconnect") {
      await call(id.startsWith("microsoft:") ? "accounts:addMicrosoft" : "accounts:addGoogle", { loginHint: email });
      await renderAccounts();
      setTimeout(renderSyncStatus, 500);
    } else if (btn.dataset.act === "test") {
      msg.className = "who-msg";
      msg.textContent = "Testing…";
      const r = await call("accounts:test", { id });
      msg.className = "who-msg ok";
      msg.textContent = `✓ ${r.email}${r.readOnly ? " (read-only)" : ""}`;
      btn.disabled = false;
    }
  } catch (e) {
    msg.className = "who-msg err";
    msg.textContent = e.message;
    btn.disabled = false;
    if (e.reconnect) await renderAccounts();
  }
};

async function addAccount(type) {
  const btn = type === "microsoft" ? $("add-microsoft") : $("add-google");
  btn.disabled = true;
  try {
    if (!(await checkPerms())) throw new Error("Grant OAuth network access first.");
    await call(type === "microsoft" ? "accounts:addMicrosoft" : "accounts:addGoogle", {});
    await renderAccounts();
    setTimeout(renderSyncStatus, 500);
  } catch (e) {
    alert(e.message);
  } finally {
    btn.disabled = false;
  }
}

$("add-google").onclick = () => addAccount("google");
$("add-microsoft").onclick = () => addAccount("microsoft");

async function boot() {
  await checkPerms();
  const [s, uris] = await Promise.all([call("settings:get"), call("auth:redirectUris")]);
  for (const k of ["googleClientId", "googleClientSecret", "googleRedirectMode", "microsoftClientId", "microsoftTenant", "canvasBaseUrl", "canvasToken"]) {
    $(k).value = s[k] ?? "";
  }
  $("oauth-setup").open = !s.googleClientId && !s.microsoftClientId;
  $("uri-loopback").textContent = uris.loopback;
  $("uri-extension").textContent = uris.microsoft;
  await Promise.all([renderAccounts(), renderSyncStatus()]);
}

await boot();
