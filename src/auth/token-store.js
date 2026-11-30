// Account + token persistence. Accounts are keyed "<provider>:<email>".

export class ReconnectRequired extends Error {
  constructor(accountId, detail) {
    super(`Account ${accountId} needs to be reconnected${detail ? `: ${detail}` : ""}`);
    this.name = "ReconnectRequired";
    this.accountId = accountId;
  }
}

async function readAll() {
  const { accounts } = await browser.storage.local.get("accounts");
  return accounts || {};
}

async function writeAll(accounts) {
  await browser.storage.local.set({ accounts });
}

export async function listAccounts() {
  return Object.values(await readAll());
}

export async function getAccount(id) {
  return (await readAll())[id] || null;
}

export async function saveAccount(account) {
  const all = await readAll();
  all[account.id] = account;
  await writeAll(all);
  return account;
}

export async function patchAccount(id, patch) {
  const all = await readAll();
  if (!all[id]) return null;
  all[id] = { ...all[id], ...patch };
  await writeAll(all);
  return all[id];
}

export async function removeAccount(id) {
  const all = await readAll();
  delete all[id];
  await writeAll(all);
}

/** Strip tokens before sending account info to UI pages. */
export function publicView(account) {
  const { tokens, ...rest } = account;
  return { ...rest, hasRefreshToken: Boolean(tokens?.refresh_token) };
}
