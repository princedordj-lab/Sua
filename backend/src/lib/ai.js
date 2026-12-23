import { Buffer } from "node:buffer";
import { documentRead as documentReadConfig } from "../config/ai-pipeline.js";

/**
 * Model routing lives here, never in call sites. Every model name reads from
 * env so pricing/provider changes are a config change, not a code change.
 *
 * - Transcription + OCR: Gemini (Google API), with a second Gemini tier as
 *   fallback. Gemini is the only provider wired for audio and images.
 * - Text generation (notes, summaries, cards, quizzes, Ask Sua, marking):
 *   xkiro, an OpenAI-compatible chat-completions API.
 */

// Free-tier default. Only one model is wired today, so bulk and strong work
// resolve to the same name unless AI_BULK_MODEL / AI_STRONG_MODEL say otherwise.
const DEFAULT_CHAT_MODEL = process.env.AI_MODEL ?? "qwen/qwen3.8-max:free";

export const models = {
  transcription: () => process.env.TRANSCRIPTION_MODEL ?? "gemini-2.5-pro",
  transcriptionFallback: () =>
    process.env.TRANSCRIPTION_FALLBACK_MODEL ?? "gemini-2.5-flash",
  // Native document reading (PDFs/images read as files, not OCR'd page by
  // page). Model names live in config/ai-pipeline.js with every other knob; the
  // fallback covers "model overloaded or retired" (404/503), which was observed
  // live — it never covers quota, which is per project.
  documentRead: () => documentReadConfig.model,
  documentReadFallback: () => documentReadConfig.fallbackModel,
  bulk: () => process.env.AI_BULK_MODEL ?? DEFAULT_CHAT_MODEL,
  strong: () => process.env.AI_STRONG_MODEL ?? DEFAULT_CHAT_MODEL,
};

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GEMINI_FILES_BASE = "https://generativelanguage.googleapis.com/v1beta";

// xkiro speaks the OpenAI chat-completions dialect under /v1.
const XKIRO_BASE_URL = (
  process.env.XKIRO_BASE_URL ?? "https://api.xkiro.com/v1"
).replace(/\/+$/, "");

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Provider failures keep their class instead of becoming substrings. Callers
 * decide the retry policy: quota/auth are terminal, rate limits are scheduled,
 * too-large inputs are split, and only transient/timeouts use backoff.
 */
export class AiError extends Error {
  constructor(kind, message, { status = null, retryAfterMs = null, retryable = false } = {}) {
    super(message);
    this.name = "AiError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
  }
}

export function isAiError(error, kind = null) {
  return Boolean(error?.name === "AiError" && (!kind || error.kind === kind));
}

export function classifyStatus(status) {
  if (status === 401 || status === 403) return ["auth", false];
  if (status === 402) return ["quota", false];
  if (status === 413) return ["too_large", false];
  if (status === 408) return ["timeout", true];
  if (status === 429) return ["rate_limit", true];
  if (status >= 500) return ["transient", true];
  return ["bad_request", false];
}

/** Retry-After is either delta seconds or an HTTP date. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

/**
 * A call must finish before the invocation does. Keep a safety margin for the
 * checkpoint write and the runner's release/complete update.
 */
export function timeoutForDeadline(deadline, maxMs = DEFAULT_TIMEOUT_MS, reserveMs = 10_000) {
  if (!deadline) return maxMs;
  return Math.max(5_000, Math.min(maxMs, deadline - Date.now() - reserveMs));
}

export function aiConfigured() {
  return Boolean(
    process.env.GEMINI_API_KEY &&
      process.env.XKIRO_API_KEY &&
      process.env.DATABASE_URL,
  );
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

// Rough token estimate for cost attribution when a provider omits usage
// metadata (~4 chars per English token).
export function estimateTokens(text) {
  return Math.ceil((text ?? "").length / 4);
}

/**
 * Transcribe raw audio bytes with a Gemini model. Returns
 * { text, promptTokens, completionTokens } or throws. `mimeType` follows the
 * Cloudinary format (audio/mp4 for m4a, audio/mpeg for mp3, ...).
 *
 * Audio above the inline cap (roughly base64-inflated request sizes, so a
 * long wav allowed by the upload limits) is uploaded once through the Files
 * API and referenced by URI, exactly like native document reads; the uploaded
 * copy is deleted right after the read, so nothing outlives the request.
 */
export async function geminiTranscribe({ bytes, mimeType, languageHint }) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  const primary = models.transcription();
  try {
    return await geminiTranscribeOnce({
      bytes,
      mimeType,
      languageHint,
      model: primary,
    });
  } catch (error) {
    console.warn(
      `Transcription with ${primary} failed (${error?.message ?? error}); retrying with fallback`,
    );
    return await geminiTranscribeOnce({
      bytes,
      mimeType,
      languageHint,
      // Second Gemini tier: same account, so an API-wide outage still fails,
      // but model-level throttling/quality issues recover.
      model: models.transcriptionFallback(),
    });
  }
}

// Gemini rejects inline requests near ~20 MB of *base64*; 8 MB of real bytes
// (~11 MB base64) keeps comfortable headroom inside that limit.
const TRANSCRIBE_INLINE_MAX_BYTES = 8 * 1024 * 1024;

async function geminiTranscribeOnce({ bytes, mimeType, languageHint, model }) {
  const prompt =
    "Transcribe this lecture recording exactly as spoken. Keep the speaker's words; " +
    "do not summarise. Preserve technical terms verbatim. If a section is inaudible, " +
    "write [inaudible]. Output only the transcript text." +
    (languageHint ? ` The expected language is ${languageHint}.` : "");
  let audioPart;
  let uploadedFile = null;
  if (bytes.length > TRANSCRIBE_INLINE_MAX_BYTES) {
    uploadedFile = await geminiUploadFile({
      bytes,
      mimeType,
      displayName: "recording",
    });
    audioPart = { fileData: { fileUri: uploadedFile.uri, mimeType: uploadedFile.mimeType } };
  } else {
    audioPart = {
      inlineData: {
        data: Buffer.from(bytes).toString("base64"),
        mimeType,
      },
    };
  }
  const body = {
    contents: [
      {
        parts: [{ text: prompt }, audioPart],
      },
    ],
    generationConfig: { temperature: 0 },
  };
  const { signal, done } = withTimeout(DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${GEMINI_BASE}/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Gemini transcription failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("")
      .trim();
    if (!text) throw new Error("Gemini returned an empty transcript");
    const usage = data?.usageMetadata ?? {};
    return {
      text,
      promptTokens: usage.promptTokenCount ?? 0,
      completionTokens: usage.candidatesTokenCount ?? 0,
    };
  } finally {
    done();
    // Clean up best-effort; Google also removes uploaded files after 48h.
    if (uploadedFile) await geminiDeleteFile(uploadedFile.name);
  }
}

/**
 * OCR an image (photo of the board, scanned handout) with Gemini vision.
 * Returns { text, model, promptTokens, completionTokens }.
 */
/**
 * OCR several scanned pages in one call. `pages` is [{ index, image: Buffer }]
 * in source order; each image's text comes back positionally separated by
 * "===== IMAGE n =====" markers. When the model's output cannot be aligned
 * (marker count mismatch), every page resolves to null and the caller falls
 * back to single-image calls, so a batch never silently swaps page texts.
 */
export async function geminiOcrBatch({ pages, mimeType = "image/png" }) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  if (!pages?.length) return [];
  const model = models.transcriptionFallback();
  const prompt =
    `You will receive ${pages.length} images of lecture material (scanned pages, slides, handouts), ` +
    "in order. Extract all visible text from each image separately. Preserve line breaks and " +
    "ordering. Keep technical terms, numbers and formulas exactly as written. Output ONLY the " +
    "extracted texts in order, each preceded on its own line by a marker of the form " +
    "===== IMAGE 1 =====, ===== IMAGE 2 ===== and so on. Nothing else outside the markers.";
  const contents = [
    {
      parts: [
        { text: prompt },
        ...pages.map((page) => ({
          inlineData: { data: Buffer.from(page.image).toString("base64"), mimeType },
        })),
      ],
    },
  ];
  const { signal, done } = withTimeout(120_000);
  try {
    const response = await fetch(
      `${GEMINI_BASE}/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents }), signal },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Gemini batch OCR failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("")
      .trim();
    const usage = data?.usageMetadata ?? {};
    const usageInfo = {
      model,
      promptTokens: usage.promptTokenCount ?? 0,
      completionTokens: usage.candidatesTokenCount ?? 0,
    };
    if (!text) return pages.map(() => ({ text: null, ...usageInfo }));
    const results = pages.map(() => ({ text: null, ...usageInfo }));
    const parts = text.split(/^=====\s*IMAGE\s+\d+\s*=====\s*$/m).map((part) => part.trim());
    if (parts.length === pages.length + 1) {
      parts.slice(1).forEach((part, slot) => {
        if (part) results[slot].text = part;
      });
    }
    return results;
  } finally {
    done();
  }
}

export async function geminiImageText({ bytes, mimeType }) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  const model = models.transcriptionFallback();
  const body = {
    contents: [
      {
        parts: [
          {
            text:
              "Extract all visible text from this image of lecture material " +
              "(whiteboard, slides, handout). Preserve line breaks and ordering. " +
              "Keep technical terms exactly as written. Output only the text (markdown is fine).",
          },
          { inlineData: { data: Buffer.from(bytes).toString("base64"), mimeType } },
        ],
      },
    ],
  };
  const { signal, done } = withTimeout(90_000);
  try {
    const response = await fetch(
      `${GEMINI_BASE}/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
    );
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Gemini OCR failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("")
      .trim();
    const usage = data?.usageMetadata ?? {};
    return {
      text: text || null,
      model,
      promptTokens: usage.promptTokenCount ?? 0,
      completionTokens: usage.candidatesTokenCount ?? 0,
    };
  } finally {
    done();
  }
}

/**
 * One Gemini `generateContent` request over arbitrary parts (documents, images,
 * text). Model routing and the fallback hop live here: the read model is the
 * documented one, but a 404/503 means "this model is gone or overloaded", not
 * "this file cannot be read", so one retry on the fallback model is worth it.
 * A 429 is never retried — the quota is per project, so a second model would
 * fail the same way and only burn time.
 */
async function geminiPartsRequest({
  parts,
  schema = null,
  maxOutputTokens,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  temperature = 0,
  thinkingBudget = 0,
  label = "Gemini document read",
}) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature,
      ...(schema
        ? { responseMimeType: "application/json", responseSchema: schema }
        : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(thinkingBudget != null
        ? { thinkingConfig: { thinkingBudget } }
        : {}),
    },
  };

  const primary = models.documentRead();
  const candidates = [primary, models.documentReadFallback()].filter(
    (model, index, all) => model && all.indexOf(model) === index,
  );

  let lastError = null;
  const deadline = Date.now() + timeoutMs;
  for (const model of candidates) {
    // A fallback hop must not double the caller's budget: the retry gets what
    // is left, and a hop with no time left is skipped.
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const { signal, done } = withTimeout(remaining);
    try {
      const response = await fetch(
        `${GEMINI_BASE}/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal,
        },
      );
      const payload = await response.text();
      if (!response.ok) {
        const error = new Error(
          `${label} failed (${response.status}): ${payload.slice(0, 300)}`,
        );
        error.status = response.status;
        lastError = error;
        // Overloaded / unknown model: try the next candidate. Anything else
        // (quota, bad request) is final.
        if (response.status === 404 || response.status === 503) {
          const next = candidates[candidates.indexOf(model) + 1];
          if (next) {
            console.warn(
              `[ai] ${label}: ${model} unavailable (${response.status}); retrying with ${next}`,
            );
          }
          continue;
        }
        throw error;
      }
      let data;
      try {
        data = JSON.parse(payload);
      } catch {
        throw new Error(`${label} returned an unreadable response`);
      }
      const text = (data?.candidates?.[0]?.content?.parts ?? [])
        .map((part) => part.text ?? "")
        .join("")
        .trim();
      if (!text) throw new Error(`${label} returned an empty response`);
      const usage = data?.usageMetadata ?? {};
      return {
        text,
        model,
        promptTokens: usage.promptTokenCount ?? 0,
        completionTokens: usage.candidatesTokenCount ?? 0,
      };
    } finally {
      done();
    }
  }
  throw lastError ?? new Error(`${label} is unavailable`);
}

/**
 * Read a PDF natively with Gemini — the document itself is the input, so
 * charts, tables and scanned pages are read by the model instead of being
 * OCR'd page by page. `fileUri` comes from geminiUploadFile for large files;
 * otherwise the bytes go inline. Returns the JSON text plus usage.
 */
export async function geminiReadDocument({
  bytes,
  fileUri = null,
  mimeType,
  prompt,
  schema = null,
  maxOutputTokens,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  temperature = 0,
  thinkingBudget = 0,
}) {
  if (!fileUri && !bytes?.length) throw new Error("Gemini document read got no document");
  const documentPart = fileUri
    ? { fileData: { fileUri, mimeType } }
    : { inlineData: { data: Buffer.from(bytes).toString("base64"), mimeType } };
  return geminiPartsRequest({
    parts: [{ text: prompt }, documentPart],
    schema,
    maxOutputTokens,
    timeoutMs,
    temperature,
    thinkingBudget,
    label: "Gemini document read",
  });
}

/**
 * Read several images in one request (a deck's slides, a document's figures).
 * Each image is prefixed with its id so the response can be mapped back
 * without relying on order alone. Returns the JSON text plus usage.
 */
export async function geminiReadImages({
  images,
  prompt,
  schema = null,
  maxOutputTokens,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  temperature = 0,
  thinkingBudget = 0,
}) {
  if (!images?.length) throw new Error("Gemini image read got no images");
  const parts = [{ text: prompt }];
  for (const image of images) {
    parts.push({ text: `Image id: ${image.id}` });
    parts.push({
      inlineData: {
        data: Buffer.from(image.bytes).toString("base64"),
        mimeType: image.mimeType,
      },
    });
  }
  return geminiPartsRequest({
    parts,
    schema,
    maxOutputTokens,
    timeoutMs,
    temperature,
    thinkingBudget,
    label: "Gemini image read",
  });
}


/**
 * Upload a file to Gemini's Files API (resumable protocol). Used when the
 * base64-inline request would exceed the request size limit. Files are free to
 * store and are deleted by Google after 48h; the caller deletes them sooner.
 */
export async function geminiUploadFile({
  bytes,
  mimeType,
  displayName = "document",
}) {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  if (!bytes?.length) throw new Error("Gemini file upload got no bytes");
  const key = process.env.GEMINI_API_KEY;
  const start = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${key}`,
    {
      method: "POST",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(bytes.length),
        "X-Goog-Upload-Header-Content-Type": mimeType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
    },
  );
  if (!start.ok) {
    const detail = await start.text();
    throw new Error(
      `Gemini file upload failed (${start.status}): ${detail.slice(0, 300)}`,
    );
  }
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("Gemini file upload returned no upload URL");

  const finalize = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Length": String(bytes.length),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: bytes,
  });
  const payload = await finalize.text();
  if (!finalize.ok) {
    throw new Error(
      `Gemini file upload finalize failed (${finalize.status}): ${payload.slice(0, 300)}`,
    );
  }
  let file = null;
  try {
    file = JSON.parse(payload)?.file ?? null;
  } catch {
    file = null;
  }
  if (!file?.name || !file?.uri) {
    throw new Error("Gemini file upload returned no file reference");
  }
  // Ingestion is asynchronous: a large PDF can stay PROCESSING for a few
  // seconds, and reading it too early fails.
  for (let attempt = 0; attempt < 15 && file.state === "PROCESSING"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      const status = await fetch(`${GEMINI_FILES_BASE}/${file.name}?key=${key}`);
      if (status.ok) file = { ...file, ...(await status.json()) };
    } catch {
      // One failed poll must not abort an upload that is probably fine.
    }
  }
  if (file.state === "FAILED") {
    throw new Error("Gemini could not process the uploaded file");
  }
  return { name: file.name, uri: file.uri, mimeType: file.mimeType ?? mimeType };
}

/** Best-effort cleanup; Google also removes uploaded files after 48h. */
export async function geminiDeleteFile(name) {
  if (!name || !process.env.GEMINI_API_KEY) return;
  try {
    await fetch(`${GEMINI_FILES_BASE}/${name}?key=${process.env.GEMINI_API_KEY}`, {
      method: "DELETE",
    });
  } catch {
    // Cleanup is best-effort.
  }
}

function billableCostUsd(data) {
  // Usage accounting reports the billed cost in usage.cost when enabled.
  const cost = Number(data?.usage?.cost ?? data?.cost);
  if (Number.isFinite(cost) && cost >= 0) return cost;
  return null;
}

// One shared xkiro account has a hard concurrency cap (2 parallel Qwen
// requests on the current plan). Every real chat call in this process queues
// through one gate sized by XKIRO_MAX_CONCURRENCY so digest pools, long-doc map,
// section writers and concurrent jobs cannot multiply that cap between them.
const XKIRO_DEFAULT_CONCURRENCY = 2;
const RATE_LIMIT_MAX_ATTEMPTS = 3;
const RATE_LIMIT_MAX_WAIT_MS = 10_000;
const RATE_LIMIT_MIN_CALL_WINDOW_MS = 5_000;

export function xkiroMaxConcurrency() {
  const value = Number(process.env.XKIRO_MAX_CONCURRENCY);
  return Number.isFinite(value) && value > 0
    ? Math.round(value)
    : XKIRO_DEFAULT_CONCURRENCY;
}

let activeXkiroCalls = 0;
const xkiroSlotWaiters = [];

function releaseXkiroSlot() {
  const next = xkiroSlotWaiters.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  } else {
    activeXkiroCalls = Math.max(0, activeXkiroCalls - 1);
  }
}

async function acquireXkiroSlot(waitMs) {
  if (activeXkiroCalls < xkiroMaxConcurrency()) {
    activeXkiroCalls += 1;
    return releaseXkiroSlot;
  }
  await new Promise((resolve, reject) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const index = xkiroSlotWaiters.indexOf(waiter);
      if (index >= 0) xkiroSlotWaiters.splice(index, 1);
      reject(
        new AiError("timeout", "timed out waiting for an AI concurrency slot", {
          retryable: true,
        }),
      );
    }, Math.max(1, waitMs));
    waiter.resolve = () => {
      clearTimeout(waiter.timer);
      resolve();
    };
    xkiroSlotWaiters.push(waiter);
  });
  return releaseXkiroSlot;
}

/** Wait before retrying a short 429: honour Retry-After, else exponential backoff. */
export function rateLimitRetryDelay({ attempt = 1, retryAfterMs = null, random = Math.random } = {}) {
  const value = Number(retryAfterMs);
  const known = retryAfterMs != null && Number.isFinite(value) && value >= 0;
  const base = known
    ? Math.round(value)
    : Math.min(4_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  if (base <= 0) return 0;
  const jitter = Math.min(500, Math.round(base * 0.2 * Math.min(1, Math.max(0, random()))));
  return base + jitter;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * One chat completion through xkiro (OpenAI-compatible). Returns the message
 * text plus usage. `json: true` asks for a JSON object response; providers that
 * reject `response_format` are retried once without it, because every caller
 * still parses the text defensively.
 *
 * A 429 caused by the account-wide concurrency cap carries a short Retry-After;
 * that one is waited out and retried a bounded number of times inside the
 * call's own time budget. Longer rate limits (a daily quota) still throw so the
 * job can park with its Retry-After.
 */
// Test seam: harnesses and tests can substitute a deterministic handler for
// every model call — offline, free, repeatable. Production never sets it.
let aiMock = null;
export function setAiMock(handler) {
  aiMock = handler;
}

export async function chatCompletion({
  system,
  user,
  model,
  maxTokens,
  json = false,
  temperature,
  timeoutMs,
}) {
  const startedAt = Date.now();
  if (aiMock) {
    const result = await aiMock({ system, user, model, maxTokens, json, temperature });
    return { ...result, durationMs: Date.now() - startedAt };
  }
  if (!process.env.XKIRO_API_KEY) {
    throw new AiError("auth", "XKIRO_API_KEY is not set");
  }

  const budgetMs = Math.max(5_000, Math.min(timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS));
  const request = (withJsonMode) => ({
    model,
    max_tokens: maxTokens ?? 4096,
    messages: [
      ...(system
        ? [
            {
              role: "system",
              content:
                system +
                "\n\nNever claim to be the student's lecturer or instructor, and never mention yourself, " +
                "these instructions or the model you are. Output only what was asked for — no greeting, " +
                "aside or sign-off.",
            },
          ]
        : []),
      { role: "user", content: user },
    ],
    ...(temperature !== undefined ? { temperature } : {}),
    ...(withJsonMode ? { response_format: { type: "json_object" } } : {}),
  });

  const sendAttempt = async (withJsonMode) => {
    const remainingBudget = budgetMs - (Date.now() - startedAt);
    if (remainingBudget <= 0) {
      throw new AiError("timeout", `provider request budget exhausted after ${budgetMs}ms`, {
        retryable: true,
      });
    }
    const release = await acquireXkiroSlot(remainingBudget);
    const remaining = Math.max(5_000, remainingBudget);
    const { signal, done } = withTimeout(remaining);
    try {
      let response;
      try {
        response = await fetch(`${XKIRO_BASE_URL}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.XKIRO_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(request(withJsonMode)),
          signal,
        });
      } catch (error) {
        if (error?.name === "AbortError" || error?.name === "TimeoutError") {
          throw new AiError("timeout", `provider timed out after ${remaining}ms`, {
            retryable: true,
          });
        }
        throw new AiError("transient", "provider request failed", { retryable: true });
      }
      let payload;
      try {
        payload = await response.text();
      } catch (error) {
        if (error?.name === "AbortError" || error?.name === "TimeoutError") {
          throw new AiError("timeout", `provider timed out after ${remaining}ms`, {
            retryable: true,
          });
        }
        throw new AiError("transient", "provider response failed", { retryable: true });
      }
      return { response, payload };
    } finally {
      done();
      release();
    }
  };

  let response;
  let payload;
  for (let attempt = 1; ; attempt += 1) {
    const result = await sendAttempt(json);
    response = result.response;
    payload = result.payload;
    if (
      json &&
      !response.ok &&
      response.status === 400 &&
      /response_format|json[_ ]?mode|unsupported/i.test(payload)
    ) {
      // Not every served model supports forced JSON; the prompt already asks for
      // a single JSON object, and callers validate/repair what comes back.
      const fallback = await sendAttempt(false);
      response = fallback.response;
      payload = fallback.payload;
    }
    if (response.ok) break;

    const [kind, retryable] = classifyStatus(response.status);
    const retryAfterMs = parseRetryAfter(response.headers?.get?.("retry-after"));
    const error = new AiError(
      kind,
      `Xkiro call failed (${response.status}): ${payload.slice(0, 300)}`,
      { status: response.status, retryAfterMs, retryable },
    );
    if (response.status === 429 && attempt < RATE_LIMIT_MAX_ATTEMPTS) {
      const waitMs = rateLimitRetryDelay({ attempt, retryAfterMs });
      const remainingAfter = budgetMs - (Date.now() - startedAt);
      if (
        waitMs <= RATE_LIMIT_MAX_WAIT_MS &&
        remainingAfter - waitMs >= RATE_LIMIT_MIN_CALL_WINDOW_MS
      ) {
        console.warn(
          `[ai] status=429 retry=${attempt}/${RATE_LIMIT_MAX_ATTEMPTS} waitMs=${waitMs} model=${model}`,
        );
        await sleep(waitMs);
        continue;
      }
    }
    console.warn(
      `[ai] status=${response.status} kind=${kind} ms=${Date.now() - startedAt} model=${model}`,
    );
    throw error;
  }

  let data;
  try {
    data = JSON.parse(payload);
  } catch {
    throw new AiError("invalid_output", "Xkiro returned an unreadable response");
  }
  const message = data?.choices?.[0]?.message?.content ?? "";
  if (!String(message).trim()) {
    throw new AiError("invalid_output", "Model returned an empty response");
  }
  const usage = data?.usage ?? {};
  const cost = billableCostUsd(data);
  const durationMs = Date.now() - startedAt;
  if (durationMs > 15_000) {
    console.log(`[ai] slow step model=${model} ms=${durationMs} tokens=${usage.completion_tokens ?? "?"}`);
  }
  return {
    text: message,
    model: data?.model ?? model,
    promptTokens: usage.prompt_tokens ?? estimateTokens(system + user),
    completionTokens: usage.completion_tokens ?? estimateTokens(message),
    usdMicros: cost != null ? Math.round(cost * 1_000_000) : null,
    durationMs,
  };
}

// Bulk work should stay low-cost; the strong model is opt-in per call.
export function bulkModel() {
  return models.bulk();
}

export function strongModel() {
  return models.strong();
}
