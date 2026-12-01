/**
 * DOCX extraction with mammoth.
 *
 * mammoth reads the OOXML body (not the renderer) and converts it to semantic
 * HTML: real headings, paragraphs, lists, tables, bold/italic, footnotes'
 * text. That HTML is turned into Markdown by lib/documents/html-to-markdown.js,
 * so the note keeps the author's structure instead of one flattened blob.
 *
 * Pictures are dropped by design: this engine extracts text. Embedded visual
 * reading is a model call and belongs to the (opt-in) native-read path, not to
 * a deterministic parser.
 *
 * mammoth is imported lazily: a missing dependency fails this one file honestly
 * instead of breaking every route on import.
 */

import { docExtraction } from "../../config/extraction.js";
import { asBuffer, errorResult, withDeadline } from "./util.js";
import { headingsFromMarkdown, htmlToMarkdown } from "./html-to-markdown.js";

// mammoth repeats the same unrecognised-style warning for every paragraph.
// Keep the distinct sentences, drop the noise.
const MAX_WARNINGS = 12;

function collectWarnings(messages) {
  const seen = new Set();
  const warnings = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = String(message?.message ?? "").trim();
    if (!text) continue;
    // "An unrecognised element was ignored: w:something" is expected for
    // tracked changes, SmartArt and text boxes; it is not actionable.
    if (/^An unrecognised element was ignored/i.test(text)) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (warnings.length < MAX_WARNINGS) {
      warnings.push({
        code: message?.type === "error" ? "DOCX_ELEMENT_SKIPPED" : "DOCX_WARNING",
        message: text.slice(0, 240),
      });
    }
  }
  return warnings;
}

/**
 * @param {{bytes: Buffer|Uint8Array, deadline?: number}} input
 * @returns {Promise<object>} the common extraction contract (`ok`, `text`,
 *   `markdown`, `headings`, `warnings`, `truncated`) — never throws.
 */
export async function extractDocx({ bytes, deadline } = {}) {
  const started = Date.now();
  const buffer = asBuffer(bytes);
  if (!buffer?.length) {
    return errorResult("EMPTY_FILE", "This file is empty.");
  }

  let mammoth;
  try {
    const module = await import("mammoth");
    mammoth = module.default ?? module;
  } catch (error) {
    return errorResult(
      "EXTRACT_UNAVAILABLE",
      "Word documents cannot be read on this server right now.",
      { detail: String(error?.message ?? error).slice(0, 200) },
    );
  }

  const timeoutMs = deadline
    ? Math.max(1_000, Math.min(docExtraction.parseTimeoutMs, deadline - Date.now()))
    : docExtraction.parseTimeoutMs;

  let result;
  try {
    result = await withDeadline(
      mammoth.convertToHtml(
        { buffer },
        {
          // Images are intentionally discarded; the note is text.
          convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
          ignoreEmptyParagraphs: true,
        },
      ),
      timeoutMs,
      "Word document parsing exceeded its time budget",
    );
  } catch (error) {
    return errorResult(
      "CORRUPT_DOCX",
      "This Word document is damaged or password-protected and could not be opened.",
      { detail: String(error?.message ?? error).slice(0, 200) },
    );
  }

  const html = String(result?.value ?? "");
  const warnings = collectWarnings(result?.messages);
  const markdown = htmlToMarkdown(html);

  if (!markdown.trim()) {
    return {
      ...errorResult(
        "EMPTY_DOCUMENT",
        "This Word document has no readable text in it.",
      ),
      warnings,
    };
  }

  return {
    ok: true,
    documentType: "word",
    method: "mammoth",
    metadata: {},
    text: markdown,
    markdown: true,
    headings: headingsFromMarkdown(markdown),
    warnings,
    truncated: false,
    ms: Date.now() - started,
  };
}
