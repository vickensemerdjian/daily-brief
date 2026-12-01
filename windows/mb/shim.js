(() => {
  const cfg = window.__MB_CONFIG__ || {};
  window.__MORNING_BRIEF_DESK__ = true;
  if (cfg.platformOs === "mac") {
    window.__MORNING_BRIEF_MACOS__ = true;
  } else {
    window.__MORNING_BRIEF_WINDOWS__ = true;
  }

  if (cfg.initialTheme) {
    document.documentElement.dataset.theme = cfg.initialTheme;
  }

  const nativeWindowFetch = window.fetch.bind(window);
  const nativeWindowOpen = typeof window.open === "function" ? window.open.bind(window) : null;
  const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

  async function nativeInvoke(cmd, payload = {}) {
    const res = await nativeWindowFetch(`${cfg.appOrigin}/__mb/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MB-Token": cfg.rpcToken || "",
      },
      body: JSON.stringify({ cmd, ...payload }),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Invalid native RPC response (${res.status})`);
    }
    if (!res.ok || !parsed?.ok) {
      throw new Error(parsed?.error || `Native bridge error (${res.status})`);
    }
    return parsed.data;
  }

  function makeEvent() {
    const listeners = new Set();
    return {
      listeners,
      api: {
        addListener(fn) {
          if (typeof fn === "function") listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        },
        hasListener(fn) {
          return listeners.has(fn);
        },
      },
    };
  }

  const onMessageEvent = makeEvent();
  const onInstalledEvent = makeEvent();
  const onStartupEvent = makeEvent();
  const onAlarmEvent = makeEvent();
  const onActionClickedEvent = makeEvent();
  const onStorageChangedEvent = makeEvent();

  window.__mbDispatchMessage = async (msgJson) => {
    const msg = JSON.parse(msgJson);
    for (const listener of onMessageEvent.listeners) {
      let responded = false;
      let syncResponse;
      const sendResponse = (val) => {
        responded = true;
        syncResponse = val;
      };
      const ret = listener(msg, { id: "morning-brief-desktop" }, sendResponse);
      if (ret !== undefined) {
        const awaited = ret && typeof ret.then === "function" ? await ret : ret;
        if (awaited !== undefined) return JSON.stringify(awaited);
      }
      if (responded) return JSON.stringify(syncResponse);
    }
    return "null";
  };

  window.__mbDispatchAlarm = async (alarmJson) => {
    const alarm = typeof alarmJson === "string" ? JSON.parse(alarmJson) : alarmJson;
    for (const listener of onAlarmEvent.listeners) {
      await listener(alarm);
    }
  };

  window.__mbDispatchLifecycle = async (kind, payloadJson) => {
    if (window.__mbBgReady) await window.__mbBgReady;
    const payload = payloadJson ? JSON.parse(payloadJson) : undefined;
    const set =
      kind === "installed"
        ? onInstalledEvent.listeners
        : kind === "startup"
          ? onStartupEvent.listeners
          : kind === "actionClicked"
            ? onActionClickedEvent.listeners
            : null;
    if (!set) return;
    for (const listener of set) {
      await (payload !== undefined ? listener(payload) : listener());
    }
  };

  function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    if (!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function normalizeHeaders(raw) {
    const out = {};
    if (!raw) return out;
    if (raw instanceof Headers) {
      raw.forEach((v, k) => {
        out[k] = v;
      });
      return out;
    }
    if (Array.isArray(raw)) {
      for (const [k, v] of raw) out[String(k)] = String(v);
      return out;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  }

  function hasHeader(headers, name) {
    const target = name.toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === target);
  }

  window.fetch = async function patchedFetch(input, init = {}) {
    const reqUrl = input instanceof Request ? input.url : String(input);
    const resolved = new URL(reqUrl, window.location.href);
    if (cfg.appOrigin && resolved.origin === cfg.appOrigin) {
      return nativeWindowFetch(input, init);
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return nativeWindowFetch(input, init);
    }

    const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    const method = (init?.method || (input instanceof Request ? input.method : "GET") || "GET").toUpperCase();
    const headers = {
      ...(input instanceof Request ? normalizeHeaders(input.headers) : {}),
      ...normalizeHeaders(init?.headers),
    };
    const credentials = init?.credentials || (input instanceof Request ? input.credentials : "same-origin");

    let bodyText = null;
    let bodyBase64 = null;
    const rawBody = init?.body !== undefined ? init.body : null;

    if (rawBody !== null && rawBody !== undefined) {
      if (typeof rawBody === "string") {
        bodyText = rawBody;
      } else if (rawBody instanceof URLSearchParams) {
        bodyText = rawBody.toString();
        if (!hasHeader(headers, "content-type")) {
          headers["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8";
        }
      } else if (rawBody instanceof ArrayBuffer) {
        bodyBase64 = bytesToBase64(new Uint8Array(rawBody));
      } else if (ArrayBuffer.isView(rawBody)) {
        bodyBase64 = bytesToBase64(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength));
      } else if (rawBody instanceof Blob) {
        bodyBase64 = bytesToBase64(new Uint8Array(await rawBody.arrayBuffer()));
      } else {
        bodyText = String(rawBody);
      }
    } else if (input instanceof Request && input.body !== null && method !== "GET" && method !== "HEAD") {
      bodyBase64 = bytesToBase64(new Uint8Array(await input.clone().arrayBuffer()));
    }

    const resJson = await nativeInvoke("net:fetch", {
      reqJson: JSON.stringify({
        url: resolved.href,
        method,
        headers,
        bodyText,
        bodyBase64,
        credentials,
      }),
    });

    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    const res = JSON.parse(resJson);
    const respHeaders = new Headers(res.headers || {});
    const isNullBody = NULL_BODY_STATUSES.has(res.status);
    const body = isNullBody ? null : base64ToBytes(res.bodyBase64 || "");
    const response = new Response(body, {
      status: res.status,
      statusText: res.statusText || "",
      headers: respHeaders,
    });
    try {
      Object.defineProperty(response, "url", { value: res.url || resolved.href });
    } catch {
      // ignore if read-only in runtime
    }
    return response;
  };

  window.browser = {
    storage: {
      local: {
        async get(keys = null) {
          const json = await nativeInvoke("storage:get", {
            keysJson: JSON.stringify(keys === undefined ? null : keys),
          });
          return JSON.parse(json);
        },
        async set(items) {
          await nativeInvoke("storage:set", {
            itemsJson: JSON.stringify(items || {}),
          });
        },
        async remove(keys) {
          await nativeInvoke("storage:remove", {
            keysJson: JSON.stringify(keys),
          });
        },
      },
      onChanged: onStorageChangedEvent.api,
    },
    alarms: {
      async create(name, alarmInfo = {}) {
        await nativeInvoke("alarms:create", {
          name: String(name),
          infoJson: JSON.stringify(alarmInfo || {}),
        });
      },
      async get(name) {
        const json = await nativeInvoke("alarms:get", { name: String(name) });
        const parsed = JSON.parse(json);
        return parsed || undefined;
      },
      async clear(name) {
        return Boolean(await nativeInvoke("alarms:clear", { name: String(name) }));
      },
      onAlarm: onAlarmEvent.api,
    },
    identity: {
      getRedirectURL() {
        return cfg.oauthLocalhostUrl || "";
      },
      getLoopbackRedirectURL() {
        return cfg.oauthLoopbackUrl || "";
      },
      async launchWebAuthFlow({ url, interactive = true } = {}) {
        return nativeInvoke("identity:launchWebAuthFlow", {
          url: String(url || ""),
          interactive: Boolean(interactive),
        });
      },
      async openCanvasLogin(origin) {
        return nativeInvoke("identity:openCanvasLogin", { origin: String(origin || "") });
      },
    },
    permissions: {
      async contains() {
        return true;
      },
      async request() {
        return true;
      },
    },
    action: {
      async setBadgeText({ text = "" } = {}) {
        await nativeInvoke("action:setBadgeText", { text: String(text ?? "") });
      },
      async setBadgeBackgroundColor() {},
      async setTitle({ title = "" } = {}) {
        await nativeInvoke("action:setTitle", { title: String(title ?? "") });
      },
      onClicked: onActionClickedEvent.api,
    },
    tabs: {
      async create({ url } = {}) {
        await nativeInvoke("tabs:create", { url: String(url || "") });
      },
    },
    runtime: {
      getManifest() {
        return { name: "Morning Brief", version: "0.1.0" };
      },
      async getPlatformInfo() {
        return {
          os: cfg.platformOs || "win",
          arch: cfg.platformArch || "x86-64",
          nacl_arch: cfg.platformArch || "x86-64",
        };
      },
      getURL(path = "") {
        const clean = String(path).replace(/^\/+/, "");
        return `${cfg.appOrigin || ""}/${clean}`;
      },
      async openOptionsPage() {
        await nativeInvoke("ui:openOptions");
      },
      async playSound(name, { force = false } = {}) {
        await nativeInvoke("sound:play", { name: String(name || ""), force: Boolean(force) });
      },
      async sendMessage(msg) {
        if (cfg.isHostEngine) {
          if (window.__mbBgReady) await window.__mbBgReady;
          const out = await window.__mbDispatchMessage(JSON.stringify(msg));
          return out === "null" ? undefined : JSON.parse(out);
        }
        const out = await nativeInvoke("runtime:sendMessage", {
          msgJson: JSON.stringify(msg),
        });
        return out === "null" ? undefined : JSON.parse(out);
      },
      onMessage: onMessageEvent.api,
      onInstalled: onInstalledEvent.api,
      onStartup: onStartupEvent.api,
    },
  };

  window.addEventListener("error", (ev) => {
    const msg = ev?.error?.stack || ev?.message || "Unknown page error";
    nativeInvoke("ui:error", { message: String(msg) }).catch(() => {});
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const r = ev?.reason;
    const msg = r?.stack || r?.message || String(r || "Unhandled rejection");
    nativeInvoke("ui:error", { message: String(msg) }).catch(() => {});
  });

  function startHostEvents() {
    return new Promise((resolve) => {
      const es = new EventSource(`${cfg.appOrigin}/__mb/events?token=${encodeURIComponent(cfg.rpcToken || "")}`);
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      es.onopen = done;
      es.onerror = () => {
        // Resolve after short grace period if SSE reconnects later
        setTimeout(done, 250);
      };
      setTimeout(done, 800);

      es.addEventListener("dispatchMessage", async (ev) => {
        let req;
        try {
          req = JSON.parse(ev.data);
        } catch {
          return;
        }
        const id = req?.id;
        if (!id) return;
        let payload;
        try {
          if (window.__mbBgReady) await window.__mbBgReady;
          const resultJson = await window.__mbDispatchMessage(req.msgJson);
          payload = { id, ok: true, resultJson };
        } catch (err) {
          payload = { id, ok: false, error: err?.message || String(err) };
        }
        nativeWindowFetch(`${cfg.appOrigin}/__mb/rpc-reply`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-MB-Token": cfg.rpcToken || "",
          },
          body: JSON.stringify(payload),
        }).catch(() => {});
      });

      es.addEventListener("alarm", async (ev) => {
        try {
          if (window.__mbBgReady) await window.__mbBgReady;
          await window.__mbDispatchAlarm(ev.data);
        } catch (err) {
          nativeInvoke("ui:error", { message: String(err?.stack || err) }).catch(() => {});
        }
      });

      es.addEventListener("lifecycle", async (ev) => {
        try {
          const data = JSON.parse(ev.data);
          const payloadJson = data.payloadJson ?? null;
          await window.__mbDispatchLifecycle(data.kind, payloadJson);
        } catch (err) {
          nativeInvoke("ui:error", { message: String(err?.stack || err) }).catch(() => {});
        }
      });

      es.addEventListener("refresh", () => {
        window.dispatchEvent(new CustomEvent("morningbrief:refresh"));
      });
    });
  }

  if (cfg.isHostEngine) {
    const sseReady = startHostEvents();
    window.__mbBgReady = Promise.all([
      import(`${cfg.appOrigin}/src/background.js`),
      sseReady,
    ])
      .then(() => nativeInvoke("bg:ready"))
      .catch((err) => {
        const msg = err?.stack || err?.message || String(err);
        nativeInvoke("bg:error", { message: msg, fatal: true }).catch(() => {});
        throw err;
      });
  }

  const INTERNAL_ROLES = {
    "/src/newtab/newtab.html": "brief",
    "/src/options/options.html": "settings",
    "/src/debug/debug.html": "inspector",
  };

  function resolveInternalRole(urlObj) {
    if (!urlObj || (cfg.appOrigin && urlObj.origin !== cfg.appOrigin)) return null;
    return INTERNAL_ROLES[urlObj.pathname] || null;
  }

  document.addEventListener("click", (ev) => {
    const link = ev.target?.closest?.("a[href]");
    if (!link) return;
    const rawHref = link.getAttribute("href") || "";
    if (!rawHref || rawHref === "#" || rawHref.startsWith("#")) return;

    let resolved;
    try {
      resolved = new URL(rawHref, window.location.href);
    } catch {
      return;
    }

    const targetRole = resolveInternalRole(resolved);
    if (targetRole) {
      ev.preventDefault();
      nativeInvoke("ui:openWindow", { role: targetRole }).catch(() => {});
      return;
    }

    if (link.target === "_blank" || (cfg.appOrigin && resolved.origin !== cfg.appOrigin)) {
      ev.preventDefault();
      nativeInvoke("tabs:create", { url: resolved.href }).catch(() => {});
    }
  });

  if (nativeWindowOpen) {
    window.open = (url, target, features) => {
      if (!url) return null;
      let resolved;
      try {
        resolved = new URL(String(url), window.location.href);
      } catch {
        return nativeWindowOpen(url, target, features);
      }
      const targetRole = resolveInternalRole(resolved);
      if (targetRole) {
        nativeInvoke("ui:openWindow", { role: targetRole }).catch(() => {});
        return null;
      }
      nativeInvoke("tabs:create", { url: resolved.href }).catch(() => {});
      return null;
    };
  }

  window.addEventListener("keydown", (ev) => {
    const mod = ev.ctrlKey || ev.metaKey;
    if (!mod) return;
    const key = String(ev.key || "").toLowerCase();
    if (key === "," && !ev.shiftKey) {
      ev.preventDefault();
      nativeInvoke("ui:openWindow", { role: "settings" }).catch(() => {});
    } else if (key === "i" && (ev.shiftKey || ev.metaKey)) {
      ev.preventDefault();
      nativeInvoke("ui:openWindow", { role: "inspector" }).catch(() => {});
    }
  });

  document.documentElement.classList.add("desktop-app");
  if (cfg.windowRole) {
    document.documentElement.classList.add(`desktop-role-${cfg.windowRole}`);
  }

  const reportTheme = () => {
    const theme = document.documentElement.dataset.theme || "";
    if (theme) {
      nativeInvoke("ui:themeChanged", { theme }).catch(() => {});
    }
  };

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes" && m.attributeName === "data-theme") {
        reportTheme();
        break;
      }
    }
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", reportTheme, { once: true });
  } else {
    reportTheme();
  }
})();
