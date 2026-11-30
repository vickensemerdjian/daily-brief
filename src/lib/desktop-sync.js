// Native Messaging sync from the headless Zen login companion to Morning Brief.app.

export const NATIVE_HOST = "com.morningbrief.sync";

let syncTimer = null;

/**
 * Push settings, connected OAuth accounts/tokens, and optional Canvas session cookies
 * to the macOS desktop app via Firefox/Zen Native Messaging.
 */
export async function pushToDesktopApp({ reason = "auto", throwOnError = false } = {}) {
  if (globalThis.__MORNING_BRIEF_MACOS__ || typeof browser?.runtime?.sendNativeMessage !== "function") {
    return { skipped: true };
  }

  try {
    const { settings = {}, accounts = {} } = await browser.storage.local.get(["settings", "accounts"]);
    let canvasCookies = [];
    if (settings?.canvasBaseUrl && !settings.canvasToken && typeof browser?.cookies?.getAll === "function") {
      try {
        const raw = await browser.cookies.getAll({ url: settings.canvasBaseUrl });
        canvasCookies = (raw || []).map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          expirationDate: typeof c.expirationDate === "number" ? c.expirationDate : null,
        }));
      } catch {
        canvasCookies = [];
      }
    }

    const payload = {
      type: "sync:push",
      reason,
      settings: settings || {},
      accounts: accounts || {},
      canvasCookies,
      syncedAt: Date.now(),
    };

    const resp = await browser.runtime.sendNativeMessage(NATIVE_HOST, payload);
    if (!resp || resp.ok === false) {
      throw new Error(resp?.error || "Morning Brief Mac app rejected the sync payload.");
    }

    const status = {
      ok: true,
      at: Date.now(),
      reason,
      accounts: resp.accounts ?? Object.keys(accounts || {}).length,
      canvasCookies: resp.canvasCookies ?? canvasCookies.length,
      error: null,
    };
    await browser.storage.local.set({ desktopSyncStatus: status }).catch(() => {});
    return status;
  } catch (err) {
    const message = err?.message || String(err);
    const status = {
      ok: false,
      at: Date.now(),
      reason,
      error: message,
    };
    await browser.storage.local.set({ desktopSyncStatus: status }).catch(() => {});
    if (throwOnError) throw err;
    return status;
  }
}

/** Debounce automatic pushes after settings or account updates. */
export function scheduleDesktopSync(reason = "storage", delayMs = 800) {
  if (globalThis.__MORNING_BRIEF_MACOS__) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    pushToDesktopApp({ reason }).catch(() => {});
  }, delayMs);
}
