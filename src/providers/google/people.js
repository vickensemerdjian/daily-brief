// Google People adapter: the user's saved contacts (used later for VIP detection and
// for showing names instead of bare emails). "Other contacts" would need an extra
// scope (contacts.other.readonly), so it's left out for now.

import { googleFetch } from "../../auth/google-auth.js";
import { recordId } from "../../model/types.js";

const API = "https://people.googleapis.com/v1/people/me/connections";
const MAX_PAGES = 10;

export async function syncContacts(account) {
  const contacts = new Map();
  let pageToken;
  let pages = 0;
  do {
    const params = new URLSearchParams({ personFields: "names,emailAddresses,photos", pageSize: "1000" });
    if (pageToken) params.set("pageToken", pageToken);
    const r = await googleFetch(account.id, `${API}?${params}`);
    for (const p of r.connections || []) {
      const name = p.names?.[0]?.displayName || "";
      const photo = p.photos?.find((x) => !x.default)?.url || null;
      for (const e of p.emailAddresses || []) {
        const email = (e.value || "").trim().toLowerCase();
        if (!email || contacts.has(email)) continue;
        contacts.set(email, {
          id: recordId(account.id, email),
          accountId: account.id,
          provider: "google",
          email,
          name,
          photoUrl: photo,
        });
      }
    }
    pageToken = r.nextPageToken;
  } while (pageToken && ++pages < MAX_PAGES);
  return { people: [...contacts.values()] };
}
