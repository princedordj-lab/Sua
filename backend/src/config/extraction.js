/**
 * Dedicated document-extraction knobs.
 *
 * The extraction engine (lib/documents/*) is local, deterministic and
 * provider-free for documents. These limits are hard safety bounds: a file that
 * exceeds one of them is truncated with a recorded notice, never silently
 * clamped, and a file that cannot be parsed fails honestly.
 *
 * Rollback: DOC_EXTRACT_ENGINE=legacy restores the previous parsers
 * (pdf-parse, regex Office readers, LlamaParse/native reads) without a code
 * change. DOC_OCR_ENGINE picks the scan reader: tesseract (default), gemini
 * (previous behaviour) or off.
 */

import { longDoc, notePipeline } from "./ai-pipeline.js";

function int(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

const OCR_ENGINES = ["tesseract", "gemini", "off"];

export const docExtraction = {
  /** "dedicated" (new engine) or "legacy" (previous parsers). */
  engine: process.env.DOC_EXTRACT_ENGINE === "legacy" ? "legacy" : "dedicated",
  /** Scan reader for PDF pages with no usable text layer. */
  ocrEngine: OCR_ENGINES.includes(String(process.env.DOC_OCR_ENGINE ?? "").toLowerCase())
    ? String(process.env.DOC_OCR_ENGINE).toLowerCase()
    : "tesseract",
  formats: ["pdf", "docx", "pptx", "txt", "md", "csv"],
  // Mirrors MAX_UPLOAD_BYTES in lib/storage.js. The upload route enforces it at
  // sign and at completion; the extractor re-checks so an asset row written by
  // an older client can never be parsed above the function's memory budget.
  maxBytes: 25 * 1024 * 1024,
  // Same page cap the rest of the pipeline enforces; keeps page rows aligned
  // with MAX_PAGES and the study-set material cap.
  maxPages: longDoc.maxPages,
  maxSlides: int("DOC_MAX_SLIDES", longDoc.maxPages),
  // Logical chunking of page-less formats (DOCX/TXT/MD/CSV). Mirrors the
  // long-document chunk targets so a chunk row is a sensible map unit.
  chunkChars: longDoc.chunkChars,
  chunkHardMaxChars: longDoc.chunkHardMaxChars,
  // CSV limits: a spreadsheet is not a textbook. Rows past the cap are dropped
  // with a recorded notice instead of becoming an unbounded model payload.
  maxCsvRows: int("DOC_MAX_CSV_ROWS", 20_000),
  maxCsvColumns: int("DOC_MAX_CSV_COLUMNS", 64),
  maxCsvCellChars: int("DOC_MAX_CSV_CELL_CHARS", 2_000),
  csvRowsPerBlock: int("DOC_CSV_ROWS_PER_BLOCK", 40),
  // ZIP (DOCX/PPTX) expansion guards: a small archive must not inflate into
  // gigabytes before any parser sees it.
  maxZipEntries: int("DOC_MAX_ZIP_ENTRIES", 2_000),
  maxZipUncompressedBytes: int("DOC_MAX_ZIP_BYTES", 200 * 1024 * 1024),
  maxZipRatio: int("DOC_MAX_ZIP_RATIO", 200),
  maxXmlPartBytes: int("DOC_MAX_XML_PART_BYTES", 24 * 1024 * 1024),
  // Ceiling for one local parser pass (unpdf/mammoth). A pathological file
  // yields its pass instead of stalling the function.
  parseTimeoutMs: int("DOC_PARSE_TIMEOUT_MS", 120_000),
  // OCR: same page cap as the legacy fallback, same "is this page blank"
  // threshold. Traineddata is cached under the OS temp dir (the only writable
  // path on Vercel).
  ocrLanguages: process.env.DOC_OCR_LANGUAGES ?? "eng",
  // Optional folder (or URL) holding `<lang>.traineddata[.gz]`. Without it the
  // worker downloads from the default CDN once and caches it in the temp dir.
  ocrLangPath: process.env.DOC_OCR_LANG_PATH ?? null,
  ocrMaxPages: longDoc.ocrMaxPages,
  ocrMinChars: longDoc.ocrMinChars,
  ocrPageScale: notePipeline.ocrScale ?? 2,
  // One page, one budget. A hung recognition terminates its worker instead of
  // starving the rest of the pass.
  ocrTimeoutMs: int("DOC_OCR_TIMEOUT_MS", 90_000),
  ocrWorkerTimeoutMs: int("DOC_OCR_WORKER_TIMEOUT_MS", 45_000),
  // Below this confidence a Tesseract page is treated as unreadable and the
  // Gemini fallback gets a turn.
  ocrMinConfidence: int("DOC_OCR_MIN_CONFIDENCE", 40),
};
