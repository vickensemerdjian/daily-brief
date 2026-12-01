// User settings persisted in storage.local. Secrets are entered on the Options page, never hard-coded.

export const DEFAULT_SETTINGS = {
  googleClientId: "",
  googleClientSecret: "", // Desktop-app clients: Google treats this as non-confidential
  googleRedirectMode: "loopback", // "loopback" (Desktop client) | "extension" (Web client)
  microsoftClientId: "",
  microsoftTenant: "common", // "common" | "organizations" | "consumers" | tenant ID
  aiProvider: "google", // "google" | "openai" | "anthropic"
  geminiApiKey: "",
  geminiModel: "",
  openaiApiKey: "",
  openaiModel: "",
  anthropicApiKey: "",
  anthropicModel: "",
  briefTime: "06:00",
  autoBuildEnabled: true,
  openOnStartup: false,
  autoAddSuspenses: false,
  suspenseKeywords: "",
  suspensePrefix: "",
  suspenseAccounts: {},
  themeMode: "system",
  soundEnabled: true,
  locationName: "",
  locationLat: 37.7749,
  locationLng: -122.4194,
  todoDocUrl: "",
  canvasBaseUrl: "",
  canvasToken: "",
  grokbotEmail: "",
  grokbotWebhookUrl: "",
  grokbotWebhookKey: "",
  calendarVisibility: {},
};

export async function getSettings() {
  const { settings } = await browser.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await browser.storage.local.set({ settings: next });
  return next;
}
