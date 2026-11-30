// Minimal Gemini API client (free-tier friendly: retries with backoff on 429/503).

import { getSettings } from "../lib/settings.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

async function apiKey() {
  const { geminiApiKey } = await getSettings();
  if (!geminiApiKey) throw new Error("Set your Gemini API key in Options first.");
  return geminiApiKey;
}

/** Models that support generateContent, newest/flash first. */
export async function listModels(keyOverride) {
  const key = keyOverride || (await apiKey());
  const resp = await fetch(`${BASE}/models?pageSize=200`, { headers: { "x-goog-api-key": key } });
  const data = await resp.json();
  if (!resp.ok) throw new Error(`Gemini: ${data.error?.message || resp.status}`);
  return (data.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), label: m.displayName || m.name }))
    .sort((a, b) => b.id.localeCompare(a.id));
}

/**
 * generate({ prompt | contents, system, schema, model, temperature, retries })
 * If `schema` is given, the response is parsed JSON.
 */
export async function generate({ prompt, contents, system, schema, model, temperature = 0.4, tools, retries = 3, timeoutMs = 60_000 }) {
  const settings = await getSettings();
  const key = await apiKey();
  const modelId = model || settings.geminiModel;
  if (!modelId) throw new Error("Pick a Gemini model in Options first.");

  const body = {
    contents: contents || [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (schema) {
    body.generationConfig.responseMimeType = "application/json";
    body.generationConfig.responseSchema = schema;
  }
  if (tools) body.tools = tools;

  const data = await withRetry(async () => {
    const resp = await fetch(`${BASE}/models/${modelId}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await resp.json();
    if (!resp.ok) {
      const err = new Error(`Gemini ${resp.status}: ${json.error?.message || "request failed"}`);
      err.status = resp.status;
      err.retryAfterMs = parseRetryDelay(json);
      throw err;
    }
    return json;
  }, retries);

  const parts = data.candidates?.[0]?.content?.parts || [];
  if (tools) return { parts, raw: data };
  const text = parts.map((p) => p.text || "").join("");
  return schema ? JSON.parse(text) : text;
}

async function withRetry(fn, attempts = 3) {
  let delay = 2000;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      // If Gemini tells us to wait >20s (e.g. free-tier RPM/RPD exhausted), fail fast instead of hanging.
      const tooLong = err.retryAfterMs && err.retryAfterMs > 20_000;
      const retryable = !tooLong && (err.status === 429 || err.status === 503 || err.status === 500);
      if (!retryable || i >= attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, err.retryAfterMs || delay));
      delay *= 2;
    }
  }
}

function parseRetryDelay(json) {
  const info = json?.error?.details?.find((d) => d["@type"]?.includes("RetryInfo"));
  const s = info?.retryDelay ? parseFloat(info.retryDelay) : NaN;
  return Number.isFinite(s) ? s * 1000 : null;
}
