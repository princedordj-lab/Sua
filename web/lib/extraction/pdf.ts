/**
 * PDF → text in the browser (Create → Upload → review).
 *
 * This is the same job the server's PDF path does, done locally so the student
 * can *see and fix* the text before a single quota unit is spent on it. The
 * cheap case is an ordinary text PDF: pdf.js reads its embedded text layer and
 * no model call is ever needed. A page with no text layer (a scan) cannot be
 * read here at all — there is no OCR in a browser tab — so the file goes to the
 * uploader, whose pipeline already handles scans with a local blank-page proof
 * and a page-batch OCR fallback.
 *
 * The worker is served as a static file from `/public` (see
 * `scripts/copy-pdf-worker.mjs`) instead of being resolved through the bundler:
 * pdf.js spawns it from a URL at runtime, and a bundled `new URL(...,
 * import.meta.url)` specifier is exactly the kind of thing Turbopack rewrites
 * in a way that only fails in production.
 */

import { APPROVED_SOURCE_MAX_CHARS, LOCAL_EXTRACTION_MAX_PAGES, SPARSE_PAGE_CHARS } from "./limits";
import { isSparsePage, normalizeExtractedText, pageMarker } from "./normalize";
import type { ExtractionResult, ExtractedSegment } from "./types";

/** Where `scripts/copy-pdf-worker.mjs` puts the worker. Bump both together. */
export const PDF_WORKER_URL = "/pdf.worker.min.mjs";

type PdfModule = typeof import("pdfjs-dist");

/**
 * The ES2025 builtins pdf.js v6 assumes.
 *
 * `Promise.try` landed in Chrome 128 / Safari 18.2 and `Uint8Array#toHex` in
 * Chrome 133 — both newer than what Next 16 itself targets, and both newer than
 * the WebView on plenty of the mid-range Android phones this product is for.
 * Without them the failure is a TypeError deep inside the worker on the first
 * PDF page, which reads to the student as "this file is broken".
 *
 * Each one is installed only when missing, so a current browser keeps its native
 * implementation.
 */
function installBaselineSupport() {
  const promise = Promise as unknown as {
    try?: (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => Promise<unknown>;
  };
  if (typeof promise.try !== "function") {
    // A synchronous throw inside the executor rejects the promise, which is
    // exactly `Promise.try`'s contract.
    promise.try = (fn, ...args) =>
      new Promise((resolve) => {
        resolve(fn(...args));
      });
  }

  const bytes = Uint8Array.prototype as unknown as { toHex?: () => string };
  if (typeof bytes.toHex !== "function") {
    bytes.toHex = function toHex(this: Uint8Array) {
      let out = "";
      for (const byte of this) out += byte.toString(16).padStart(2, "0");
      return out;
    };
  }
}

let pdfModule: Promise<PdfModule> | null = null;

/**
 * pdf.js is ~1 MB of JavaScript and only the upload panel needs it, so it is
 * loaded on first use rather than imported at module scope. The promise is
 * cached: a student who picks two PDFs pays for the download once.
 */
async function loadPdfjs(): Promise<PdfModule> {
  if (!pdfModule) {
    installBaselineSupport();
    pdfModule = import("pdfjs-dist").then((module) => {
      // The worker is a browser concept. In Node (the offline extraction
      // script) pdf.js runs a fake worker in-thread and a `/…` URL here would
      // make it try to import a path that does not exist.
      if (typeof window !== "undefined") {
        module.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
      }
      return module;
    });
    // A rejected import must not be cached forever — retry on the next attempt.
    pdfModule.catch(() => {
      pdfModule = null;
    });
  }
  return pdfModule;
}

/** The subset of a pdf.js text item this reads. */
type TextItemLike = {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
};

function isTextItem(item: unknown): item is TextItemLike {
  return Boolean(item) && typeof (item as TextItemLike).str === "string";
}

/**
 * Rebuild readable lines from positioned glyph runs.
 *
 * pdf.js hands back one item per run of glyphs with a matrix and a width, and
 * whether a run is followed by a space or a newline has to be inferred from
 * geometry — the alternative is `Thermodynamicsisthestudyofenergy`. Both
 * thresholds are fractions of the run's own height, so the rule works the same
 * on a 9pt body page and a 24pt slide.
 */
function textFromItems(items: unknown[]): string {
  const lines: string[] = [];
  let line = "";
  let lastEndX: number | null = null;
  let lastY: number | null = null;

  const endLine = () => {
    // Trailing spaces never carry meaning and make the review editor ragged.
    lines.push(line.replace(/[ \t]+$/, ""));
    line = "";
    lastEndX = null;
    lastY = null;
  };

  for (const item of items) {
    if (!isTextItem(item)) continue;
    const str = item.str;
    if (!str) continue;

    const x = Number(item.transform?.[4] ?? 0);
    const y = Number(item.transform?.[5] ?? 0);
    const height = Math.abs(Number(item.height ?? 0)) || 10;
    const width = Number(item.width ?? 0) || 0;

    if (lastY !== null && Math.abs(y - lastY) > height * 0.5) {
      // A different baseline: this run starts a new line.
      endLine();
    } else if (
      lastEndX !== null &&
      x - lastEndX > height * 0.15 &&
      !/\s$/.test(line) &&
      !/^\s/.test(str)
    ) {
      line += " ";
    }

    line += str;
    lastEndX = x + width;
    lastY = y;

    // `hasEOL` is set by newer pdf.js versions per line; older ones rely on
    // geometry alone, which the baseline check above already covers.
    if (item.hasEOL) endLine();
  }
  if (line.trim()) endLine();

  return lines
    .map((value) => value.replace(/[ \t]+$/, ""))
    // A page break inside a paragraph should not leave a leading space.
    .map((value) => value.replace(/^[ \t]+/, ""))
    .join("\n");
}

/**
 * Read one PDF locally.
 *
 * Never throws: every failure is a `needs-server` verdict with a sentence the
 * upload panel can show. A corrupt or password-protected file is not the
 * student's fault to debug, and the uploader is a working path for it.
 */
export async function extractPdf(file: File): Promise<ExtractionResult> {
  let loadingTask: ReturnType<PdfModule["getDocument"]> | null = null;
  try {
    const pdfjs = await loadPdfjs();
    const data = new Uint8Array(await file.arrayBuffer());

    loadingTask = pdfjs.getDocument({
      data,
      // A document is untrusted input: no font loading, no network.
      useSystemFonts: false,
      disableFontFace: true,
      // Text extraction needs no standard font data; without this pdf.js warns
      // once per page about the `standardFontDataUrl` it will not use.
      verbosity: 0,
    });
    const document = await loadingTask.promise;

    if (document.numPages > LOCAL_EXTRACTION_MAX_PAGES) {
      return {
        status: "needs-server",
        reason: "too-large",
        message: `This PDF has ${document.numPages} pages. Files over ${LOCAL_EXTRACTION_MAX_PAGES} pages go through Sua's uploader instead.`,
      };
    }

    const segments: ExtractedSegment[] = [];
    const sparsePages: number[] = [];

    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const raw = textFromItems(content.items);
        const text = normalizeExtractedText(raw);
        const sparse = isSparsePage(text, SPARSE_PAGE_CHARS);
        if (sparse) sparsePages.push(pageNumber);
        segments.push({
          index: pageNumber,
          label: `p. ${pageNumber}`,
          text,
          sparse,
        });
      } finally {
        // Free the page's parsed content; a 400-page file otherwise holds every
        // page's operator list in memory at once.
        page.cleanup();
      }

      const chars = segments.reduce((sum, segment) => sum + segment.text.length, 0);
      if (chars > APPROVED_SOURCE_MAX_CHARS) {
        return {
          status: "needs-server",
          reason: "too-large",
          message:
            "This PDF has more text than Sua can review on screen. It goes through Sua's uploader instead.",
        };
      }
    }

    const readable = segments.filter((segment) => !segment.sparse);

    // An empty text layer means a scan. There is no OCR in a browser tab, and
    // the uploader has one, so that is where this file belongs.
    if (!readable.length) {
      return {
        status: "needs-server",
        reason: "scanned",
        message:
          "This PDF looks like a scan, so its text has to be read on Sua's servers. It goes through Sua's uploader instead.",
      };
    }

    const text = assembleSegments(segments);
    if (text.replace(/\s+/g, "").length === 0) {
      return {
        status: "needs-server",
        reason: "empty",
        message:
          "Sua could not find any text in this PDF. It goes through Sua's uploader instead.",
      };
    }

    const warnings: string[] = [];
    if (sparsePages.length) {
      const list = sparsePages.slice(0, 6).join(", ");
      const more = sparsePages.length > 6 ? ` and ${sparsePages.length - 6} more` : "";
      warnings.push(
        `Page${sparsePages.length === 1 ? "" : "s"} ${list}${more} had little or no readable text${
          sparsePages.length === 1 ? "s" : ""
        } — check ${sparsePages.length === 1 ? "it" : "them"} before generating.`,
      );
    }

    return {
      status: "ok",
      extraction: {
        format: "pdf",
        segments,
        text,
        chars: text.length,
        pageCount: segments.length,
        sparsePages,
        warnings,
      },
    };
  } catch (error) {
    const name = (error as { name?: string })?.name ?? "";
    if (name === "PasswordException") {
      return {
        status: "needs-server",
        reason: "failed",
        message:
          "This PDF is password-protected, so Sua cannot read it here. Remove the password and try again.",
      };
    }
    console.warn("[extraction] pdf failed", error);
    return {
      status: "needs-server",
      reason: "failed",
      message:
        "Sua could not read this PDF here. It goes through Sua's uploader instead.",
    };
  } finally {
    // Stops the worker and releases the buffer even on the early returns above.
    await loadingTask?.destroy().catch(() => undefined);
  }
}

/**
 * Join page segments into the approved-source text.
 *
 * Page markers (`## p. N`) are kept because the backend already parses that
 * convention for the PDFs it extracts itself — dropping them would lose page
 * provenance in the writer and in the reader. A page with no text is kept as an
 * empty marker so the numbering stays true to the file.
 */
export function assembleSegments(segments: ExtractedSegment[]): string {
  const labelled = segments.some((segment) => segment.label);
  if (!labelled) {
    return normalizeExtractedText(segments.map((segment) => segment.text).join("\n\n"));
  }
  const blocks = segments.map((segment) => {
    const marker = segment.label ? pageMarker(Number(segment.label.replace(/\D+/g, "")) || segment.index) : "";
    const body = segment.text.trim();
    return body ? `${marker}\n\n${body}` : marker;
  });
  return normalizeExtractedText(blocks.filter(Boolean).join("\n\n"));
}
