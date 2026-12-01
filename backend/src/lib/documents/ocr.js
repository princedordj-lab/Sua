/**
 * Local OCR with tesseract.js.
 *
 * Scanned PDF pages are the only input: the page is rasterised by the PDF
 * renderer, proved non-blank locally, then read by a Tesseract worker that
 * lives for the whole process. One worker means one copy of the English
 * traineddata in memory instead of one per page, and every call is serialised
 * through a queue because a single worker cannot recognise two images at once.
 *
 * Traineddata is cached under the OS temp directory — the only writable path in
 * a serverless function — so the first call in a cold container downloads it
 * once and later calls read it from disk.
 *
 * Nothing here throws: an OCR failure is a page that stays unreadable, which the
 * extraction pass records, never a request that dies.
 */

import os from "node:os";
import path from "node:path";
import { docExtraction } from "../../config/extraction.js";
import { normalizeExtractedText } from "./normalize.js";
import { withDeadline } from "./util.js";

const CACHE_DIR = path.join(os.tmpdir(), "sua-tessdata");
const BLANK_PROBE_SAMPLES = 4_000;
const INK_LUMA = 110;
const BLANK_PAGE_INK_RATIO = 0.0008;

let workerPromise = null;
let activeLanguages = null;
let queue = Promise.resolve();

/** True when tesseract is the configured scan reader. */
export function ocrAvailable() {
  return docExtraction.ocrEngine === "tesseract";
}

/**
 * Drop the worker without waiting for it. A worker that is still starting when
 * the budget expires must not make the next call wait for the same hang.
 */
function resetWorker() {
  const pending = workerPromise;
  workerPromise = null;
  activeLanguages = null;
  if (!pending) return;
  pending.then((worker) => worker?.terminate?.().catch?.(() => {})).catch(() => {});
}

async function createWorker(languages) {
  const { createWorker: create } = await import("tesseract.js");
  const options = { cachePath: CACHE_DIR };
  if (docExtraction.ocrLangPath) options.langPath = docExtraction.ocrLangPath;
  // OEM 1 = LSTM only: the engine the traineddata was trained for.
  return create(languages, 1, options);
}

async function workerFor(languages, timeoutMs) {
  if (workerPromise && activeLanguages === languages) return workerPromise;
  if (workerPromise) resetWorker();

  activeLanguages = languages;
  const created = createWorker(languages).catch((error) => {
    workerPromise = null;
    activeLanguages = null;
    throw error;
  });
  workerPromise = created;

  try {
    return await withDeadline(created, timeoutMs, "OCR engine did not start in time");
  } catch (error) {
    resetWorker();
    throw error;
  }
}

/** Serialise recognition calls: one worker, one image at a time. */
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * Is this rendered page actually blank?
 *
 * Sampled ink coverage, not a pixel-perfect scan: a page with nothing on it is
 * proved empty (and must not be OCR'd or model-read), while an unreadable
 * render or a missing canvas stays "unknown" and never suppresses a fallback.
 */
export async function isBlankImage(bytes) {
  const image = Buffer.isBuffer(bytes) || bytes instanceof Uint8Array ? bytes : null;
  if (!image) return false;
  if (!image.length) return true;
  try {
    const canvas = await import("@napi-rs/canvas").catch(() => null);
    if (!canvas?.loadImage) return false;
    const loaded = await canvas.loadImage(image);
    const width = loaded.width ?? 0;
    const height = loaded.height ?? 0;
    if (!width || !height) return false;
    const probe = canvas.createCanvas(width, height);
    const context = probe.getContext("2d");
    context.drawImage(loaded, 0, 0);
    const { data } = context.getImageData(0, 0, width, height);
    const step = Math.max(1, Math.floor(Math.sqrt((width * height) / BLANK_PROBE_SAMPLES)));
    let sampled = 0;
    let ink = 0;
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        const offset = (y * width + x) * 4;
        sampled += 1;
        if (data[offset + 3] === 0) continue;
        const luma = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
        if (luma < INK_LUMA) ink += 1;
      }
    }
    if (!sampled) return false;
    return ink / sampled < BLANK_PAGE_INK_RATIO;
  } catch {
    return false;
  }
}

/**
 * Read one image.
 *
 * @param {Buffer|Uint8Array} bytes PNG/JPEG of a single page
 * @param {{languages?: string, timeoutMs?: number, deadline?: number}} [options]
 * @returns {Promise<{ok: true, text: string, confidence: number, ms: number}
 *   | {ok: false, code: string, message: string}>}
 */
export async function ocrPage(bytes, options = {}) {
  const image = Buffer.isBuffer(bytes) || bytes instanceof Uint8Array ? bytes : null;
  if (!image?.length) {
    return { ok: false, code: "EMPTY_IMAGE", message: "There was no page image to read." };
  }

  const languages = String(options.languages || docExtraction.ocrLanguages || "eng");
  const ceiling = Number(options.timeoutMs) || docExtraction.ocrTimeoutMs;
  const budget = Math.max(1_000, Math.min(ceiling, options.deadline ? options.deadline - Date.now() : ceiling));
  const started = Date.now();

  return enqueue(async () => {
    let worker;
    try {
      worker = await workerFor(languages, Math.min(budget, docExtraction.ocrWorkerTimeoutMs));
    } catch (error) {
      return {
        ok: false,
        code: "OCR_UNAVAILABLE",
        message: "The scan reader could not start on this server.",
        detail: String(error?.message ?? error).slice(0, 200),
      };
    }

    try {
      const result = await withDeadline(
        worker.recognize(image),
        Math.max(5_000, budget - (Date.now() - started)),
        "OCR exceeded its time budget",
      );
      const text = normalizeExtractedText(result?.data?.text ?? "");
      const confidence = Number(result?.data?.confidence) || 0;
      return { ok: true, text, confidence, ms: Date.now() - started };
    } catch (error) {
      // A worker that timed out or threw is not trustworthy for the next page.
      resetWorker();
      const timedOut = /time budget/i.test(String(error?.message ?? ""));
      return {
        ok: false,
        code: timedOut ? "OCR_TIMEOUT" : "OCR_FAILED",
        message: timedOut ? "Reading this scan took too long." : "This scan could not be read.",
        detail: String(error?.message ?? error).slice(0, 200),
      };
    }
  });
}

/** Release the worker at the end of a pass (optional; the process exits anyway). */
export async function closeOcr() {
  const pending = workerPromise;
  workerPromise = null;
  activeLanguages = null;
  if (!pending) return;
  try {
    const worker = await pending;
    await worker?.terminate?.();
  } catch {
    // Nothing to release.
  }
}
