/**
 * PDF extraction with unpdf (Mozilla PDF.js, serverless build).
 *
 * Local-first and page-aligned: every page keeps its slot and its number, so
 * page rows stay true to the file and the OCR pass can target only the pages
 * whose embedded text is unusable. The proxy is opened once per pass and reused
 * for rendering, which is what keeps a 200-page scan from paying 200 parses.
 *
 * unpdf is imported lazily: a missing pdf.js build or native canvas binary
 * degrades PDF work to an honest error, never to a crash on module import.
 */

import { docExtraction } from "../../config/extraction.js";
import { classifyPageText } from "../page-text.js";
import { asArray, withDeadline } from "./util.js";

function copyBytes(bytes) {
  // A real copy: PDF.js may transfer its input buffer, and the same bytes are
  // needed afterwards to render pages for OCR.
  return new Uint8Array(bytes);
}

async function loadUnpdf() {
  return import("unpdf");
}

function metadataOf(meta) {
  const info = meta?.info ?? {};
  const pick = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : null);
  return {
    title: pick(info.Title),
    author: pick(info.Author),
    subject: pick(info.Subject),
    keywords: pick(info.Keywords),
    creator: pick(info.Creator),
    producer: pick(info.Producer),
    creationDate: pick(info.CreationDate),
  };
}

/**
 * Extract every page's embedded text.
 *
 * Returns the common contract with `pages` (one per PDF page) and the extra
 * `scanned` / `blank` hints the caller uses to decide whether OCR can help.
 *
 * @param {{bytes: Buffer|Uint8Array, deadline?: number}} input
 */
export async function extractPdf({ bytes, deadline } = {}) {
  const started = Date.now();
  const timeoutMs = deadline
    ? Math.max(1_000, Math.min(docExtraction.parseTimeoutMs, deadline - Date.now()))
    : docExtraction.parseTimeoutMs;

  let unpdf;
  let pdf;
  try {
    unpdf = await loadUnpdf();
    pdf = await withDeadline(
      unpdf.getDocumentProxy(copyBytes(bytes)),
      timeoutMs,
      "PDF parse exceeded its time budget",
    );
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "CORRUPT_PDF",
        message: "This PDF is damaged or password-protected and could not be opened.",
        detail: String(error?.message ?? error).slice(0, 200),
      },
    };
  }

  try {
    const totalPages = Number(pdf.numPages) || 0;
    if (!totalPages) {
      return { ok: false, error: { code: "EMPTY_FILE", message: "This PDF has no pages." } };
    }
    const caps = docExtraction.maxPages;

    let text;
    try {
      const extracted = await withDeadline(
        unpdf.extractText(pdf, { mergePages: false }),
        Math.max(1_000, timeoutMs - (Date.now() - started)),
        "PDF text extraction exceeded its time budget",
      );
      text = Array.isArray(extracted?.text) ? extracted.text : [];
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "CORRUPT_PDF",
          message: "This PDF's text could not be read.",
          detail: String(error?.message ?? error).slice(0, 200),
        },
      };
    }

    const pages = [];
    const warnings = [];
    for (let index = 0; index < Math.min(text.length, totalPages); index += 1) {
      const pageNumber = index + 1;
      if (pageNumber > caps) break;
      const verdict = classifyPageText(text[index], { minChars: docExtraction.ocrMinChars });
      pages.push({
        index: pageNumber,
        label: `p. ${pageNumber}`,
        title: null,
        text: verdict.text,
        startPage: pageNumber,
        endPage: pageNumber,
        usable: verdict.usable,
        reason: verdict.reason,
      });
    }

    const usable = pages.filter((page) => page.usable).length;
    // A file with no usable page at all is either a scan or blank. One inspect
    // pass distinguishes them: image coverage means OCR has something to read,
    // no coverage means the page is genuinely empty and OCR would spend for
    // nothing. Only paid on this rare path.
    if (pages.length && usable === 0) {
      try {
        const inspection = await withDeadline(
          unpdf.inspectPages(pdf),
          Math.max(1_000, timeoutMs - (Date.now() - started)),
          "PDF inspection exceeded its time budget",
        );
        const inspected = asArray(inspection?.pages);
        for (const page of pages) {
          const info = inspected[page.index - 1];
          if (!info) continue;
          page.imageCoverage = Number(info.imageCoverage) || 0;
          page.imageCount = Number(info.imageCount) || 0;
          page.invisibleText = Number(info.invisibleTextLength) || 0;
          // A scan is a picture of a page: high coverage or at least one image.
          if (page.imageCoverage > 0.2 || page.imageCount > 0) page.scanned = true;
          else page.blank = true;
        }
      } catch {
        // Inspection is an optimisation, not a requirement: OCR still runs and
        // the blank probe on the rendered page catches trivially empty pages.
        for (const page of pages) page.scanned = true;
      }
    }

    let metadata = {};
    try {
      metadata = metadataOf(
        await withDeadline(
          unpdf.getMeta(pdf),
          Math.max(1_000, timeoutMs - (Date.now() - started)),
          "PDF metadata read exceeded its time budget",
        ),
      );
    } catch {
      metadata = {};
    }

    const truncated = totalPages > caps;
    if (truncated) {
      warnings.push({
        code: "PAGES_CAPPED",
        message: `Only the first ${caps} of ${totalPages} pages are read.`,
      });
    }

    return {
      ok: true,
      documentType: "pdf",
      method: "unpdf",
      metadata: { ...metadata, pages: totalPages },
      pageCount: pages.length,
      pages,
      headings: [],
      warnings,
      truncated,
      ms: Date.now() - started,
    };
  } finally {
    await pdf.destroy?.().catch?.(() => {});
  }
}

/**
 * Open a PDF once and render pages to PNG for OCR.
 * Returns `{render(pageNumber, scale), close()}`; `render` returns null when a
 * page cannot be rasterised rather than throwing into the extraction pass.
 */
export async function createPdfRenderer({ bytes, deadline } = {}) {
  const unpdf = await loadUnpdf();
  const timeoutMs = deadline
    ? Math.max(1_000, Math.min(docExtraction.parseTimeoutMs, deadline - Date.now()))
    : docExtraction.parseTimeoutMs;
  const pdf = await withDeadline(
    unpdf.getDocumentProxy(copyBytes(bytes)),
    timeoutMs,
    "PDF parse for rendering exceeded its time budget",
  );
  return {
    render: async (pageNumber, scale = docExtraction.ocrPageScale) => {
      try {
        const image = await withDeadline(
          unpdf.renderPageAsImage(pdf, pageNumber, {
            canvasImport: () => import("@napi-rs/canvas"),
            scale,
            format: "png",
          }),
          Math.max(10_000, timeoutMs),
          `PDF page ${pageNumber} render exceeded its time budget`,
        );
        return image ? Buffer.from(image) : null;
      } catch {
        return null;
      }
    },
    close: async () => {
      await pdf.destroy?.().catch?.(() => {});
    },
  };
}
