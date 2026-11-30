// Google OAuth 2.0 (auth code + PKCE) via browser.identity.launchWebAuthFlow.
// Supports multiple Google accounts. Personal Gmail in "Testing" mode => refresh token
// expires every 7 days; we surface that as needsReconnect and re-auth with login_hint.

import { getSettings } from "../lib/settings.js";
import { randomString, challengeFor } from "./pkce.js";
import { getAccount, saveAccount, patchAccount, ReconnectRequired } from "./token-store.js";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/tasks",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/contacts.readonly",
];

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

/**
 * Firefox redirect URIs:
 *  - extension: https://<hash>.extensions.allizom.org/  (register on a "Web application" client)
 *  - loopback:  http://127.0.0.1/mozoauth2/<hash>       (works with a "Desktop app" client, no registration)
 */
export function redirectUris() {
  const extension = browser.identity.getRedirectURL();
  if (typeof browser.identity.getLoopbackRedirectURL === "function") {
    return { extension, loopback: browser.identity.getLoopbackRedirectURL() };
  }
  const sub = new URL(extension).hostname.split(".")[0];
  return { extension, loopback: `http://127.0.0.1/mozoauth2/${sub}` };
}

async function redirectUri() {
  const { googleRedirectMode } = await getSettings();
  const uris = redirectUris();
  return googleRedirectMode === "extension" ? uris.extension : uris.loopback;
}

/** Interactive sign-in. Pass loginHint to reconnect a specific account. */
export async function connectGoogleAccount({ loginHint } = {}) {
  const settings = await getSettings();
  if (!settings.googleClientId) throw new Error("Set your Google OAuth client ID in Options first.");

  const redirect_uri = await redirectUri();
  const verifier = randomString(64);
  const state = randomString(16);

  const params = new URLSearchParams({
    client_id: settings.googleClientId,
    redirect_uri,
    response_type: "code",
    scope: GOOGLE_SCOPES.join(" "),
    access_type: "offline",
    include_granted_scopes: "true",
    prompt: loginHint ? "consent" : "consent select_account",
    code_challenge: await challengeFor(verifier),
    code_challenge_method: "S256",
    state,
  });
  if (loginHint) params.set("login_hint", loginHint);

  const responseUrl = await browser.identity.launchWebAuthFlow({
    url: `${AUTH_URL}?${params}`,
    interactive: true,
  });

  const result = new URL(responseUrl).searchParams;
  if (result.get("error")) throw new Error(`Google sign-in failed: ${result.get("error")}`);
  if (result.get("state") !== state) throw new Error("OAuth state mismatch; sign-in aborted.");
  const code = result.get("code");
  if (!code) throw new Error("No authorization code returned by Google.");

  const tokens = await tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri,
  });

  const profile = await fetchJson(USERINFO_URL, tokens.access_token);
  const id = `google:${profile.email}`;
  const existing = await getAccount(id);

  return saveAccount({
    id,
    provider: "google",
    email: profile.email,
    name: profile.name || profile.email,
    picture: profile.picture || null,
    label: existing?.label || "",
    color: existing?.color || "",
    tokens: {
      access_token: tokens.access_token,
      // Google omits refresh_token on some re-consents; keep the old one if so.
      refresh_token: tokens.refresh_token || existing?.tokens?.refresh_token || null,
      expires_at: Date.now() + tokens.expires_in * 1000,
      scope: tokens.scope,
    },
    connectedAt: Date.now(),
    needsReconnect: false,
    lastError: null,
  });
}

/** Returns a valid access token, refreshing if needed. Throws ReconnectRequired when the grant is dead. */
export async function getGoogleAccessToken(accountId) {
  const account = await getAccount(accountId);
  if (!account) throw new Error(`Unknown account ${accountId}`);
  if (account.needsReconnect) throw new ReconnectRequired(accountId);

  const t = account.tokens;
  if (t.access_token && Date.now() < t.expires_at - 60_000) return t.access_token;
  if (!t.refresh_token) {
    await patchAccount(accountId, { needsReconnect: true, lastError: "No refresh token" });
    throw new ReconnectRequired(accountId, "no refresh token");
  }

  try {
    const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    await patchAccount(accountId, {
      tokens: {
        ...t,
        access_token: fresh.access_token,
        expires_at: Date.now() + fresh.expires_in * 1000,
        refresh_token: fresh.refresh_token || t.refresh_token,
      },
      lastError: null,
    });
    return fresh.access_token;
  } catch (err) {
    if (err.oauthError === "invalid_grant") {
      // Expected weekly for personal Gmail in Testing mode.
      await patchAccount(accountId, { needsReconnect: true, lastError: "Weekly Google re-consent required" });
      throw new ReconnectRequired(accountId, "grant expired");
    }
    throw err;
  }
}

/**
 * Authenticated fetch against Google APIs for a given account.
 * Retries rate limits (429, 403 rateLimitExceeded) and, for GETs only, 5xx errors.
 * Thrown errors carry `.status` so callers can react (e.g. Gmail history 404 => full resync).
 */
export async function googleFetch(accountId, url, init = {}) {
  const { raw, ...fetchInit } = init;
  const method = (fetchInit.method || "GET").toUpperCase();
  let delay = 1000;
  for (let attempt = 0; ; attempt++) {
    const token = await getGoogleAccessToken(accountId);
    let resp;
    try {
      resp = await fetch(url, {
        ...fetchInit,
        headers: { ...(fetchInit.headers || {}), Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      if (method === "GET" && attempt < 3) {
        await new Promise((r) => setTimeout(r, delay));
        delay *= 2;
        continue;
      }
      throw err;
    }
    if (resp.ok) {
      if (resp.status === 204) return null;
      return raw ? resp.text() : resp.json();
    }

    const body = await resp.text();
    const rateLimited =
      resp.status === 429 || (resp.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(body));
    const retryable = rateLimited || (method === "GET" && resp.status >= 500);
    if (retryable && attempt < 3) {
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      continue;
    }
    if (resp.status === 401 && attempt === 0) {
      // Token rejected despite looking valid: force a refresh and try once more.
      const acct = await getAccount(accountId);
      if (acct) await patchAccount(accountId, { tokens: { ...acct.tokens, expires_at: 0 } });
      continue;
    }
    const err = new Error(`Google API ${resp.status} on ${new URL(url).pathname}: ${body.slice(0, 300)}`);
    err.status = resp.status;
    throw err;
  }
}

async function tokenRequest(fields) {
  const { googleClientId, googleClientSecret } = await getSettings();
  const body = new URLSearchParams({ client_id: googleClientId, ...fields });
  if (googleClientSecret) body.set("client_secret", googleClientSecret);

  const resp = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const data = await resp.json();
  if (!resp.ok) {
    const err = new Error(`Google token error: ${data.error_description || data.error || resp.status}`);
    err.oauthError = data.error;
    throw err;
  }
  return data;
}

async function fetchJson(url, token) {
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw new Error(`Request failed ${resp.status}: ${url}`);
  return resp.json();
}
