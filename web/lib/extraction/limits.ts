/**
 * Bounds for the browser-side extractor (Create → Upload → review).
 *
 * Three ceilings, deliberately different, and all stated here rather than
 * scattered through the components:
 *
 * - `MAX_UPLOAD_BYTES` (25 MB) is the server's rule and the only limit that
 *   matters to an upload. It is imported, not re-declared, so the two can never
 *   drift.
 * - `LOCAL_EXTRACTION_MAX_BYTES` / `LOCAL_EXTRACTION_MAX_PAGES` /
 *   `LOCAL_REVIEW_MAX_CHARS` bound what we are willing to parse and review on
 *   the student's device. Parsing is synchronous-ish work on a mid-range
 *   Android browser on a metered connection, and the reviewed text has to fit
 *   in a textarea and a JSON request; above these limits the file takes the
 *   upload path, which is chunked and resumable and has no such cost on the
 *   device. Large documents are never extracted in the browser.
 * - `APPROVED_SOURCE_MAX_CHARS` is the server's own review ceiling (mirrors
 *   `notePipeline.approvedSourceMaxChars`). A server-extracted document up to
 *   this size can still be reviewed and edited; above it the student generates
 *   straight from the extracted chunks without downloading the text.
 */
import { MAX_UPLOAD_BYTES } from "../uploads";

export { MAX_UPLOAD_BYTES };

export const LOCAL_EXTRACTION_MAX_BYTES = 8 * 1024 * 1024;
export const LOCAL_EXTRACTION_MAX_PAGES = 100;
export const LOCAL_REVIEW_MAX_CHARS = 80_000;

/** Mirrors `notePipeline.minSourceChars` (backend/config/ai-pipeline.js). */
export const MIN_SOURCE_CHARS = 40;

/** Mirrors `notePipeline.approvedSourceMaxChars` (backend config default). */
export const APPROVED_SOURCE_MAX_CHARS = 400_000;

/**
 * A page with less text than this is treated as unreadable by the same rule the
 * server applies to a PDF page (`OCR_MIN_CHARS`).
 */
export const SPARSE_PAGE_CHARS = 40;

export const LOCAL_EXTRACTION_FORMATS = ["pdf", "docx", "txt", "md"] as const;

export type LocalExtractionFormat = (typeof LOCAL_EXTRACTION_FORMATS)[number];

export function isLocalExtractionFormat(format: string): format is LocalExtractionFormat {
  return (LOCAL_EXTRACTION_FORMATS as readonly string[]).includes(format);
}

export type LocalExtractionCheck =
  | { ok: true }
  | { ok: false; reason: "unsupported" | "too-large"; message: string };

/**
 * Can this file be read on the device? Answers the *format and size* question
 * only — whether the file actually contains usable text is decided after
 * parsing, by `extractionVerdict`.
 */
export function checkLocalExtraction(file: {
  name: string;
  size: number;
  format: string;
}): LocalExtractionCheck {
  if (!isLocalExtractionFormat(file.format)) {
    return {
      ok: false,
      reason: "unsupported",
      message:
        "Sua reads PDF, DOCX, TXT and MD in your browser. This file goes through Sua's uploader instead.",
    };
  }
  if (file.size > LOCAL_EXTRACTION_MAX_BYTES) {
    return {
      ok: false,
      reason: "too-large",
      message: `This file is ${(file.size / (1024 * 1024)).toFixed(1)} MB. Files over ${LOCAL_EXTRACTION_MAX_BYTES / (1024 * 1024)} MB go through Sua's uploader instead.`,
    };
  }
  return { ok: true };
}
