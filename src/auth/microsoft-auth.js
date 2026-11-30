// Microsoft Identity Platform v2.0 OAuth (auth code + PKCE) via browser.identity.launchWebAuthFlow.
// Read-only mail scopes only (User.Read, Mail.Read, offline_access).
// Organizational tenants (e.g. school or work domains) may require IT admin consent.

import { getSettings } from "../lib/settings.js";
import { randomString, challengeFor } from "./pkce.js";
import { getAccount, saveAccount, patchAccount, ReconnectRequired } from "./token-store.js";

export const MICROSOFT_SCOPES = ["openid", "profile", "email", "offline_access", "User.Read", "Mail.Read"];

export function microsoftRedirectUri() {
  return browser.identity.getRedirectURL();
}

function endpoints(tenant = "common") {
  const t = encodeURIComponent(tenant || "common");
  return {
    authUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${t}/oauth2/v2.0/token`,
  };
}

async function tokenRequest(tenant, params) {
  const { tokenUrl } = endpoints(tenant);
  const resp = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const data = await resp.json();
  if (!resp.ok) {
    const err = new Error(data.error_description || data.error || `Microsoft token error ${resp.status}`);
    err.code = data.error;
    throw err;
  }
  return data;
}

export async function connectMicrosoftAccount({ loginHint } = {}) {
  const settings = await getSettings();
  if (!settings.microsoftClientId) throw new Error("Set your Microsoft App Client ID in Settings first.");

  const tenant = settings.microsoftTenant || "common";
  const redirect_uri = microsoftRedirectUri();
  const verifier = randomString(64);
  const state = randomString(16);

  const params = new URLSearchParams({
    client_id: settings.microsoftClientId,
    redirect_uri,
    response_type: "code",
    response_mode: "query",
    scope: MICROSOFT_SCOPES.join(" "),
    prompt: loginHint ? "login" : "select_account",
    code_challenge: await challengeFor(verifier),
    code_challenge_method: "S256",
    state,
  });
  if (loginHint) params.set("login_hint", loginHint);

  const { authUrl } = endpoints(tenant);
  const responseUrl = await browser.identity.launchWebAuthFlow({
    url: `${authUrl}?${params}`,
    interactive: true,
  });

  const result = new URL(responseUrl).searchParams;
  if (result.get("error")) {
    const desc = result.get("error_description") || result.get("error");
    throw new Error(`Microsoft sign-in failed: ${desc}`);
  }
  if (result.get("state") !== state) throw new Error("OAuth state mismatch; sign-in aborted.");
  const code = result.get("code");
  if (!code) throw new Error("No authorization code returned by Microsoft.");

  const tokens = await tokenRequest(tenant, {
    client_id: settings.microsoftClientId,
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri,
    scope: MICROSOFT_SCOPES.join(" "),
  });

  const me = await fetch("https://graph.microsoft.com/v1.0/me", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  }).then((r) => r.json());

  const email = (me.mail || me.userPrincipalName || "").toLowerCase();
  if (!email) throw new Error("Could not read Microsoft account email from /me.");

  const id = `microsoft:${email}`;
  const existing = await getAccount(id);
  const expiresAt = Date.now() + (tokens.expires_in || 3600) * 1000;

  return saveAccount({
    id,
    provider: "microsoft",
    readOnly: true,
    tenant,
    email,
    name: me.displayName || existing?.name || email,
    picture: existing?.picture || null,
    label: existing?.label || "Outlook",
    color: existing?.color || "#0078d4",
    needsReconnect: false,
    tokens: {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || existing?.tokens?.refresh_token || null,
      expiresAt,
      scope: tokens.scope,
    },
    connectedAt: existing?.connectedAt || Date.now(),
  });
}

async function ensureFreshToken(accountId) {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`Unknown account ${accountId}`);
  const t = account.tokens;
  if (t?.access_token && t.expiresAt > Date.now() + 60_000) return t.access_token;

  if (!t?.refresh_token) {
    await patchAccount(accountId, { needsReconnect: true });
    throw new ReconnectRequired(accountId, "no refresh token");
  }

  const settings = await getSettings();
  try {
    const refreshed = await tokenRequest(account.tenant || settings.microsoftTenant || "common", {
      client_id: settings.microsoftClientId,
      grant_type: "refresh_token",
      refresh_token: t.refresh_token,
      scope: MICROSOFT_SCOPES.join(" "),
    });
    await patchAccount(accountId, {
      needsReconnect: false,
      tokens: {
        ...t,
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token || t.refresh_token,
        expiresAt: Date.now() + (refreshed.expires_in || 3600) * 1000,
      },
    });
    return refreshed.access_token;
  } catch (err) {
    if (err.code === "invalid_grant" || err.code === "interaction_required") {
      await patchAccount(accountId, { needsReconnect: true });
      throw new ReconnectRequired(accountId, err.message);
    }
    throw err;
  }
}

export async function graphFetch(accountId, pathOrUrl) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `https://graph.microsoft.com/v1.0${pathOrUrl}`;
  let token = await ensureFreshToken(accountId);
  let resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Prefer: 'outlook.body-content-type="text"',
    },
  });
  if (resp.status === 401) {
    await patchAccount(accountId, { "tokens.expiresAt": 0 });
    token = await ensureFreshToken(accountId);
    resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: 'outlook.body-content-type="text"',
      },
    });
    if (resp.status === 401) {
      await patchAccount(accountId, { needsReconnect: true });
      throw new ReconnectRequired(accountId, "401 from Microsoft Graph");
    }
  }
  const data = await resp.json();
  if (!resp.ok) {
    const err = new Error(data.error?.message || `Microsoft Graph ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return data;
}
