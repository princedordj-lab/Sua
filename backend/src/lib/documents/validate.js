/**
 * Server-side validation for uploaded documents.
 *
 * Client-side checks only improve the message; this module is the boundary that
 * decides whether a file is allowed to reach a parser. It checks, in order:
 * format allowlist, size, emptiness, magic bytes (PDF / OOXML), OOXML package
 * identity, text decodability, and ZIP expansion bounds (entry count, declared
 * uncompressed size, compression ratio).
 *
 * It never throws and never logs file content.
 */

import JSZip from "jszip";
import { docExtraction } from "../../config/extraction.js";
import { asBuffer } from "./util.js";

export const DOCUMENT_FORMATS = ["pdf", "docx", "pptx", "txt", "md", "csv"];
// Legacy binary PowerPoint is accepted by the upload allowlist so the student
// gets an honest "re-export as .pptx" message instead of a silent failure.
export const LEGACY_FORMATS = ["ppt"];

export const MIME_BY_FORMAT = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
};

const DOCUMENT_TYPES = {
  pdf: "pdf",
  docx: "word",
  pptx: "presentation",
  txt: "text",
  md: "markdown",
  csv: "spreadsheet",
};

const OOXML_MARKERS = {
  docx: ["word/document.xml"],
  pptx: ["ppt/presentation.xml"],
};

export function normalizeFormat(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/^\./, "");
}

export function formatFromFilename(filename) {
  const name = String(filename ?? "");
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? normalizeFormat(name.slice(dot + 1)) : "";
}

export function mimeForFormat(format) {
  return MIME_BY_FORMAT[normalizeFormat(format)] ?? "application/octet-stream";
}

export function documentTypeFor(format) {
  return DOCUMENT_TYPES[normalizeFormat(format)] ?? "document";
}

export function isDocumentFormat(format) {
  return DOCUMENT_FORMATS.includes(normalizeFormat(format));
}

/** Failure shape: one machine code, one student-safe sentence, warnings kept. */
function fail(code, message, warnings = [], extra = {}) {
  return { ok: false, error: { code, message }, warnings, ...extra };
}

/** `%PDF-` may be preceded by junk bytes in the wild; scan the first KiB. */
function looksLikePdf(buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, 1024));
  return head.indexOf(Buffer.from("%PDF-", "latin1")) >= 0;
}

/** ZIP local-file header, empty archive, or spanned marker. */
function looksLikeZip(buffer) {
  if (buffer.length < 4) return false;
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false;
  return (
    (buffer[2] === 0x03 && buffer[3] === 0x04) ||
    (buffer[2] === 0x05 && buffer[3] === 0x06) ||
    (buffer[2] === 0x07 && buffer[3] === 0x08)
  );
}

/** OLE compound file (legacy .doc/.ppt/.xls). */
function looksLikeOle(buffer) {
  return (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  );
}

function decodeHint(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return "utf-16le";
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return "utf-16be";
  return "utf-8";
}

/**
 * Text formats have no magic number, but a document renamed to .txt must not
 * be parsed as prose. NUL bytes and an implausible control-character share mean
 * "this is binary", and an OLE/ZIP header means the extension is simply wrong.
 */
function looksBinaryText(buffer) {
  if (decodeHint(buffer) !== "utf-8") return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control += 1;
  }
  return sample.length > 0 && control / sample.length > 0.05;
}

/**
 * Read the ZIP central directory without inflating anything, then apply the
 * expansion guards. JSZip stores the declared uncompressed size on each entry
 * (`_data.uncompressedSize`); when a producer omits it the per-part cap in the
 * extractors still applies.
 */
function inspectZipExpansion(zip, compressedBytes) {
  let entries = 0;
  let uncompressed = 0;
  let unknownSizes = 0;
  for (const file of Object.values(zip.files ?? {})) {
    if (!file || file.dir) continue;
    entries += 1;
    const size = Number(file?._data?.uncompressedSize);
    if (Number.isFinite(size) && size >= 0) uncompressed += size;
    else unknownSizes += 1;
  }

  if (entries > docExtraction.maxZipEntries) {
    return {
      ok: false,
      code: "ARCHIVE_TOO_LARGE",
      message: "This file contains too many embedded parts to process.",
      entries,
    };
  }
  if (uncompressed > docExtraction.maxZipUncompressedBytes) {
    return {
      ok: false,
      code: "ARCHIVE_TOO_LARGE",
      message: "This file expands to more content than Sua can process.",
      entries,
      uncompressed,
    };
  }
  const ratio = compressedBytes > 0 ? uncompressed / compressedBytes : 0;
  if (unknownSizes === 0 && ratio > docExtraction.maxZipRatio) {
    return {
      ok: false,
      code: "ARCHIVE_TOO_LARGE",
      message: "This file expands to more content than Sua can process.",
      entries,
      uncompressed,
      ratio,
    };
  }
  return { ok: true, entries, uncompressed };
}

/**
 * Validate one upload before any parser sees it.
 *
 * @param {{bytes: Buffer|Uint8Array, format?: string, filename?: string}} input
 * @returns {Promise<{ok: true, format: string, declaredFormat: string,
 *   documentType: string, mimeType: string, zip: JSZip|null,
 *   warnings: {code: string, message: string}[]}
 *   | {ok: false, error: {code: string, message: string},
 *      warnings: {code: string, message: string}[]}>}
 */
export async function validateDocument({ bytes, format, filename } = {}) {
  const warnings = [];
  const declaredFormat = normalizeFormat(format) || formatFromFilename(filename);
  const buffer = asBuffer(bytes);

  if (!declaredFormat) {
    return fail("UNSUPPORTED_FORMAT", "This file type is not supported.", warnings);
  }
  if (!buffer || buffer.length === 0) {
    return fail("EMPTY_FILE", "This file is empty.", warnings);
  }
  if (buffer.length > docExtraction.maxBytes) {
    return fail("FILE_TOO_LARGE", "This file is larger than the 25 MB limit.", warnings);
  }
  if (LEGACY_FORMATS.includes(declaredFormat)) {
    return fail(
      "UNSUPPORTED_FORMAT",
      "This .ppt file can't be parsed. Save it as .pptx and upload again.",
      warnings,
    );
  }
  if (!DOCUMENT_FORMATS.includes(declaredFormat)) {
    return fail("UNSUPPORTED_FORMAT", "This file type is not supported.", warnings);
  }

  let effectiveFormat = declaredFormat;
  let zip = null;

  if (declaredFormat === "pdf") {
    if (!looksLikePdf(buffer)) {
      return fail("CORRUPT_DOCUMENT", "This file is not a readable PDF.", warnings);
    }
  } else if (declaredFormat === "docx" || declaredFormat === "pptx") {
    if (!looksLikeZip(buffer)) {
      return fail(
        "CORRUPT_DOCUMENT",
        "This Office file is not readable. Save it again from Word or PowerPoint.",
        warnings,
      );
    }
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch {
      return fail("CORRUPT_DOCUMENT", "This Office file is damaged and cannot be opened.", warnings);
    }
    const expansion = inspectZipExpansion(zip, buffer.length);
    if (!expansion.ok) return fail(expansion.code, expansion.message, warnings, expansion);

    const marker = (OOXML_MARKERS[declaredFormat] ?? []).some((part) => Boolean(zip.file(part)));
    if (!marker) {
      const other = declaredFormat === "docx" ? "pptx" : "docx";
      const otherMarker = (OOXML_MARKERS[other] ?? []).some((part) => Boolean(zip.file(part)));
      if (otherMarker) {
        effectiveFormat = other;
        warnings.push({
          code: "FORMAT_MISMATCH",
          message: `The file is a ${other.toUpperCase()} document despite its extension.`,
        });
      } else {
        return fail(
          "CORRUPT_DOCUMENT",
          "This Office file does not contain a readable document.",
          warnings,
        );
      }
    }
  } else if (looksLikePdf(buffer) || looksLikeZip(buffer) || looksLikeOle(buffer)) {
    const detected = looksLikePdf(buffer) ? "PDF" : looksLikeZip(buffer) ? "Office file" : "legacy Office file";
    return fail(
      "CORRUPT_DOCUMENT",
      `This file is not readable text (it looks like a ${detected}).`,
      warnings,
    );
  } else if (looksBinaryText(buffer)) {
    return fail("CORRUPT_DOCUMENT", "This file is not readable text.", warnings);
  }

  return {
    ok: true,
    format: effectiveFormat,
    declaredFormat,
    documentType: documentTypeFor(effectiveFormat),
    mimeType: mimeForFormat(effectiveFormat),
    zip,
    warnings,
  };
}

/**
 * Read one ZIP part with a byte ceiling. Returns null when the part is missing
 * or larger than the cap (the caller records the warning); never throws.
 */
export async function readZipPart(zip, path, { maxBytes = docExtraction.maxXmlPartBytes } = {}) {
  const entry = zip?.file?.(path);
  if (!entry) return null;
  const declared = Number(entry?._data?.uncompressedSize);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  try {
    const bytes = await entry.async("uint8array");
    if (bytes.length > maxBytes) return null;
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return null;
  }
}
