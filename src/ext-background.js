// Lightweight background worker for the Zen login companion extension.
// Handles OAuth sign-in/refresh, account testing, Canvas session check, and automatic
// Native Messaging sync to Morning Brief.app without loading the AI/sync/IndexedDB stack.

import { getSettings, saveSettings } from "./lib/settings.js";
import { listAccounts, getAccount, removeAccount, publicView, ReconnectRequired } from "./auth/token-store.js";
import { connectGoogleAccount, googleFetch, redirectUris } from "./auth/google-auth.js";
import { connectMicrosoftAccount, graphFetch, microsoftRedirectUri } from "./auth/microsoft-auth.js";
import { pushToDesktopApp, scheduleDesktopSync } from "./lib/desktop-sync.js";

const SYNC_ALARM = "desktop-sync";

async function init() {
  await browser.alarms.clear("daily-brief").catch(() => {});
  await browser.alarms.clear("delta-sync").catch(() => {});
  await browser.alarms.create(SYNC_ALARM, { periodInMinutes: 30 });
  await refreshBadge();
  scheduleDesktopSync("startup", 600);
}

browser.runtime.onInstalled.addListener(async ({ reason }) => {
  await init();
  if (reason === "install") browser.runtime.openOptionsPage();
});
browser.runtime.onStartup.addListener(() => init());

browser.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== SYNC_ALARM) return;
  await pushToDesktopApp({ reason: "alarm" });
  await refreshBadge();
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.accounts || changes.settings)) {
    scheduleDesktopSync("storage", 600);
  }
});

async function refreshBadge() {
  const accounts = await listAccounts();
  const broken = accounts.filter((a) => a.needsReconnect).length;
  if (broken) {
    await browser.action.setBadgeBackgroundColor({ color: "#e5484d" });
    await browser.action.setBadgeText({ text: "!" });
    await browser.action.setTitle({ title: `Morning Brief: ${broken} account(s) need reconnecting` });
    return;
  }
  await browser.action.setBadgeText({ text: "" });
  await browser.action.setTitle({ title: "Morning Brief — Manage Logins" });
}

async function testCanvasLogin({ baseUrl, token }) {
  const s = await getSettings();
  const raw = String(baseUrl ?? s.canvasBaseUrl ?? "").trim();
  if (!raw) throw new Error("Enter your Canvas URL first.");
  const origin = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).origin;
  const tok = String(token ?? s.canvasToken ?? "").trim();

  const headers = { Accept: "application/json" };
  if (tok) headers.Authorization = `Bearer ${tok}`;
  const res = await fetch(`${origin}/api/v1/users/self`, {
    headers,
    credentials: tok ? "omit" : "include",
  });
  if (res.status === 401) {
    throw new Error(tok ? "Canvas token is invalid or expired (401)." : "Not signed in to Canvas — log into Canvas in Zen first.");
  }
  if (res.status === 403) throw new Error("Canvas access denied (403).");
  if (!res.ok) throw new Error(`Canvas error ${res.status}: ${res.statusText}`);
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    throw new Error("Canvas redirected to login — log into Canvas in Zen first.");
  }
  const text = (await res.text()).replace(/^while\s*\(1\)\s*;\s*/, "");
  const user = JSON.parse(text);
  return { userName: user.name || user.short_name || user.login_id || "Canvas user" };
}

const handlers = {
  "settings:get": () => getSettings(),
  "settings:save": ({ patch }) => saveSettings(patch),
  "auth:redirectUris": () => ({ ...redirectUris(), microsoft: microsoftRedirectUri() }),
  "accounts:list": async () => (await listAccounts()).map(publicView),
  "accounts:addGoogle": async ({ loginHint }) => {
    const acct = await connectGoogleAccount({ loginHint });
    await refreshBadge();
    scheduleDesktopSync("account-added", 200);
    return publicView(acct);
  },
  "accounts:addMicrosoft": async ({ loginHint }) => {
    const acct = await connectMicrosoftAccount({ loginHint });
    await refreshBadge();
    scheduleDesktopSync("account-added", 200);
    return publicView(acct);
  },
  "accounts:remove": async ({ id }) => {
    await removeAccount(id);
    await refreshBadge();
    scheduleDesktopSync("account-removed", 200);
    return true;
  },
  "accounts:test": async ({ id }) => {
    const acct = await getAccount(id);
    if (!acct) throw new Error(`Unknown account ${id}`);
    if (acct.provider === "microsoft") {
      const me = await graphFetch(id, "/me");
      return { email: me.mail || me.userPrincipalName, readOnly: true };
    }
    const info = await googleFetch(id, "https://openidconnect.googleapis.com/v1/userinfo");
    return { email: info.email || acct.email };
  },
  "canvas:test": (payload) => testCanvasLogin(payload || {}),
  "desktop:syncNow": () => pushToDesktopApp({ reason: "manual", throwOnError: true }),
  "desktop:status": async () => browser.storage.local.get(["desktopSyncStatus"]),
};

browser.runtime.onMessage.addListener((msg) => {
  const handler = handlers[msg?.type];
  if (!handler) return undefined;
  return Promise.resolve()
    .then(() => handler(msg))
    .then((data) => ({ ok: true, data }))
    .catch(async (err) => {
      if (err instanceof ReconnectRequired) await refreshBadge();
      return { ok: false, error: err.message, reconnect: err instanceof ReconnectRequired };
    });
});
