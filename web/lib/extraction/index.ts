/**
 * The browser-side extractor (Create → Upload → review).
 *
 * One entry point: `extractDocument`. It either returns the text Sua read on the
 * device, for the student to check and correct, or a `needs-server` verdict that
 * sends the same file down the upload path. It never returns "failed" as a
 * terminal state — a document always has somewhere to go.
 *
 * Format-and-size questions are answered before anything is parsed
 * (`checkLocalExtraction`), so a 25 MB lecture recording is not read into memory
 * to discover it is not a document.
 */

import { extensionOf } from "../uploads";
import { extractDocx } from "./docx";
import { checkLocalExtraction, isLocalExtractionFormat, MIN_SOURCE_CHARS } from "./limits";
import { extractPdf } from "./pdf";
import { extractText } from "./text";
import type { ExtractionResult } from "./types";

// Explicit re-exports rather than `export *`: a star re-export compiles to a
// runtime copy loop, which Node's CommonJS named-export detection cannot see —
// so the offline extraction script could import this barrel only by taking
// `default`. Naming the surface also makes it obvious what the panel may use.
export {
  APPROVED_SOURCE_MAX_CHARS,
  LOCAL_EXTRACTION_FORMATS,
  LOCAL_EXTRACTION_MAX_BYTES,
  LOCAL_EXTRACTION_MAX_PAGES,
  LOCAL_REVIEW_MAX_CHARS,
  MAX_UPLOAD_BYTES,
  MIN_SOURCE_CHARS,
  SPARSE_PAGE_CHARS,
  checkLocalExtraction,
  isLocalExtractionFormat,
} from "./limits";
export type { LocalExtractionCheck, LocalExtractionFormat } from "./limits";
export { isPageMarker, isSparsePage, normalizeExtractedText, pageMarker } from "./normalize";
export type {
  ExtractionResult,
  ExtractedSegment,
  LocalExtraction,
  NeedsServerReason,
} from "./types";
export { htmlToMarkdown } from "./html-to-markdown";
export { assembleSegments } from "./pdf";

/**
 * Read a document on the device.
 *
 * `format` is passed in because the caller has already validated the file (the
 * upload panel keeps it in state) and re-deriving it from the name here would
 * give a second, subtly different answer.
 */
export async function extractDocument(file: File, format?: string): Promise<ExtractionResult> {
  const resolvedFormat = (format ?? extensionOf(file.name)).toLowerCase();
  const check = checkLocalExtraction({
    name: file.name,
    size: file.size,
    format: resolvedFormat,
  });
  if (!check.ok) {
    return { status: "needs-server", reason: check.reason, message: check.message };
  }
  if (!isLocalExtractionFormat(resolvedFormat)) {
    // checkLocalExtraction already rejected this; the guard is for the type
    // narrowing below, and stays honest if the two lists ever drift.
    return {
      status: "needs-server",
      reason: "unsupported",
      message: "This file goes through Sua's uploader instead.",
    };
  }

  switch (resolvedFormat) {
    case "pdf":
      return extractPdf(file);
    case "docx":
      return extractDocx(file);
    case "txt":
    case "md":
      return extractText(file, resolvedFormat);
  }
}

/** Would this file be read on the device? Used to label the upload button. */
export function canReviewLocally(file: { name: string; size: number }): boolean {
  const format = extensionOf(file.name).toLowerCase();
  return checkLocalExtraction({ name: file.name, size: file.size, format }).ok;
}

/**
 * Is this source long enough to generate from? Mirrors the server's
 * `notePipeline.minSourceChars` so the button is disabled for the same reason
 * the request would be rejected.
 */
export function sourceIsReady(text: string): boolean {
  return text.trim().length >= MIN_SOURCE_CHARS;
}

/** Characters still needed before the source can be approved. */
export function sourceShortfall(text: string): number {
  return Math.max(0, MIN_SOURCE_CHARS - text.trim().length);
}
