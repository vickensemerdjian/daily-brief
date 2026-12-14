// Multi-provider AI client supporting Google Gemini, OpenAI, and Anthropic (Claude),
// with unified JSON-schema structured output and rate-limit retry backoff.

import { getSettings } from "../lib/settings.js";
import { isTransientAiError } from "../lib/util.js";

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const OPENAI_BASE = "https://api.openai.com/v1";
const ANTHROPIC_BASE = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2023-06-01";

export const AI_PROVIDERS = {
  google: {
    id: "google",
    name: "Google (Gemini)",
    keyField: "geminiApiKey",
    modelField: "geminiModel",
    keyPlaceholder: "AIza…",
    origin: "https://generativelanguage.googleapis.com/*",
    docsUrl: "https://aistudio.google.com/apikey",
    docsLabel: "aistudio.google.com",
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    keyField: "openaiApiKey",
    modelField: "openaiModel",
    keyPlaceholder: "sk-…",
    origin: "https://api.openai.com/*",
    docsUrl: "https://platform.openai.com/api-keys",
    docsLabel: "platform.openai.com",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic (Claude)",
    keyField: "anthropicApiKey",
    modelField: "anthropicModel",
    keyPlaceholder: "sk-ant-…",
    origin: "https://api.anthropic.com/*",
    docsUrl: "https://console.anthropic.com/settings/keys",
    docsLabel: "console.anthropic.com",
  },
};

function resolveProvider(id) {
  return AI_PROVIDERS[id] ? id : "google";
}

const SCHEMA_TYPES = {
  OBJECT: "object",
  ARRAY: "array",
  STRING: "string",
  INTEGER: "integer",
  NUMBER: "number",
  BOOLEAN: "boolean",
};

/** Convert Gemini-style uppercase schemas into standard lowercase JSON Schema. */
export function toJsonSchema(node) {
  if (!node || typeof node !== "object") return node;
  const out = {};
  if (node.type) {
    const t = String(node.type);
    out.type = SCHEMA_TYPES[t] || t.toLowerCase();
  }
  if (node.description) out.description = node.description;
  if (Array.isArray(node.enum)) out.enum = [...node.enum];
  if (Array.isArray(node.required)) out.required = [...node.required];
  if (node.properties && typeof node.properties === "object") {
    out.properties = Object.fromEntries(
      Object.entries(node.properties).map(([k, v]) => [k, toJsonSchema(v)])
    );
  }
  if (node.items) out.items = toJsonSchema(node.items);
  if (out.type === "object" && out.additionalProperties === undefined) {
    out.additionalProperties = false;
  }
  return out;
}

/** Parse JSON model output, stripping optional markdown code fences. */
export function parseJsonOutput(text = "") {
  let s = String(text || "").trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  }
  return JSON.parse(s);
}

function toChatMessages({ prompt, contents }) {
  if (!contents) return [{ role: "user", content: prompt || "" }];
  return contents.map((c) => ({
    role: c.role === "model" ? "assistant" : c.role || "user",
    content: (c.parts || []).map((p) => p.text || "").join(""),
  }));
}

async function fetchJson(url, init, providerName) {
  const resp = await fetch(url, init);
  const text = await resp.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!resp.ok) {
    const msg = json.error?.message || json.message || text.slice(0, 180) || resp.statusText || "request failed";
    const err = new Error(`${providerName} ${resp.status}: ${msg}`);
    err.status = resp.status;
    err.retryAfterMs = parseRetryDelay(resp, json);
    throw err;
  }
  return json;
}

/** List available text-generation/chat models for the selected (or specified) provider. */
export async function listModels(arg = {}) {
  const opts = typeof arg === "string" ? { provider: "google", key: arg } : arg || {};
  const settings = await getSettings();
  const providerId = resolveProvider(opts.provider || settings.aiProvider);
  const spec = AI_PROVIDERS[providerId];
  const key = String(opts.key || settings[spec.keyField] || "").trim();
  if (!key) throw new Error(`Set your ${spec.name} API key in Settings first.`);

  if (providerId === "openai") {
    const data = await fetchJson(
      `${OPENAI_BASE}/models`,
      { headers: { Authorization: `Bearer ${key}` } },
      "OpenAI"
    );
    return (data.data || [])
      .filter(
        (m) =>
          /^(?:gpt-|o[1-9]|chatgpt-)/i.test(m.id) &&
          !/(?:realtime|audio|transcribe|tts|whisper|embedding|moderation|dall-e|image|sora|search|instruct|babbage|davinci)/i.test(
            m.id
          )
      )
      .map((m) => ({ id: m.id, label: m.id }))
      .sort((a, b) => b.id.localeCompare(a.id));
  }

  if (providerId === "anthropic") {
    const data = await fetchJson(
      `${ANTHROPIC_BASE}/models?limit=100`,
      {
        headers: {
          "x-api-key": key,
          "anthropic-version": ANTHROPIC_VERSION,
          "anthropic-dangerous-direct-browser-access": "true",
        },
      },
      "Anthropic"
    );
    return (data.data || [])
      .map((m) => ({ id: m.id, label: m.display_name || m.id }))
      .sort((a, b) => b.id.localeCompare(a.id));
  }

  const data = await fetchJson(
    `${GEMINI_BASE}/models?pageSize=200`,
    { headers: { "x-goog-api-key": key } },
    "Gemini"
  );
  return (data.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), label: m.displayName || m.name }))
    .sort((a, b) => b.id.localeCompare(a.id));
}

async function generateGoogle({ key, modelId, prompt, contents, system, schema, temperature, tools, timeoutMs }) {
  const body = {
    contents: contents || [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (schema) {
    body.generationConfig.responseMimeType = "application/json";
    body.generationConfig.responseSchema = schema;
    if (/^gemini-2\.5-flash(?:-|$)/i.test(modelId)) {
      body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
  }
  if (tools) body.tools = tools;

  const url = `${GEMINI_BASE}/models/${modelId}:generateContent`;
  const reqInit = () => ({
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data;
  try {
    data = await fetchJson(url, reqInit(), "Gemini");
  } catch (err) {
    if (err.status === 400 && /thinking/i.test(err.message) && body.generationConfig.thinkingConfig) {
      delete body.generationConfig.thinkingConfig;
      data = await fetchJson(url, reqInit(), "Gemini");
    } else {
      throw err;
    }
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  if (tools) return { parts, raw: data };
  const text = parts.map((p) => p.text || "").join("");
  return schema ? parseJsonOutput(text) : text;
}

async function generateOpenAI({ key, modelId, prompt, contents, system, schema, temperature, timeoutMs }) {
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push(...toChatMessages({ prompt, contents }));

  const body = { model: modelId, messages };
  if (!/^(?:o[1-9]|gpt-5)/i.test(modelId)) {
    body.temperature = temperature;
  }
  if (schema) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: "morning_brief_response",
        strict: false,
        schema: toJsonSchema(schema),
      },
    };
  }

  const data = await fetchJson(
    `${OPENAI_BASE}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    },
    "OpenAI"
  );
  const content = data.choices?.[0]?.message?.content || "";
  return schema ? parseJsonOutput(content) : content;
}

async function generateAnthropic({ key, modelId, prompt, contents, system, schema, temperature, timeoutMs }) {
  const body = {
    model: modelId,
    max_tokens: 4096,
    temperature: Math.min(1, Math.max(0, Number(temperature) || 0)),
    messages: toChatMessages({ prompt, contents }),
  };
  if (system) body.system = system;
  if (schema) {
    body.tools = [
      {
        name: "emit_response",
        description: "Return the structured Morning Brief JSON matching the requested schema.",
        input_schema: toJsonSchema(schema),
      },
    ];
    body.tool_choice = { type: "tool", name: "emit_response" };
  }

  const data = await fetchJson(
    `${ANTHROPIC_BASE}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": ANTHROPIC_VERSION,
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    },
    "Anthropic"
  );

  const blocks = data.content || [];
  if (schema) {
    const toolBlock = blocks.find((b) => b.type === "tool_use" && b.input !== undefined);
    if (toolBlock) return toolBlock.input;
  }
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text || "").join("");
  return schema ? parseJsonOutput(text) : text;
}

/**
 * generate({ prompt | contents, system, schema, provider, model, keyOverride, temperature, retries })
 * Dispatches to Google Gemini, OpenAI, or Anthropic. Returns parsed JSON when `schema` is provided.
 */
export async function generate({
  prompt,
  contents,
  system,
  schema,
  provider,
  model,
  keyOverride,
  temperature = 0.4,
  tools,
  retries = 3,
  timeoutMs = 90_000,
}) {
  const settings = await getSettings();
  const providerId = resolveProvider(provider || settings.aiProvider);
  const spec = AI_PROVIDERS[providerId];
  const key = String(keyOverride ?? settings[spec.keyField] ?? "").trim();
  if (!key) throw new Error(`Set your ${spec.name} API key in Settings first.`);
  const modelId = String(model || settings[spec.modelField] || "").trim();
  if (!modelId) throw new Error(`Pick a ${spec.name} model in Settings first.`);

  const runner =
    providerId === "openai"
      ? generateOpenAI
      : providerId === "anthropic"
        ? generateAnthropic
        : generateGoogle;

  return withRetry(
    () => runner({ key, modelId, prompt, contents, system, schema, temperature, tools, timeoutMs }),
    retries
  );
}

async function withRetry(fn, attempts = 3) {
  let delay = 2000;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      // Fail fast if a rate limit specifies >20s cooldown so builds stay responsive.
      const tooLong = err.retryAfterMs && err.retryAfterMs > 20_000;
      const retryable =
        !tooLong &&
        (err.status === 429 ||
          err.status === 500 ||
          err.status === 502 ||
          err.status === 503 ||
          err.status === 529 ||
          isTransientAiError(err));
      if (!retryable || i >= attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, err.retryAfterMs || delay));
      delay *= 2;
    }
  }
}

function parseRetryDelay(resp, json) {
  const retryAfter = resp?.headers?.get?.("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  }
  const info = json?.error?.details?.find((d) => d["@type"]?.includes("RetryInfo"));
  const s = info?.retryDelay ? parseFloat(info.retryDelay) : NaN;
  return Number.isFinite(s) ? s * 1000 : null;
}
