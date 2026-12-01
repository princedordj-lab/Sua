/**
 * Dedicated document extraction — one entry point, one contract.
 *
 * `extractDocument({bytes, format, filename})` validates the file, dispatches to
 * the format's parser, normalizes the text and returns page-aligned segments
 * ready for SourceChunk rows. It never throws and never writes to the database:
 * the caller owns persistence, caps and retries.
 *
 * Result contract (success):
 *   { ok: true, filename, format, declaredFormat, documentType, method,
 *     metadata, pageCount, pages[], headings[], warnings[], truncated, ms }
 *
 * `pages` is always the persistence unit: one row per PDF page, one per slide,
 * one per structural chunk for DOCX/TXT/MD/CSV. `index` is 1-based and stable.
 *
 * Result contract (failure):
 *   { ok: false, error: {code, message[, detail]}, warnings[] }
 *
 * Rollback: DOC_EXTRACT_ENGINE=legacy keeps the previous parsers in
 * lib/extraction.js; this module is only called by the dedicated branch.
 */

import { docExtraction } from "../../config/extraction.js";
import { longDoc } from "../../config/ai-pipeline.js";
import { chunkText, headingsFromBlocks } from "./chunk.js";
import { extractCsv } from "./csv.js";
import { extractDocx } from "./docx.js";
import { normalizeExtractedText } from "./normalize.js";
import { extractPdf } from "./pdf.js";
import { extractPptx } from "./pptx.js";
import { extractTextFile } from "./text.js";
import { asBuffer, safeFilename } from "./util.js";
import { formatFromFilename, normalizeFormat, validateDocument } from "./validate.js";

function failure(error, extra = {}) {
  return {
    ok: false,
    error: error ?? { code: "EXTRACTION_FAILED", message: "This file could not be read." },
    ...extra,
  };
}

function withMeta(result, { filename, format, declaredFormat, started }) {
  return {
    ...result,
    filename: safeFilename(filename),
    format,
    declaredFormat,
    pageCount: Array.isArray(result.pages) ? result.pages.length : 0,
    ms: result.ms ?? Date.now() - started,
  };
}

/**
 * Trim the source to the pipeline's character cap, keeping page indexes true.
 * The last page that fits is cut; the rest are dropped. Always reported.
 */
function capSource(pages, warnings) {
  const maxChars = longDoc.maxSourceChars;
  if (!(maxChars > 0)) return pages;
  const kept = [];
  let size = 0;
  for (const page of pages) {
    const text = String(page.text ?? "");
    if (size >= maxChars) {
      warnings.push({
        code: "SOURCE_CAPPED",
        message: "This document is longer than Sua can study in one note; the rest was skipped.",
      });
      break;
    }
    if (text.length > maxChars - size) {
      kept.push({ ...page, text: text.slice(0, maxChars - size) });
      warnings.push({
        code: "SOURCE_CAPPED",
        message: "This document is longer than Sua can study in one note; the rest was skipped.",
      });
      break;
    }
    kept.push(page);
    size += text.length;
  }
  return kept;
}

/** Turn a whole-document text result into structural chunk pages. */
function chunkResultPages(result) {
  const text = normalizeExtractedText(result.text ?? "");
  if (!text.trim()) return { pages: [], headings: [] };
  const chunks = chunkText(text, { markdown: Boolean(result.markdown) });
  if (!chunks.length) return { pages: [], headings: [] };

  const pages = chunks.map((chunk) => ({
    index: chunk.index,
    label: chunk.label,
    title: chunk.title,
    text: chunk.text,
    startPage: chunk.index,
    endPage: chunk.index,
    usable: chunk.text.trim().length >= docExtraction.ocrMinChars,
  }));

  const headings =
    Array.isArray(result.headings) && result.headings.length
      ? result.headings
      : headingsFromBlocks(text, { markdown: Boolean(result.markdown) });

  return { pages, headings };
}

/**
 * @param {{bytes: Buffer|Uint8Array, format?: string, filename?: string,
 *   deadline?: number}} input
 */
export async function extractDocument({ bytes, format, filename, deadline } = {}) {
  const started = Date.now();
  const declared = normalizeFormat(format) || formatFromFilename(filename);

  const buffer = asBuffer(bytes);
  if (!buffer?.length) {
    return failure({ code: "EMPTY_FILE", message: "This file is empty." });
  }

  const validation = await validateDocument({ bytes: buffer, format: declared, filename });
  if (!validation.ok) {
    return failure(validation.error, { warnings: validation.warnings ?? [] });
  }

  const effective = validation.format;
  const warnings = [...(validation.warnings ?? [])];

  let result;
  try {
    switch (effective) {
      case "pdf":
        result = await extractPdf({ bytes: buffer, deadline });
        break;
      case "docx":
        result = await extractDocx({ bytes: buffer, deadline });
        break;
      case "pptx":
        result = await extractPptx({ bytes: buffer, zip: validation.zip, deadline });
        break;
      case "txt":
      case "md":
        result = await extractTextFile({ bytes: buffer, format: effective });
        break;
      case "csv":
        result = await extractCsv({ bytes: buffer, filename, deadline });
        break;
      default:
        return failure(
          { code: "UNSUPPORTED_FORMAT", message: "This file type is not supported." },
          { warnings },
        );
    }
  } catch (error) {
    // A parser that throws is a bug, not a student problem: log the shape, fail
    // the file honestly, and never leak internals into the message.
    return failure(
      { code: "EXTRACT_FAILED", message: "This file could not be read." },
      { warnings: [...warnings, { code: "EXTRACT_FAILED", detail: String(error?.message ?? "").slice(0, 200) }] },
    );
  }

  if (!result?.ok) {
    return failure(result?.error, { warnings: [...warnings, ...(result?.warnings ?? [])] });
  }

  warnings.push(...(result.warnings ?? []));

  // Paged formats (PDF/PPTX) already produced their pages. Everything else is
  // one text blob that needs structural chunking before it can be stored.
  let pages;
  let headings = result.headings ?? [];
  if (Array.isArray(result.pages) && result.pages.length) {
    pages = result.pages.map((page, offset) => {
      const index = Number(page.index) || offset + 1;
      return {
        index,
        label: page.label ?? null,
        title: page.title ?? null,
        text: String(page.text ?? ""),
        startPage: Number(page.startPage) || index,
        endPage: Number(page.endPage) || index,
        usable: page.usable ?? Boolean(String(page.text ?? "").trim()),
        reason: page.reason ?? null,
      };
    });
  } else {
    const chunked = chunkResultPages(result);
    pages = chunked.pages;
    headings = chunked.headings.length ? chunked.headings : headings;
  }

  if (!pages.length) {
    return {
      ...failure(
        { code: "EMPTY_DOCUMENT", message: "This file has no readable text in it." },
        { warnings },
      ),
      filename: safeFilename(filename),
      format: effective,
      declaredFormat: declared,
    };
  }

  const capped = capSource(pages, warnings);
  const truncated =
    Boolean(result.truncated) || capped.length < pages.length || warnings.some((w) => w.code === "SOURCE_CAPPED");

  return withMeta(
    {
      ok: true,
      documentType: result.documentType ?? validation.documentType,
      method: result.method ?? "local",
      metadata: result.metadata ?? {},
      pageCount: capped.length,
      pages: capped,
      headings,
      warnings,
      truncated,
    },
    { filename, format: effective, declaredFormat: declared, started },
  );
}

export { ocrAvailable, closeOcr, isBlankImage, ocrPage } from "./ocr.js";
export { createPdfRenderer } from "./pdf.js";
