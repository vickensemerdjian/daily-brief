// Shared helper for UI pages to talk to the background script.
export async function call(type, payload = {}) {
  const res = await browser.runtime.sendMessage({ type, ...payload });
  if (!res) throw new Error(`No handler for ${type}`);
  if (!res.ok) {
    const err = new Error(res.error);
    err.reconnect = res.reconnect;
    throw err;
  }
  return res.data;
}
