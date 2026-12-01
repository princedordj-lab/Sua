/**
 * Resumable page-wise extraction for uploaded documents.
 *
 * /complete only verifies the object and marks the asset pending; this module
 * does the actual reading in background invocations (Vercel waitUntil, the
 * jobs/tick cron, or an opportunistic kick when the client polls a status
 * endpoint). One pass has a hard time budget; whatever it finishes is stored
 * on SourceChunk rows and asset progress columns, so the next pass — same
 * code, any caller — continues from asset.nextPage and never repeats work.
 *
 * PDFs are local-first: the embedded text layer (pdf-parse) is the source of
 * truth for an ordinary text PDF, and it costs nothing. The model fallback is
 * only reached for pages that have no usable text layer — a scan — which is
 * read page-batch at a time inside a mixed PDF, or once for the whole file
 * when nothing at all was readable.
 *
 * All external I/O (storage read, PDF parse, page render, OCR) happens here,
 * outside withUser. Database writes are short direct-prisma transactions
 * (infra writes, runner-style): the owner role behind DATABASE_URL bypasses
 * RLS, and chunk rows still carry userId for the row-level policies.
 *
 * Logs carry ids, counts, stage names, durations and error codes only — never
 * note content or extracted text.
 */

import { createHash } from "node:crypto";
import { prisma } from "../config/prisma.js";
import { readAssetBytes } from "./storage.js";
import {
  classifyPageText,
  extractPdfPages,
  extractDocument,
  extractEmbeddedImages,
  isRenderedPageBlank,
  renderPdfPage,
  MAX_TEXT_CHARS,
} from "./extract.js";
import { geminiImageText, geminiOcrBatch } from "./ai.js";
import { normalizeDocument, ExtractionValidationError } from "./normalization.js";
import { longDoc, notePipeline, documentRead, llamaParse } from "../config/ai-pipeline.js";
import { docExtraction } from "../config/extraction.js";
import {
  createPdfRenderer as createDedicatedPdfRenderer,
  extractDocument as extractDocumentDedicated,
  isBlankImage as isBlankRenderedPage,
  ocrPage as ocrPageDedicated,
} from "./documents/index.js";
import {
  createParseJob,
  getParseJob,
  getParseResult,
  llamaParseEligible,
  llamaParseEnabled,
  llamaparseMimeType,
  uploadToLlamaCloud,
} from "./llamaparse.js";
import {
  nativeReadBlocked,
  nativeReadEligible,
  nativeReadEnabled,
  readDocumentNatively,
  readEmbeddedVisuals,
} from "./native-read.js";

/**
 * Everything this module reaches outside itself — the database, the PDF
 * helpers and the model calls. Production uses these defaults; the focused
 * extraction checks in scripts/test-pdf-extraction.mjs inject fakes so the
 * whole pass (chunk persistence, resumability, fallback) runs without a
 * database or a network call.
 */
export const extractionDeps = {
  db: prisma,
  extractPdfPages,
  extractDocument,
  extractEmbeddedImages,
  isRenderedPageBlank,
  renderPdfPage,
  readAssetBytes,
  geminiImageText,
  geminiOcrBatch,
  readDocumentNatively,
  nativeReadEnabled,
  nativeReadEligible,
  nativeReadBlocked,
  // LlamaParse is the primary parser for DOCX/PPTX and the scan fallback for
  // PDFs; these are injectable so the focused extraction checks can run the
  // full state machine offline.
  llamaParseEnabled,
  llamaParseEligible,
  uploadToLlamaCloud,
  createParseJob,
  getParseJob,
  getParseResult,
  // Dedicated document extraction (lib/documents/*). Injectable so the offline
  // checks can run the whole dedicated pass without a PDF, an Office file or
  // an OCR model.
  docExtraction,
  extractDocumentDedicated,
  createDedicatedPdfRenderer,
  ocrPageDedicated,
  isBlankRenderedPage,
};


const OCR_PAGE_SCALE = notePipeline.ocrScale ?? 2;
// A claim that died mid-pass is retried after this stale window. Exported so
// route-level kicks can offer the same rescuer to a `running` asset the claim
// SQL alone would wait out.
export const STALE_RUNNING_MS = 8 * 60_000;

// Below this much remaining pass budget, a native read is not attempted: the
// request would be cut off, and the resumable extractor can still make progress.
const NATIVE_MIN_BUDGET_MS = 25_000;

function sha1(value) {
  return createHash("sha1").update(value).digest("hex");
}

function warn(code, message) {
  console.warn(`[extract] ${code}: ${message}`);
}

/** Cheap magic-bytes check, ported verbatim from the old /complete path. */
function formatMatchesSignature(buffer, format) {
  if (!buffer || buffer.length < 4) return true;
  if (format === "pdf") {
    return buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  }
  if (format === "docx" || format === "pptx") {
    return (
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
      (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
    );
  }
  return true;
}

/**
 * Atomically claim one document asset whose extraction is unfinished.
 * Claimable: pending, partial, or running-but-stale (pass that died).
 * FOR UPDATE SKIP LOCKED so concurrent triggers never double-run the asset.
 */
export async function claimExtractionAsset({ targetAssetId = null, db = prisma } = {}) {
  const staleAfter = `${Math.round(STALE_RUNNING_MS / 1000)} seconds`;
  return db.$transaction(async (tx) => {
    const rows = await (targetAssetId
      ? tx.$queryRaw`
          SELECT a."id" FROM "assets" a
          WHERE a."kind" = 'document' AND a."status" = 'active' AND a."id" = ${targetAssetId}
            AND (a."providerNextPollAt" IS NULL OR a."providerNextPollAt" <= NOW())
            AND (
              a."extractState" IN ('pending', 'partial')
              OR (a."extractState" = 'running' AND a."updatedAt" < NOW() - ${staleAfter}::interval)
            )
          LIMIT 1 FOR UPDATE SKIP LOCKED
        `
      : tx.$queryRaw`
          SELECT a."id" FROM "assets" a
          WHERE a."kind" = 'document' AND a."status" = 'active'
            AND (a."providerNextPollAt" IS NULL OR a."providerNextPollAt" <= NOW())
            AND (
              a."extractState" IN ('pending', 'partial')
              OR (a."extractState" = 'running' AND a."updatedAt" < NOW() - ${staleAfter}::interval)
            )
          ORDER BY a."updatedAt" ASC
          LIMIT 1 FOR UPDATE SKIP LOCKED
        `);
    if (!rows.length) return null;
    await tx.$executeRaw`
      UPDATE "assets" SET "extractState" = 'running', "updatedAt" = NOW()
      WHERE "id" = ${rows[0].id}
    `;
    return rows[0].id;
  }).catch((error) => {
    warn("CLAIM_FAILED", error?.message ?? error);
    return null;
  });
}

/**
 * Run up to `maxAssets` extraction passes. Called by the tick sweep, the
 * status-poll kick and the waitUntil trigger (which targets one asset).
 */
export async function extractNext({
  maxAssets = 1,
  targetAssetId = null,
  budgetMs = longDoc.extractBudgetMs,
  deps = extractionDeps,
} = {}) {
  const resolvedDeps = { ...extractionDeps, ...(deps || {}) };
  const db = resolvedDeps.db;
  let passes = 0;
  for (let i = 0; i < maxAssets; i += 1) {
    const assetId = await claimExtractionAsset({ targetAssetId, db });
    if (!assetId) break;
    try {
      await runExtractionPass(assetId, budgetMs, resolvedDeps);
      passes += 1;
    } catch (error) {
      warn("PASS_ERROR", `asset ${assetId}: ${error?.message ?? error}`);
      // Leave the pass resumable; the next claim picks it back up.
      await db.asset.updateMany({
        where: { id: assetId, extractState: "running" },
        data: { extractState: "partial", updatedAt: new Date() },
      }).catch(() => {});
    }
    if (targetAssetId) break;
  }
  return { passes };
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

function failAsset(db, assetId, code) {
  return db.asset
    .update({ where: { id: assetId }, data: { extractState: "failed", extractErrorCode: code } })
    .catch(() => {});
}

/**
 * Read the PDF's embedded text layer once and classify every page.
 *
 * This is the whole "ordinary PDF" path: pdf-parse gives back one slot per
 * page (blank pages included, so page numbers stay true to the file) and the
 * only thing left to decide is which pages actually carry usable text.
 *
 * Returns `{ ok, segments, pagesTotal, usablePages, fallbackPages, reasons,
 * ms }` or `{ ok: false }` when the bytes are not a parseable PDF.
 */
export async function readLocalPdfPages(asset, bytes, injectedDeps = {}) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const started = Date.now();
  let parsed;
  try {
    parsed = await deps.extractPdfPages(bytes);
  } catch (error) {
    warn("PDF_PARSE", `asset ${asset.id}: ${error?.message ?? error}`);
    return { ok: false };
  }
  if (!parsed?.segments?.length) return { ok: false };

  const segments = [];
  const fallbackPages = [];
  const reasons = { empty: 0, garbled: 0, sparse: 0 };
  let usablePages = 0;
  for (const segment of parsed.segments) {
    const quality = classifyPageText(segment.text, { minChars: longDoc.ocrMinChars });
    segments.push({
      index: segment.index,
      label: segment.label ?? `p. ${segment.index}`,
      text: quality.text,
      usable: quality.usable,
      reason: quality.reason,
    });
    if (quality.usable) {
      usablePages += 1;
    } else {
      fallbackPages.push(segment.index);
      reasons[quality.reason] = (reasons[quality.reason] ?? 0) + 1;
    }
  }

  return {
    ok: true,
    segments,
    pagesTotal: parsed.pageCount || segments.length,
    usablePages,
    fallbackPages,
    reasons,
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// Dedicated document extraction (DOC_EXTRACT_ENGINE=dedicated — the default)
// ---------------------------------------------------------------------------

/**
 * Read a document with the dedicated, format-specific extractors.
 *
 * This pass is deliberately not page-resumable like the provider path: every
 * parser runs locally and costs no quota, so the whole file is produced in one
 * invocation and written in one transaction (staged chunk rows would only buy
 * a second parse of the same bytes). The only unbounded stage is OCR, which is
 * capped per file and per pass exactly like the legacy fallback.
 *
 * `extractProvider` records which engine produced the rows, which is what makes
 * a switch back to legacy (or forward again) reset the asset instead of mixing
 * two extractors' rows in one note.
 */
async function runDedicatedPass(asset, bytes, format, deadline, deps) {
  const db = deps.db;
  const settings = deps.docExtraction ?? docExtraction;
  const started = Date.now();

  const result = await deps.extractDocumentDedicated({
    bytes,
    format,
    filename: asset.publicId ?? asset.id,
    deadline,
  });

  if (!result?.ok) {
    const code = result?.error?.code ?? "UNREADABLE_FILE";
    warn(
      "DEDICATED_EXTRACT",
      `asset ${asset.id} format=${format} code=${code}${result?.error?.detail ? ` detail=${result.error.detail}` : ""}`,
    );
    await failAsset(db, asset.id, code);
    return { state: "failed", errorCode: code };
  }

  const pages = Array.isArray(result.pages) ? result.pages : [];
  const sourceRows = pages.map((page) => {
    const text = String(page.text ?? "").trim();
    return {
      assetId: asset.id,
      userId: asset.userId,
      index: page.index,
      label: page.label ?? null,
      startPage: page.startPage ?? page.index,
      endPage: page.endPage ?? page.index,
      text,
      hash: sha1(text),
      // An empty PDF page is a scan until rendered: the OCR sub-pass claims it.
      // Every other empty page has nothing to read and stays settled.
      status: format === "pdf" && !text ? "pending" : "done",
    };
  });

  const headingRow = result.headings?.length
    ? {
        assetId: asset.id,
        userId: asset.userId,
        index: -1,
        text: "",
        hash: sha1(JSON.stringify(result.headings)),
        status: "done",
        digest: { headings: result.headings },
      }
    : null;

  const engineTag = `dedicated:${result.method ?? "local"}`;
  const compat = pages
    .map((page) => (page.label ? `## ${page.label}\n\n${page.text}` : String(page.text ?? "")))
    .join("\n\n")
    .slice(0, MAX_TEXT_CHARS)
    .trim();

  await db.$transaction(async (tx) => {
    // Always rebuild: this pass produced the file's full page list, so anything
    // stored by an earlier engine (or an interrupted earlier run) is stale.
    await tx.sourceChunk.deleteMany({ where: { assetId: asset.id } });
    if (headingRow) await tx.sourceChunk.create({ data: headingRow });
    if (sourceRows.length) await tx.sourceChunk.createMany({ data: sourceRows });
    await tx.asset.update({
      where: { id: asset.id },
      data: {
        extractProvider: engineTag,
        extractState: "running",
        pagesTotal: pages.length,
        pagesDone: pages.length,
        nextPage: pages.length + 1,
        truncated: Boolean(result.truncated),
        extractErrorCode: null,
        extractedText: compat || null,
        ocrPages: 0,
        // Provider state from an older engine must not park this asset behind a
        // poll that will never happen.
        providerNextPollAt: null,
        providerJobId: null,
        providerStatus: null,
      },
    });
  });

  let ocr = { ocrPages: 0, blankPages: 0, unrecoveredPages: 0, skippedPages: 0 };
  if (format === "pdf" && settings.ocrEngine === "tesseract") {
    ocr = await recoverScannedPagesDedicated({ asset, bytes, deadline, deps });
  } else if (format === "pdf" && settings.ocrEngine === "gemini") {
    // Previous behaviour, kept as an explicit fallback switch.
    ocr = {
      ocrPages: 0,
      blankPages: 0,
      unrecoveredPages: 0,
      skippedPages: 0,
      ...(await recoverUnreadablePages({
        asset,
        bytes,
        deadline,
        ocrPagesDone: 0,
        deps,
      })),
    };
  } else if (format === "pdf") {
    // OCR switched off: an unread page stays pending on purpose, and the file is
    // reported as incomplete so the note never claims to have read everything.
    const pending = await db.sourceChunk
      .count({ where: { assetId: asset.id, status: "pending", index: { gt: 0 } } })
      .catch(() => 0);
    ocr = { ocrPages: 0, blankPages: 0, unrecoveredPages: 0, skippedPages: pending };
  }

  const truncated = Boolean(result.truncated) || ocr.unrecoveredPages > 0 || ocr.skippedPages > 0;

  await db.asset.update({
    where: { id: asset.id },
    data: {
      extractState: "done",
      pagesTotal: pages.length,
      pagesDone: pages.length,
      nextPage: pages.length + 1,
      ocrPages: ocr.ocrPages,
      truncated,
      extractErrorCode: null,
    },
  });

  console.log(
    `[extract] stage=dedicated asset=${asset.id} format=${result.format ?? format} method=${result.method} pages=${pages.length} headings=${result.headings?.length ?? 0} ocr=${ocr.ocrPages} blank=${ocr.blankPages} unread=${ocr.unrecoveredPages} skipped=${ocr.skippedPages} chars=${compat.length} state=done truncated=${truncated} ms=${Date.now() - started}`,
  );

  return {
    state: "done",
    pagesDone: pages.length,
    pagesTotal: pages.length,
    ocrPages: ocr.ocrPages,
    blankPages: ocr.blankPages,
    unrecoveredPages: ocr.unrecoveredPages,
    skippedPages: ocr.skippedPages,
    truncated,
    dedicated: true,
  };
}

/**
 * OCR the PDF pages whose embedded text was unusable.
 *
 * Rendering happens once per page on a single shared proxy; a page proved blank
 * is settled without spending OCR time, a page the engine read is stored, and a
 * page it could not read is failed honestly instead of looping the job forever.
 * The file-level cap (`DOC_OCR_MAX_PAGES` / longDoc.ocrMaxPages) and the pass
 * deadline both stop the loop, and leftover pages are reported as truncated.
 */
async function recoverScannedPagesDedicated({ asset, bytes, deadline, deps }) {
  const db = deps.db;
  const settings = deps.docExtraction ?? docExtraction;
  const empty = { ocrPages: 0, blankPages: 0, unrecoveredPages: 0, skippedPages: 0 };

  const pending = await db.sourceChunk.findMany({
    where: { assetId: asset.id, status: "pending", index: { gt: 0 } },
    orderBy: { index: "asc" },
    select: { index: true },
  });
  if (!pending.length) return empty;

  const budget = Math.max(0, settings.ocrMaxPages - (asset.ocrPages ?? 0));
  if (!budget) return { ...empty, skippedPages: pending.length };

  let renderer;
  try {
    renderer = await deps.createDedicatedPdfRenderer({ bytes, deadline });
  } catch (error) {
    warn("OCR_RENDER", `asset ${asset.id}: ${error?.message ?? error}`);
    return { ...empty, skippedPages: pending.length };
  }

  const started = Date.now();
  let processed = 0;
  let blankPages = 0;
  let unrecoveredPages = 0;
  let skippedPages = 0;

  const settle = (index, data) =>
    db.sourceChunk
      .update({
        where: { assetId_index: { assetId: asset.id, index } },
        data,
      })
      .catch(() => {});

  try {
    for (const row of pending) {
      if (processed >= budget || Date.now() > deadline) {
        skippedPages += 1;
        continue;
      }
      const image = await renderer.render(row.index, settings.ocrPageScale);
      if (!image) {
        // Unrenderable is not "empty": leave it pending so a later pass retries.
        skippedPages += 1;
        continue;
      }
      const blankCheck = typeof deps.isBlankRenderedPage === "function"
        ? deps.isBlankRenderedPage
        : isBlankRenderedPage;
      if (await blankCheck(image)) {
        // A blank page is read: it carries no text and costs no OCR.
        blankPages += 1;
        processed += 1;
        await settle(row.index, { text: "", hash: sha1(""), status: "done", errorCode: null });
        continue;
      }

      const outcome = await deps.ocrPageDedicated(image, {
        deadline,
        timeoutMs: settings.ocrTimeoutMs,
        languages: settings.ocrLanguages,
      });
      processed += 1;

      if (!outcome?.ok) {
        // Provider/engine trouble: keep the row pending, content stays honest,
        // and the pass reports the leftover page instead of pretending.
        unrecoveredPages += 1;
        warn(
          "OCR_PAGE",
          `asset ${asset.id} page ${row.index} code=${outcome?.code ?? "OCR_FAILED"}`,
        );
        continue;
      }

      const text = String(outcome.text ?? "").trim();
      const quality = classifyPageText(text, { minChars: settings.ocrMinChars });
      if (!quality.usable || (outcome.confidence ?? 0) < settings.ocrMinConfidence) {
        unrecoveredPages += 1;
        await settle(row.index, {
          status: "failed",
          errorCode: "OCR_LOW_CONFIDENCE",
        });
        continue;
      }

      await settle(row.index, {
        text,
        hash: sha1(text),
        status: "done",
        errorCode: null,
      });
    }
  } finally {
    await renderer.close?.().catch?.(() => {});
  }

  console.log(
    `[extract] stage=ocr_local asset=${asset.id} candidates=${pending.length} read=${processed} blank=${blankPages} unread=${unrecoveredPages} skipped=${skippedPages} ms=${Date.now() - started}`,
  );

  return { ocrPages: processed, blankPages, unrecoveredPages, skippedPages };
}

/** Entry point for one extraction pass on one already-claimed asset. */
export async function runExtractionPass(
  assetId,
  budgetMs = longDoc.extractBudgetMs,
  injectedDeps = {},
) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const started = Date.now();
  const db = deps.db;
  if (!db) {
    throw new Error("db dependency is required for runExtractionPass");
  }
  if (typeof deps.readAssetBytes !== "function") {
    throw new Error("readAssetBytes dependency must be a function");
  }
  const asset = await db.asset.findUnique({ where: { id: assetId } });
  if (!asset || asset.kind !== "document" || asset.status !== "active") return null;

  const format = String(asset.format ?? "").toLowerCase();
  if (format === "ppt") {
    // Binary .ppt cannot be parsed in serverless JS. An honest failed state
    // beats pretending to process it.
    await failAsset(db, assetId, "UNREADABLE_PPT");
    warn("SKIPPED", `asset ${assetId}: legacy .ppt binary format; re-export as .pptx`);
    return { state: "failed" };
  }

  let bytes;
  try {
    bytes = await deps.readAssetBytes(asset);
  } catch (error) {
    await failAsset(db, assetId, "STORAGE_ERROR");
    warn("STORAGE_ERROR", `asset ${assetId}: ${error?.message ?? error}`);
    return { state: "failed" };
  }
  if (!bytes?.length) {
    await failAsset(db, assetId, "UNREADABLE_FILE");
    return { state: "failed" };
  }
  if (!formatMatchesSignature(bytes, format)) {
    // Same behaviour /complete always had: warn and continue — the extension
    // may be wrong while the file itself is a readable PDF/Office file.
    warn("SIGNATURE", `asset ${assetId} format=${format} content does not match its extension; trying anyway`);
  }

  // Dedicated, format-specific document extraction. It is local and
  // deterministic, so documents never reach LlamaParse or a model document
  // read; scans are recovered by the OCR engine chosen in DOC_OCR_ENGINE.
  // DOC_EXTRACT_ENGINE=legacy restores the provider-first pipeline below.
  const engine = (deps.docExtraction ?? docExtraction).engine;
  if (engine === "dedicated" && (deps.docExtraction ?? docExtraction).formats.includes(format)) {
    const outcome = await runDedicatedPass(asset, bytes, format, started + budgetMs, deps);
    console.log(
      `[extract] summary asset=${assetId} format=${format} source=dedicated pages=${outcome.pagesDone ?? 0}/${outcome.pagesTotal ?? 0} ocr=${outcome.ocrPages ?? 0} blank=${outcome.blankPages ?? 0} skipped=${outcome.skippedPages ?? 0} unread=${outcome.unrecoveredPages ?? 0} state=${outcome.state ?? "failed"} code=${outcome.errorCode ?? "-"} ms=${Date.now() - started}`,
    );
    return outcome;
  }

  // The extraction order depends on the format, not on the provider.
  //
  // PDF: the embedded text layer is read locally first and is the source of
  // truth for an ordinary text PDF, so a normal handout never reaches a cloud
  // parser. LlamaParse is dispatched only when the local pass found no usable
  // page at all — a scan — or when a parse we already submitted is still
  // parked: a resumed pass must finish the provider job it started instead of
  // re-deciding from scratch.
  //
  // DOCX/PPTX: LlamaParse is the primary parser because it keeps headings,
  // lists, tables and slide order; the local Office extractor is the fallback.
  //
  // `LLAMAPARSE_FORMATS` still says *which* formats may use the provider at
  // all, so "docx,pptx" keeps PDFs on the free local path entirely. A null
  // return from tryLlamaParse means the provider is unavailable, out of budget
  // or gave up, and the local pipeline below runs exactly as before.
  const readLocal = async () => {
    const result = await readLocalPdfPages(asset, bytes, deps);
    console.log(
      `[extract] stage=local_pdf asset=${assetId} pages=${result.pagesTotal ?? 0} usable=${result.usablePages ?? 0} fallback=${result.fallbackPages?.length ?? 0} empty=${result.reasons?.empty ?? 0} garbled=${result.reasons?.garbled ?? 0} sparse=${result.reasons?.sparse ?? 0} ok=${result.ok} ms=${result.ms ?? 0}`,
    );
    return result;
  };

  const providerParked = Boolean(asset.providerJobId);
  let localPdf = null;
  if (format === "pdf" && !providerParked) localPdf = await readLocal();

  // A pure scan has no local page to keep. Everything else stays local: a mixed
  // PDF keeps its readable pages and only the unreadable ones reach the
  // page-batch fallback, so a whole-document parse can never overwrite text we
  // already extracted.
  const pdfIsScan =
    format === "pdf" && (!localPdf || !localPdf.ok || localPdf.usablePages === 0);
  if (format !== "pdf" || providerParked || pdfIsScan) {
    const llama = await tryLlamaParse(asset, format, bytes, started + budgetMs, deps);
    if (llama) return llama;
    // A parked job that just fell back still needs the local pages for the
    // scan decision and the page-wise pass below.
    if (format === "pdf" && !localPdf) localPdf = await readLocal();
  }

  // ---- PDF: model fallback only for scans --------------------------------
  if (format === "pdf") {
    // Nothing readable anywhere in the file: this is a scan. One model read of
    // the whole document beats OCR'ing it page by page, and a failure only
    // costs the page-wise fallback below — never the upload. First pass only: a
    // resumed pass finishes with the page-wise fallback it already started
    // instead of replacing the pages it recovered with a second full read.
    const firstPass = (asset.nextPage ?? 1) <= 1 && (asset.pagesDone ?? 0) === 0;
    if (localPdf?.ok && localPdf.usablePages === 0 && firstPass) {
      const native = await tryNativeRead(asset, bytes, format, started + budgetMs, deps);
      if (native) {
        console.log(
          `[extract] summary asset=${assetId} format=pdf source=native_read pages=${native.pagesDone} local=0 state=done ms=${Date.now() - started}`,
        );
        return native;
      }
    }
  } else if (deps.nativeReadEligible(format)) {
    // Images have no local text layer at all: the model read is the extractor.
    const native = await tryNativeRead(asset, bytes, format, started + budgetMs, deps);
    if (native) return native;
  }

  const outcome = await extractIntoChunks(asset, bytes, format, started + budgetMs, deps, localPdf);
  const localFields = localPdf?.ok
    ? ` usable=${localPdf.usablePages} fallback=${localPdf.fallbackPages.length}`
    : "";
  console.log(
    `[extract] summary asset=${assetId} format=${format} source=local pages=${outcome.pagesDone ?? 0}/${outcome.pagesTotal ?? 0}${localFields} ocr=${outcome.ocrPages ?? 0} blank=${outcome.blankPages ?? 0} skipped=${outcome.skippedPages ?? 0} unrecovered=${outcome.unrecoveredPages ?? 0} state=${outcome.state ?? "failed"} code=${outcome.errorCode ?? "-"} ms=${Date.now() - started}`,
  );
  return outcome;
}

// ---------------------------------------------------------------------------
// LlamaParse: primary extractor for DOCX/PPTX, scan fallback for PDFs
// ---------------------------------------------------------------------------

// Once one of these is recorded the provider is finished for this asset and
// every later pass goes straight to the local pipeline.
const LLAMA_FALLBACK_PREFIXES = [
  "LLAMA_GAVE_UP",
  "LLAMA_JOB_FAILED",
  "LLAMA_EMPTY_RESULT",
  "LLAMA_TIMEOUT",
];

function providerDetail(error) {
  return String(error?.message ?? error ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 400);
}

function pollDelay(attempt) {
  const delays = llamaParse.pollBackoffMs;
  return delays[Math.min(Math.max(attempt, 0), delays.length - 1)];
}

async function parkLlama(db, assetId, data = {}) {
  await db.asset
    .updateMany({
      where: { id: assetId, extractState: "running" },
      data: { extractState: "pending", updatedAt: new Date(), ...data },
    })
    .catch(() => {});
  return { state: "pending" };
}

async function markLlamaFallback(db, assetId, code, detail, attempts = null) {
  await db.asset
    .updateMany({
      where: { id: assetId },
      data: {
        extractProvider: "fallback",
        providerError: `${code}: ${detail ?? ""}`.slice(0, 400),
        // The local pipeline must be claimable immediately, not behind the
        // provider's last poll time.
        providerNextPollAt: null,
        ...(attempts == null ? {} : { providerAttempts: attempts }),
      },
    })
    .catch(() => {});
}

async function handleLlamaError(db, asset, error, stage, attempts) {
  const code = error?.code ?? "LLAMA_TRANSIENT";
  const detail = providerDetail(error);

  if (code === "LLAMA_AUTH" || code === "LLAMA_QUOTA") {
    await db.asset
      .updateMany({
        where: { id: asset.id },
        data: {
          extractState: "failed",
          extractErrorCode: code,
          providerStatus: "FAILED",
          providerError: `${code}: ${detail}`.slice(0, 400),
        },
      })
      .catch(() => {});
    console.warn(`[llamaparse] asset=${asset.id} stage=${stage} code=${code} state=failed`);
    return { state: "failed", errorCode: code };
  }

  if (error?.retryable && attempts < llamaParse.maxAttempts) {
    const delay = pollDelay(attempts - 1);
    console.warn(
      `[llamaparse] asset=${asset.id} stage=${stage} code=${code} retry=${attempts}/${llamaParse.maxAttempts} in=${delay}ms`,
    );
    return parkLlama(db, asset.id, {
      providerAttempts: attempts,
      providerError: `${code}: ${detail}`.slice(0, 400),
      providerNextPollAt: new Date(Date.now() + delay),
    });
  }

  console.warn(`[llamaparse] asset=${asset.id} stage=${stage} code=${code} fallback=local`);
  await markLlamaFallback(db, asset.id, "LLAMA_GAVE_UP", `${code}: ${detail}`, attempts);
  return null;
}

/**
 * Provider state machine. Returns an outcome when this pass is finished or
 * deliberately parked, and null when the caller should run the local pipeline.
 * Network calls happen outside any transaction; each write is a short update.
 */
export async function tryLlamaParse(asset, format, bytes, deadline, injectedDeps = {}) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const isEnabled = typeof deps.llamaParseEnabled === "function"
    ? deps.llamaParseEnabled()
    : Boolean(deps.llamaParseEnabled);
  const isEligible = typeof deps.llamaParseEligible === "function"
    ? deps.llamaParseEligible(format)
    : Boolean(deps.llamaParseEligible);
  if (!isEnabled || !isEligible) return null;

  const storedError = String(asset.providerError ?? "");
  if (LLAMA_FALLBACK_PREFIXES.some((code) => storedError.startsWith(code))) return null;

  const db = deps.db;
  const submittedAt = asset.providerSubmittedAt ? new Date(asset.providerSubmittedAt) : null;
  if (submittedAt && Date.now() - submittedAt.getTime() > llamaParse.timeoutMs) {
    console.warn(`[llamaparse] asset=${asset.id} code=LLAMA_TIMEOUT fallback=local`);
    await markLlamaFallback(
      db,
      asset.id,
      "LLAMA_TIMEOUT",
      "parse deadline exceeded",
      asset.providerAttempts ?? 0,
    );
    return null;
  }

  if (asset.providerJobId) {
    const nextPollAt = asset.providerNextPollAt ? new Date(asset.providerNextPollAt) : null;
    if (nextPollAt && nextPollAt.getTime() > Date.now()) {
      return parkLlama(db, asset.id);
    }

    let job;
    try {
      job = await deps.getParseJob({
        jobId: asset.providerJobId,
        timeoutMs: llamaParse.requestTimeoutMs,
      });
    } catch (error) {
      return handleLlamaError(db, asset, error, "poll", (asset.providerAttempts ?? 0) + 1);
    }

    if (job.status === "PENDING" || job.status === "RUNNING") {
      const polls = (asset.providerPolls ?? 0) + 1;
      return parkLlama(db, asset.id, {
        providerStatus: job.status,
        providerPolls: polls,
        providerCredits: job.credits ?? asset.providerCredits ?? null,
        providerNextPollAt: new Date(Date.now() + pollDelay(polls - 1)),
      });
    }

    if (job.status === "FAILED" || job.status === "CANCELLED") {
      console.warn(
        `[llamaparse] asset=${asset.id} code=LLAMA_JOB_FAILED status=${job.status} fallback=local`,
      );
      await markLlamaFallback(db, asset.id, "LLAMA_JOB_FAILED", job.errorMessage ?? job.status);
      return null;
    }

    let result;
    try {
      result = await deps.getParseResult({
        jobId: asset.providerJobId,
        timeoutMs: llamaParse.requestTimeoutMs,
      });
    } catch (error) {
      return handleLlamaError(db, asset, error, "result", (asset.providerAttempts ?? 0) + 1);
    }

    if (result.status !== "COMPLETED") {
      // Status and result reads raced. Poll again on the next pass.
      const polls = (asset.providerPolls ?? 0) + 1;
      return parkLlama(db, asset.id, {
        providerStatus: result.status,
        providerPolls: polls,
        providerNextPollAt: new Date(Date.now() + pollDelay(polls - 1)),
      });
    }

    return persistLlamaPages(asset, format, result, bytes, deadline, deps);
  }

  // Submit exactly once. The conditional update is the duplicate-job guard:
  // a resumed or concurrent pass that loses the race parks instead of paying
  // for a second parse.
  const attempts = (asset.providerAttempts ?? 0) + 1;
  const claimed = await db.asset
    .updateMany({
      where: { id: asset.id, providerJobId: null },
      data: {
        extractProvider: "llamaparse",
        providerTier: llamaParse.tier,
        providerAttempts: attempts,
      },
    })
    .catch(() => ({ count: 0 }));
  if (!claimed?.count) {
    console.log(`[llamaparse] asset=${asset.id} code=SUBMIT_RACE park`);
    return parkLlama(db, asset.id);
  }

  const remaining = deadline ? deadline - Date.now() : llamaParse.uploadTimeoutMs;
  if (remaining < NATIVE_MIN_BUDGET_MS) {
    console.log(`[llamaparse] asset=${asset.id} code=BUDGET remaining=${remaining}ms park`);
    return parkLlama(db, asset.id, {
      providerNextPollAt: new Date(Date.now() + pollDelay(0)),
    });
  }

  try {
    let fileId = asset.providerFileId;
    if (!fileId) {
      const uploaded = await deps.uploadToLlamaCloud({
        bytes,
        filename: `${asset.id}.${format}`,
        mimeType: llamaparseMimeType(format),
        timeoutMs: Math.min(llamaParse.uploadTimeoutMs, Math.max(remaining, NATIVE_MIN_BUDGET_MS)),
      });
      fileId = uploaded.fileId;
      await db.asset
        .updateMany({ where: { id: asset.id }, data: { providerFileId: fileId } })
        .catch(() => {});
    }

    const job = await deps.createParseJob({
      fileId,
      tier: llamaParse.tier,
      version: llamaParse.version,
      languages: llamaParse.languages,
      maxPages: longDoc.maxPages,
      timeoutMs: Math.min(llamaParse.requestTimeoutMs, Math.max(remaining, 15_000)),
    });

    console.log(
      `[llamaparse] asset=${asset.id} submitted job=${job.jobId} status=${job.status} tier=${llamaParse.tier}`,
    );
    return parkLlama(db, asset.id, {
      providerFileId: fileId,
      providerJobId: job.jobId,
      providerStatus: job.status,
      providerSubmittedAt: new Date(),
      providerPolls: 0,
      providerNextPollAt: new Date(Date.now() + pollDelay(0)),
    });
  } catch (error) {
    return handleLlamaError(db, asset, error, "submit", attempts);
  }
}

/**
 * Persist a completed parse as SourceChunks with the same shape the native and
 * local paths use. Returns null when nothing usable came back so the caller can
 * run the local extractor in the same pass.
 */
async function persistLlamaPages(asset, format, result, bytes, deadline, deps) {
  const db = deps.db;
  const cap = longDoc.maxPages;
  const maxChars = longDoc.maxSourceChars;
  const pages = [...(result.pages ?? [])].sort((a, b) => a.pageNumber - b.pageNumber);

  const rows = [];
  let size = 0;
  let usable = 0;
  let failed = 0;
  let capped = false;
  let lastPage = 0;

  for (const page of pages) {
    const pageNumber = Number(page.pageNumber);
    if (!Number.isFinite(pageNumber) || pageNumber < 1) continue;
    if (pageNumber > cap) {
      capped = true;
      break;
    }
    if (size >= maxChars) {
      capped = true;
      break;
    }

    const raw = String(page.markdown ?? "").trim();
    if (!page.success) {
      failed += 1;
      rows.push({
        assetId: asset.id,
        userId: asset.userId,
        index: pageNumber,
        label: `p. ${pageNumber}`,
        startPage: pageNumber,
        endPage: pageNumber,
        text: "",
        hash: sha1(""),
        status: "failed",
        errorCode: "LLAMA_PAGE_FAILED",
      });
      lastPage = Math.max(lastPage, pageNumber);
      continue;
    }

    if (!raw) {
      // An empty PDF page is usually a scan without a text layer; keep the row
      // so page numbers stay true and let the bounded OCR pass try it. Office
      // pages with no text carry nothing we can render, so they are dropped.
      if (format === "pdf") {
        rows.push({
          assetId: asset.id,
          userId: asset.userId,
          index: pageNumber,
          label: `p. ${pageNumber}`,
          startPage: pageNumber,
          endPage: pageNumber,
          text: "",
          hash: sha1(""),
          status: "pending",
        });
        lastPage = Math.max(lastPage, pageNumber);
      }
      continue;
    }

    const slice = raw.length > maxChars - size ? raw.slice(0, maxChars - size) : raw;
    if (!slice) {
      capped = true;
      break;
    }
    rows.push({
      assetId: asset.id,
      userId: asset.userId,
      index: pageNumber,
      label: `p. ${pageNumber}`,
      startPage: pageNumber,
      endPage: pageNumber,
      text: slice,
      hash: sha1(slice),
      status: "done",
    });
    size += slice.length;
    usable += 1;
    lastPage = Math.max(lastPage, pageNumber);
  }

  if (!usable) {
    console.warn(
      `[llamaparse] asset=${asset.id} code=LLAMA_EMPTY_RESULT pages=${pages.length} fallback=local`,
    );
    await markLlamaFallback(
      db,
      asset.id,
      "LLAMA_EMPTY_RESULT",
      `${pages.length} page(s), no usable text`,
      asset.providerAttempts ?? 0,
    );
    return null;
  }

  const pagesTotal = Math.max(pages.length, lastPage);
  const truncated = capped || failed > 0 || size >= maxChars;
  const compat = rows
    .filter((row) => row.status === "done" && row.text)
    .map((row) => `## ${row.label}\n\n${row.text}`)
    .join("\n\n")
    .slice(0, MAX_TEXT_CHARS)
    .trim();

  await db.$transaction(async (tx) => {
    await tx.sourceChunk.deleteMany({ where: { assetId: asset.id } });
    await tx.sourceChunk.create({
      data: {
        assetId: asset.id,
        userId: asset.userId,
        index: -1,
        text: "",
        hash: sha1(JSON.stringify({ jobId: result.jobId, pagesTotal, failed })),
        status: "done",
        digest: {
          llamaparse: {
            jobId: result.jobId,
            tier: llamaParse.tier,
            version: llamaParse.version,
            credits: result.credits ?? null,
            pagesTotal,
            pagesFailed: failed,
          },
        },
      },
    });
    if (rows.length) await tx.sourceChunk.createMany({ data: rows });
    await tx.asset.update({
      where: { id: asset.id },
      data: {
        extractState: "done",
        extractedText: compat || null,
        pagesDone: lastPage,
        pagesTotal,
        nextPage: Math.min(lastPage + 1, cap + 1),
        truncated,
        ocrPages: 0,
        extractErrorCode: null,
        providerStatus: "COMPLETED",
        providerCredits: result.credits ?? asset.providerCredits ?? null,
        providerPagesFailed: failed,
        providerError: null,
      },
    });
  });

  let ocr = { ocrPages: 0, blankPages: 0, unrecoveredPages: 0, skippedPages: 0 };
  if (format === "pdf") {
    ocr = {
      ocrPages: 0,
      blankPages: 0,
      unrecoveredPages: 0,
      skippedPages: 0,
      ...(await recoverUnreadablePages({
        asset: { ...asset, ocrPages: 0 },
        bytes,
        deadline,
        ocrPagesDone: 0,
        deps,
      })),
    };
    if (ocr.ocrPages) {
      await db.asset
        .update({ where: { id: asset.id }, data: { ocrPages: ocr.ocrPages } })
        .catch(() => {});
    }
    if (ocr.skippedPages > 0) {
      await db.asset
        .update({ where: { id: asset.id }, data: { truncated: true } })
        .catch(() => {});
    }
  }

  console.log(
    `[extract] stage=llamaparse asset=${asset.id} format=${format} pages=${rows.length} usable=${usable} failed=${failed} credits=${result.credits ?? "-"} ocr=${ocr.ocrPages} blank=${ocr.blankPages} skipped=${ocr.skippedPages} state=done truncated=${truncated || ocr.skippedPages > 0}`,
  );
  return {
    state: "done",
    pagesDone: lastPage,
    pagesTotal,
    ocrPages: ocr.ocrPages,
    blankPages: ocr.blankPages,
    unrecoveredPages: ocr.unrecoveredPages,
    skippedPages: ocr.skippedPages,
    truncated: truncated || ocr.skippedPages > 0,
    llamaparse: true,
  };
}

/**
 * Native read attempt. Returns the same outcome shape as extractIntoChunks when
 * the model read the document, or null when the caller should run the local
 * page-wise extractor. Persistence is skipped on any failure: an upload must
 * never die because the model or its quota did.
 *
 * Callers only reach this for files the local extractor cannot read (images,
 * and PDFs whose every page lacks a usable text layer), so a successful read
 * never erases text the local extractor already recovered.
 */
async function tryNativeRead(asset, bytes, format, deadline, injectedDeps = {}) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const isEnabled = typeof deps.nativeReadEnabled === "function"
    ? deps.nativeReadEnabled()
    : Boolean(deps.nativeReadEnabled);
  const isEligible = typeof deps.nativeReadEligible === "function"
    ? deps.nativeReadEligible(format)
    : Boolean(deps.nativeReadEligible);
  if (!isEnabled || !isEligible) return null;

  // The read is one request, but a slow 60-page document can outlive a pass
  // that is nearly out of budget. Keep enough of it for the request, otherwise
  // hand the file to the resumable extractor instead of timing out mid-read.
  const remaining = deadline ? deadline - Date.now() : documentRead.timeoutMs;
  if (remaining < NATIVE_MIN_BUDGET_MS) {
    warn("NATIVE_READ_SKIPPED", `asset ${asset.id} code=BUDGET remaining=${remaining}ms`);
    return null;
  }
  const timeoutMs = Math.min(documentRead.timeoutMs, remaining);

  let result;
  try {
    result = await deps.readDocumentNatively({ bytes, format, timeoutMs });
  } catch (error) {
    warn("NATIVE_READ", `asset ${asset.id}: ${error?.message ?? error}`);
    return null;
  }
  if (!result?.ok) {
    if (result?.code && result.code !== "DISABLED") {
      warn(
        "NATIVE_READ_SKIPPED",
        `asset ${asset.id} code=${result.code}${result.pageCount ? ` pages=${result.pageCount}` : ""}`,
      );
    }
    return null;
  }

  const compat = result.pages
    .map((page) => (page.label ? `## ${page.label}\n\n${page.text}` : page.text))
    .join("\n\n");
  const truncated = compat.length > MAX_TEXT_CHARS;
  const rows = result.pages.map((page) => ({
    assetId: asset.id,
    userId: asset.userId,
    index: page.page,
    label: page.label,
    startPage: page.page,
    endPage: page.page,
    text: page.text,
    hash: sha1(page.text),
    status: "done",
  }));

  try {
    await deps.db.$transaction(async (tx) => {
      await tx.sourceChunk.deleteMany({ where: { assetId: asset.id } });
      // Bookkeeping row: a page-less hint row the structure stage ignores when
      // it has no `headings` (native reads are already page-aligned).
      if (result.digest) {
        await tx.sourceChunk.create({
          data: {
            assetId: asset.id,
            userId: asset.userId,
            index: -1,
            text: "",
            hash: sha1(JSON.stringify(result.digest)),
            status: "done",
            digest: {
              nativeRead: {
                title: result.title,
                language: result.language,
                topics: result.digest.topics ?? [],
              },
            },
          },
        });
      }
      await tx.sourceChunk.createMany({ data: rows });
      await tx.asset.update({
        where: { id: asset.id },
        data: {
          extractState: "done",
          extractedText: compat.slice(0, MAX_TEXT_CHARS).trim() || null,
          pagesDone: result.pageCount,
          pagesTotal: result.pageCount,
          nextPage: result.pageCount + 1,
          truncated,
          ocrPages: 0,
          extractErrorCode: null,
        },
      });
    });
  } catch (error) {
    warn("NATIVE_READ_PERSIST", `asset ${asset.id}: ${error?.message ?? error}`);
    return null;
  }

  console.log(
    `[extract] stage=native_read asset=${asset.id} pages=${result.pageCount} aligned=${result.aligned} model=${result.model} ms=${result.ms} chars=${compat.length}`,
  );
  return {
    state: "done",
    pagesDone: result.pageCount,
    pagesTotal: result.pageCount,
    ocrPages: 0,
    truncated,
    native: true,
  };
}

/**
 * DOCX/PPTX: Gemini cannot open OOXML, so the text stays with the local
 * extractor — but the pictures inside the file (slide screenshots, pasted
 * scans, figures, charts) are readable. Each picture's transcription is merged
 * into the slide/section it belongs to, which is what makes an image-only deck
 * produce a source instead of "unreadable".
 *
 * Returns the same `{ segments, pageCount, truncated, headings }` shape as
 * extractDocument, or the input unchanged when there is nothing to add.
 */
export async function withEmbeddedVisuals(bytes, format, extracted, deadline, injectedDeps = {}) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const isEnabled = typeof deps.nativeReadEnabled === "function"
    ? deps.nativeReadEnabled()
    : Boolean(deps.nativeReadEnabled);
  const isBlocked = typeof deps.nativeReadBlocked === "function"
    ? deps.nativeReadBlocked()
    : Boolean(deps.nativeReadBlocked);
  if (!isEnabled || !documentRead.embeddedImages) return extracted;
  if (isBlocked) return extracted;

  const remaining = deadline ? deadline - Date.now() : documentRead.timeoutMs;
  if (remaining < NATIVE_MIN_BUDGET_MS) return extracted;

  const images = await deps.extractEmbeddedImages(bytes, format, {
    minBytes: documentRead.minImageBytes,
    limit: documentRead.maxEmbeddedImages,
  });
  if (!images.length) return extracted;

  const visuals = await readEmbeddedVisuals({
    images,
    timeoutMs: Math.min(documentRead.timeoutMs, remaining),
  });
  if (!visuals.ok) {
    warn(
      "NATIVE_IMAGES_SKIPPED",
      `format=${format} code=${visuals.code} images=${images.length}`,
    );
    return extracted;
  }

  const merged = (extracted?.segments ?? []).map((segment) => ({ ...segment }));
  const bySlide = new Map();
  const loose = [];
  for (const image of images) {
    const text = visuals.text.get(image.id);
    if (!text) continue;
    if (format === "pptx" && image.page) {
      const list = bySlide.get(image.page) ?? [];
      list.push(text);
      bySlide.set(image.page, list);
    } else {
      loose.push(text);
    }
  }

  for (const [page, texts] of bySlide) {
    const block = texts.join("\n\n");
    const segment = merged.find((entry) => entry.index === page);
    if (segment) {
      segment.text = [segment.text, block].filter(Boolean).join("\n\n");
    } else {
      merged.push({ index: page, label: `Slide ${page}`, text: block });
    }
  }
  if (loose.length) {
    const block = `[Figures]\n\n${loose.join("\n\n")}`;
    // DOCX has no page structure: figures go at the end of the document.
    if (merged.length) merged[0].text = [merged[0].text, block].filter(Boolean).join("\n\n");
    else merged.push({ index: 1, label: null, text: block });
  }
  if (!merged.length) return extracted;

  merged.sort((a, b) => a.index - b.index);
  const segments = merged.map((segment) => ({
    ...segment,
    text: String(segment.text ?? "").trim(),
  }));
  const pageCount = Math.max(
    extracted?.pageCount ?? 0,
    segments[segments.length - 1]?.index ?? 0,
    segments.length,
  );
  console.log(
    `[extract] stage=native_images format=${format} images=${images.length} read=${visuals.text.size} calls=${visuals.calls} model=${visuals.model} ms=${visuals.ms}`,
  );
  return {
    segments,
    pageCount,
    truncated: extracted?.truncated ?? false,
    headings: extracted?.headings ?? [],
  };
}

async function extractIntoChunks(asset, bytes, format, deadline, injectedDeps = {}, localPdf = null) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const db = deps.db;
  if (format !== "pdf" && format !== "docx" && format !== "pptx" && format !== "txt" && format !== "md") {
    await failAsset(db, asset.id, "UNREADABLE_FILE");
    return { state: "failed", errorCode: "UNREADABLE_FILE" };
  }

  // ---- 1. Produce the page list once per format --------------------------
  let segments;
  let headings = [];
  let pagesTotal = 0;
  if (format === "pdf") {
    // The pass already parsed the file for the local-first decision; reuse it
    // instead of paying a second parse of the same bytes.
    const result = localPdf?.ok
      ? localPdf
      : await readLocalPdfPages(asset, bytes, deps);
    if (!result?.ok) {
      await failAsset(db, asset.id, "UNREADABLE_FILE");
      return { state: "failed", errorCode: "UNREADABLE_FILE" };
    }
    segments = result.segments;
    pagesTotal = result.pagesTotal || segments.length;
  } else {
    const extracted = await deps.extractDocument(bytes, format, "document");
    // DOCX/PPTX pictures are readable even when Gemini cannot open the file
    // itself; this is also the only way a screenshot-only deck has any content.
    // Only on the first pass: a resumed pass already merged them, and reading
    // every picture again would spend quota for nothing.
    const firstPass = (asset.nextPage ?? 1) <= 1 && (asset.pagesDone ?? 0) === 0;
    const result =
      (format === "docx" || format === "pptx") && firstPass
        ? await withEmbeddedVisuals(bytes, format, extracted, deadline, deps)
        : extracted;
    if (!result) {
      await failAsset(db, asset.id, "UNREADABLE_FILE");
      return { state: "failed", errorCode: "UNREADABLE_FILE" };
    }
    // Any shape that is not an array becomes a validated-but-empty document:
    // normalization below fails it honestly (EMPTY_DOCUMENT) instead of a
    // TypeError escaping the pass.
    segments = Array.isArray(result.segments) ? result.segments : [];
    headings = result.headings ?? [];
    pagesTotal = result.pageCount || segments.length || 1;
  }

  // ---- 1b. One normalization pass over every extractor's output -----------
  // The dedicated layer (lib/normalization.js) validates the payload shape,
  // cleans whitespace, strips running headers/footers and carries the segment
  // fields downstream stages consume (`usable` gates the PDF OCR fallback,
  // `title` carries slide headings). Two pipeline-specific behaviors:
  //   - empty pages survive (`keepEmptySegments`) so a page waiting for the
  //     model fallback still gets its row with a true page number;
  //   - a document with no readable text is a permanent EMPTY_DOCUMENT
  //     failure — except a scanned PDF, which is exactly what the fallback
  //     sub-pass below recovers, so it is allowed through
  //     (`allowEmptyDocument`). The layer's own char cap stays off: this
  //     pipeline's caps (MAX_PAGES / MAX_SOURCE_CHARS / pass deadline) are
  //     the authoritative limits and record honest skip notices.
  try {
    const normalized = normalizeDocument(
      { segments },
      {
        keepEmptySegments: true,
        allowEmptyDocument: format === "pdf",
        maxChars: Number.POSITIVE_INFINITY,
      },
    );
    segments = normalized.segments;
  } catch (error) {
    if (!(error instanceof ExtractionValidationError)) throw error;
    await failAsset(db, asset.id, error.code ?? "EMPTY_DOCUMENT");
    return { state: "failed", errorCode: error.code ?? "EMPTY_DOCUMENT" };
  }

  // ---- 2. Persist pages from asset.nextPage, caps and budget respected ---
  const cap = longDoc.maxPages;
  const maxChars = longDoc.maxSourceChars;
  const existing = await db.sourceChunk.findMany({
    where: { assetId: asset.id },
    select: { index: true, sectionId: true },
  });
  const haveRows = new Set(existing.map((row) => row.index));
  const [{ size: priorSize } = { size: 0 }] = await db.$queryRaw`
    SELECT COALESCE(SUM(LENGTH("text")), 0)::int AS size FROM "source_chunks" WHERE "assetId" = ${asset.id}
  `;

  let size = priorSize ?? 0;
  let pagesStored = 0;
  let cappedByLimit = false;
  let stoppedByBudget = false;
  // Pages whose local text was unusable and which are left for the model
  // fallback below. They still get a row now so page numbers stay true and a
  // fallback failure can never lose the little the text layer did have.
  let needsFallback = 0;
  // Points where a cap stopped mid-document, for user-facing notices.
  let rows = [];
  const storedPagesFlush = async () => {
    if (!rows.length) return;
    await db.sourceChunk.createMany({ data: rows });
    await db.asset.update({
      where: { id: asset.id },
      data: { pagesDone: pagesStored, nextPage: pagesStored + 1 },
    });
    rows = [];
  };

  for (const segment of segments) {
    const page = segment.index;
    if (page > cap) {
      cappedByLimit = true;
      break;
    }
    if (page < (asset.nextPage || 1) || haveRows.has(page)) continue;
    if (size >= maxChars) {
      cappedByLimit = true;
      break;
    }
    const raw = String(segment.text ?? "").trim();
    // PDF pages were classified when the file was parsed: local text that
    // reads as words is kept as-is (that is the whole point of local-first),
    // and only unusable pages are queued for the model.
    const needsModel = format === "pdf" ? segment.usable === false : false;
    if (needsModel) needsFallback += 1;
    if (!raw && format === "pdf") {
      // Blank/scanned page placeholder: page numbers must stay true even for
      // pages with no text layer. The fallback sub-pass fills them in.
      if (!haveRows.has(page)) {
        rows.push({
          assetId: asset.id,
          userId: asset.userId,
          index: page,
          label: segment.label ?? null,
          startPage: page,
          endPage: page,
          text: "",
          hash: sha1(""),
          status: "pending",
        });
        pagesStored = page;
      }
      continue;
    }
    const slice = raw.length > maxChars - size ? raw.slice(0, maxChars - size) : raw;
    if (slice) {
      // Slide titles are stripped from the body text by the PPTX extractor;
      // persist them as part of the stored text so content is never lost.
      const withTitle =
        segment.title && !slice.startsWith(segment.title)
          ? `${segment.title}\n\n${slice}`
          : slice;
      rows.push({
        assetId: asset.id,
        userId: asset.userId,
        index: page,
        label: segment.label ?? null,
        startPage: page,
        endPage: page,
        text: withTitle,
        hash: sha1(withTitle),
        // A usable page of local text is finished work: marking it `done`
        // keeps a resumed pass (and the fallback sub-pass) from touching it.
        status: format === "pdf" && !needsModel ? "done" : "pending",
      });
      size += withTitle.length;
      pagesStored = page;
    }
    if (rows.length >= 50) await storedPagesFlush();
    if (Date.now() > deadline) {
      stoppedByBudget = true;
      break;
    }
  }
  await storedPagesFlush();

  // ---- 3. DOCX heading hints ride on a bookkeeping row (index -1) --------
  if (headings.length && !haveRows.has(-1)) {
    await db.sourceChunk
      .create({
        data: {
          assetId: asset.id,
          userId: asset.userId,
          index: -1,
          text: "",
          hash: sha1(JSON.stringify(headings)),
          status: "done",
          digest: { headings },
        },
      })
      .catch(() => {});
  }

  // ---- 4. Model fallback for pages with no usable local text -------------
  const ocrResult = format === "pdf"
    ? await recoverUnreadablePages({
        asset,
        bytes,
        deadline,
        ocrPagesDone: asset.ocrPages,
        deps,
      })
    : { ocrPages: 0, blankPages: 0, unrecoveredPages: 0, skippedPages: 0 };

  const storedCount = await db.sourceChunk.count({
    where: { assetId: asset.id, index: { gt: 0 } },
  });
  // Every page within the cap has a row (blank ones included): the extraction
  // genuinely finished everything the caps allow.
  const handledAll = storedCount >= Math.min(pagesTotal, cap) && !stoppedByBudget;
  const finalState = handledAll || cappedByLimit ? "done" : "partial";
  // Pages the OCR cap could not reach are content the student is told about.
  const truncated = cappedByLimit || stoppedByBudget || ocrResult.skippedPages > 0 || asset.truncated;

  // Compat: maintain the flat extracted-text column for legacy readers, with
  // the same 100k cap extract.js always applied.
  if (!asset.extractedText) {
    const compatRows = await db.sourceChunk.findMany({
      where: { assetId: asset.id, index: { gt: 0 } },
      orderBy: { index: "asc" },
      select: { text: true },
    });
    const compat = compatRows.map((row) => row.text).join("\n\n").slice(0, MAX_TEXT_CHARS).trim();
    if (compat) {
      await db.asset.update({ where: { id: asset.id }, data: { extractedText: compat } });
    }
  }

  await db.asset.update({
    where: { id: asset.id },
    data: {
      extractState: finalState,
      // A pass that only recovered fallback pages (or found every page already
      // stored) must not push the recorded progress backwards.
      pagesDone: pagesStored || (asset.pagesDone ?? 0),
      pagesTotal,
      nextPage: pagesStored ? Math.min(pagesStored + 1, cap + 1) : asset.nextPage ?? 1,
      truncated,
      extractErrorCode: null,
    },
  });

  return {
    state: finalState,
    pagesDone: pagesStored,
    pagesTotal,
    ocrPages: (asset.ocrPages || 0) + ocrResult.ocrPages,
    blankPages: ocrResult.blankPages,
    unrecoveredPages: ocrResult.unrecoveredPages,
    skippedPages: ocrResult.skippedPages,
    fallbackPages: needsFallback,
    truncated,
  };
}

/**
 * Model fallback for pages whose local text layer was unusable (a scan inside
 * an otherwise typed PDF, a broken font map, a page that is only a picture).
 *
 * Candidates come from the stored rows, so a resumed pass only ever looks at
 * pages that still need work, and a page whose local text was kept `done` is
 * never re-read. Each candidate is rendered locally first: a page with nothing
 * on it is blank, not unreadable, and costs no model call.
 *
 * Nothing here is destructive — a batch that fails leaves its rows exactly as
 * they were, so the next pass retries them and the local text survives.
 */
async function recoverUnreadablePages({ asset, bytes, deadline, ocrPagesDone, deps: injectedDeps = {} }) {
  const deps = { ...extractionDeps, ...injectedDeps };
  const db = deps.db;
  const remaining = longDoc.ocrMaxPages - (ocrPagesDone || 0);
  if (remaining <= 0) return { ocrPages: 0, blankPages: 0, unrecoveredPages: 0 };

  const pendingRows = await db.sourceChunk.findMany({
    where: { assetId: asset.id, status: "pending" },
    orderBy: { index: "asc" },
    select: { index: true, text: true },
  });
  const candidates = pendingRows.filter(
    (row) => !classifyPageText(row.text, { minChars: longDoc.ocrMinChars }).usable,
  );
  if (!candidates.length) return { ocrPages: 0, blankPages: 0, unrecoveredPages: 0 };

  const started = Date.now();
  let processed = 0;
  let blankPages = 0;
  let unrecoveredPages = 0;
  // Pages the file-level OCR cap did not let us touch: they stay pending and
  // the asset is flagged truncated instead of silently losing content.
  const touched = new Set();
  for (let start = 0; start < candidates.length && processed < remaining; start += longDoc.ocrBatchPages) {
    if (Date.now() > deadline) break;
    const slice = candidates.slice(start, start + Math.min(longDoc.ocrBatchPages, remaining - processed));
    const pages = [];
    for (const row of slice) {
      const image = await deps.renderPdfPage(bytes, row.index, OCR_PAGE_SCALE);
      // A page that cannot be rendered stays pending: the local text (if any)
      // is untouched and a later pass can try again.
      if (!image) continue;
      if (await deps.isRenderedPageBlank(image)) {
        // Blank page: there is nothing to read, so nothing to spend on.
        blankPages += 1;
        touched.add(row.index);
        continue;
      }
      pages.push({ index: row.index, image, rowText: String(row.text ?? "") });
    }
    if (!pages.length) continue;

    let batchTexts = null;
    try {
      const batchResult = await deps.geminiOcrBatch({ pages });
      if (batchResult.every((entry) => entry?.text !== null)) batchTexts = batchResult;
    } catch (error) {
      warn("OCR_BATCH", `asset ${asset.id}: ${error?.message ?? error}`);
    }

    for (const [slot, page] of pages.entries()) {
      let text = batchTexts?.[slot]?.text ?? null;
      // Did the model answer (possibly with nothing readable) or fail?
      let readable = text != null;
      if (text == null) {
        try {
          const single = await deps.geminiImageText({ bytes: page.image, mimeType: "image/png" });
          text = single?.text ?? null;
          readable = text != null;
        } catch (error) {
          warn("OCR_SINGLE", `asset ${asset.id} page ${page.index}: ${error?.message ?? error}`);
        }
      }
      processed += 1;
      touched.add(page.index);
      const usable = String(text ?? "").trim();
      if (!usable && !readable) {
        // The provider never answered: a transient failure must not be written
        // onto the row — the row is left exactly as it was and a later pass
        // retries it, still bounded by the file's ocrMaxPages budget. Only an
        // answered-but-empty page below settles as failed.
        continue;
      }
      if (!usable) unrecoveredPages += 1;
      // Never write OCR "nothing" over text the local layer did have: a failed
      // fallback keeps whatever the page had before this attempt.
      const stored = usable || String(page.rowText ?? "");
      await db.sourceChunk.update({
        where: { assetId_index: { assetId: asset.id, index: page.index } },
        data: {
          text: stored,
          hash: sha1(stored),
          status: usable ? "done" : "failed",
          errorCode: usable ? null : "OCR_FAILED",
        },
      });
    }
    await db.asset
      .update({ where: { id: asset.id }, data: { ocrPages: (ocrPagesDone || 0) + processed } })
      .catch(() => {});
  }
  const skippedPages = candidates.filter((row) => !touched.has(row.index)).length;
  console.log(
    `[extract] stage=pdf_fallback asset=${asset.id} candidates=${candidates.length} rendered=${processed} blank=${blankPages} skipped=${skippedPages} unrecovered=${unrecoveredPages} ms=${Date.now() - started}`,
  );
  return { ocrPages: processed, blankPages, unrecoveredPages, skippedPages };
}
