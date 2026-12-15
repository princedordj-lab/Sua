/**
 * TXT / MD → text in the browser (Create → Upload → review).
 *
 * The cheapest path of all: the bytes are the text. No parser, no model call,
 * no upload. The only real work is decoding, and a file that is not readable
 * text at all (a binary renamed to .txt) is handed to the uploader so the
 * student gets the server's validation message rather than mojibake they have
 * to notice themselves.
 */

import { APPROVED_SOURCE_MAX_CHARS } from "./limits";
import { normalizeExtractedText } from "./normalize";
import type { ExtractionResult } from "./types";

const BOM = /^\uFEFF/;

/**
 * windows-1252's 0x80–0x9F block, which is where it differs from latin-1.
 *
 * Written out rather than left to `TextDecoder("windows-1252")` because the
 * runtimes disagree: browsers map 0x92 to a right single quote (U+2019), while
 * Node's ICU decoder hands back the raw C1 code point U+0092. A lecture note
 * exported from an older Word install is full of these, and a control character
 * in the middle of a word is worse than a slightly odd quote — so the table is
 * explicit and the same everywhere.
 */
const CP1252_HIGH = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
  0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];

function decodeWindows1252(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out +=
      byte >= 0x80 && byte <= 0x9f
        ? String.fromCodePoint(CP1252_HIGH[byte - 0x80])
        : String.fromCodePoint(byte);
  }
  return out;
}

/**
 * UTF-8 first with `fatal`, then windows-1252 — the usual encoding of a file
 * exported from an older Windows machine. Anything that fails both is not text.
 */
function decode(bytes: Uint8Array): { text: string; encoding: string } | null {
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      encoding: "utf-8",
    };
  } catch {
    // Not UTF-8: fall through to the legacy encoding.
  }
  try {
    return { text: decodeWindows1252(bytes), encoding: "windows-1252" };
  } catch {
    return null;
  }
}

export async function extractText(file: File, format: "txt" | "md"): Promise<ExtractionResult> {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const decoded = decode(bytes);
    if (!decoded) {
      return {
        status: "needs-server",
        reason: "failed",
        message:
          "Sua could not read this file as text. It goes through Sua's uploader instead.",
      };
    }

    // A NUL byte in the first block is the classic "binary with a .txt name".
    if (bytes.subarray(0, 4096).includes(0)) {
      return {
        status: "needs-server",
        reason: "failed",
        message:
          "This file is not plain text. It goes through Sua's uploader instead.",
      };
    }

    const text = normalizeExtractedText(decoded.text.replace(BOM, ""));
    if (!text.replace(/\s+/g, "").length) {
      return {
        status: "needs-server",
        reason: "empty",
        message: "This file is empty. Add some text first.",
      };
    }
    if (text.length > APPROVED_SOURCE_MAX_CHARS) {
      return {
        status: "needs-server",
        reason: "too-large",
        message:
          "This file has more text than Sua can review on screen. It goes through Sua's uploader instead.",
      };
    }

    const warnings: string[] = [];
    if (decoded.encoding !== "utf-8") {
      warnings.push(
        `This file is not UTF-8; Sua read it as ${decoded.encoding}. Check the odd characters before generating.`,
      );
    }

    return {
      status: "ok",
      extraction: {
        format,
        segments: [{ index: 1, label: null, text, sparse: false }],
        text,
        chars: text.length,
        pageCount: 1,
        sparsePages: [],
        warnings,
      },
    };
  } catch (error) {
    console.warn("[extraction] text failed", error);
    return {
      status: "needs-server",
      reason: "failed",
      message: "Sua could not read this file. It goes through Sua's uploader instead.",
    };
  }
}
