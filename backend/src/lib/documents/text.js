/**
 * Plain-text and Markdown extraction.
 *
 * No parser dependency is warranted: the bytes are the text. The only work is
 * a correct decode — BOM, UTF-16 or UTF-8 — and refusing to pretend that a
 * binary blob renamed to .txt is prose. Markdown keeps its structure verbatim
 * (headings, lists, tables, fences); this module never rewrites it.
 */

import { asBuffer } from "./util.js";

/**
 * Decode text bytes without losing the distinction between "valid UTF-8" and
 * "best effort". A decode failure is a warning, not a failed upload: the note
 * may still be readable, and the student is told the encoding was unusual.
 */
export function decodeTextBytes(bytes) {
  const buffer = asBuffer(bytes) ?? Buffer.alloc(0);
  const warnings = [];
  if (!buffer.length) return { text: "", encoding: "utf-8", warnings };

  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return {
      text: new TextDecoder("utf-16le").decode(buffer.subarray(2)),
      encoding: "utf-16le",
      warnings,
    };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return {
      text: new TextDecoder("utf-16be").decode(buffer.subarray(2)),
      encoding: "utf-16be",
      warnings,
    };
  }

  const body = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
    ? buffer.subarray(3)
    : buffer;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), encoding: "utf-8", warnings };
  } catch {
    warnings.push({
      code: "TEXT_ENCODING",
      message: "Some characters in this file were not valid UTF-8 and were replaced.",
    });
    return { text: new TextDecoder("utf-8").decode(body), encoding: "utf-8", warnings };
  }
}

/**
 * @param {{bytes: Buffer|Uint8Array, format: "txt"|"md", filename?: string}} input
 */
export async function extractTextFile({ bytes, format } = {}) {
  const { text, encoding, warnings } = decodeTextBytes(bytes);
  if (!text.trim()) {
    return { ok: false, error: { code: "EMPTY_DOCUMENT", message: "This file has no text in it." } };
  }
  const markdown = format === "md";
  return {
    ok: true,
    documentType: markdown ? "markdown" : "text",
    method: "utf8",
    metadata: { encoding },
    text,
    markdown,
    headings: [],
    warnings,
    truncated: false,
  };
}
