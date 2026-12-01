/**
 * Extraction quality rules.
 *
 * A parser returning without throwing is not evidence that it read anything.
 * These helpers decide, per page and per document, whether the output is real
 * content — and name the failure when it is not — so the pipeline can OCR,
 * warn, or fail honestly instead of writing an empty note.
 *
 * Pure and dependency-free: page-level rules are reused from lib/page-text.js
 * so local PDF text, OCR text and Office text are judged by the same standard.
 */

import { classifyPageText } from "../page-text.js";

// Glyphs a broken ToUnicode map, a wrong encoding or a corrupt archive leaves
// behind: replacement chars, private-use area and control bytes.
const GARBLED_CHARS = /[\uFFFD\uE000-\uF8FF\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
const WORD_CHAR = /[\p{L}\p{N}]/gu;

/**
 * One page/slide/section.
 * @returns {{text: string, usable: boolean, reason: string|null, chars: number, words: number}}
 */
export function assessPage(value, { minChars = 40 } = {}) {
  return classifyPageText(value, { minChars });
}

/** Garbled share of a text block, 0…1. */
export function garbledRatio(text) {
  const value = String(text ?? "");
  if (!value) return 0;
  return (value.match(GARBLED_CHARS) ?? []).length / value.length;
}

/**
 * Whole-document quality, used for the formats that have no page model
 * (DOCX/TXT/MD/CSV) and as a second opinion for a page-aligned source.
 *
 * `corrupt` is deliberately conservative: a document is only called corrupt
 * when a meaningful share of it is glyph garbage, never because it is short.
 */
export function assessDocumentText(value, { minChars = 40 } = {}) {
  const text = String(value ?? "").trim();
  const chars = text.length;
  const words = (text.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  const garbled = garbledRatio(text);
  if (!chars) return { usable: false, reason: "empty", chars, words, garbled };
  if (garbled >= 0.1) return { usable: false, reason: "garbled", chars, words, garbled };
  const meaningful = (text.match(WORD_CHAR) ?? []).length;
  if (!meaningful) return { usable: false, reason: "empty", chars, words, garbled };
  if (chars < minChars && words < 5) {
    return { usable: false, reason: "sparse", chars, words, garbled };
  }
  return { usable: true, reason: null, chars, words, garbled };
}

/**
 * Aggregate a page-aligned extraction (PDF/PPTX).
 *
 * `scanned` means "pages exist but carry no usable text", which is exactly the
 * set the OCR pass must try. `blank` pages are only known after rendering, so
 * they are not guessed here.
 */
export function summarizePages(pages, { minChars = 40 } = {}) {
  const list = Array.isArray(pages) ? pages : [];
  let usable = 0;
  let empty = 0;
  let garbled = 0;
  let sparse = 0;
  let chars = 0;
  for (const page of list) {
    const verdict = assessPage(page?.text, { minChars });
    const digest = verdict.reason;
    chars += verdict.chars;
    if (verdict.usable) usable += 1;
    else if (digest === "garbled") garbled += 1;
    else if (digest === "sparse") sparse += 1;
    else empty += 1;
  }
  return {
    pages: list.length,
    usable,
    empty,
    garbled,
    sparse,
    chars,
    scanned: list.length > 0 && usable === 0,
    lowDensity: chars > 0 && chars / Math.max(list.length, 1) < minChars,
  };
}

/** True when the page should be OCR'd rather than accepted. */
export function needsOcr(page, { minChars = 40 } = {}) {
  return !assessPage(page?.text, { minChars }).usable;
}
