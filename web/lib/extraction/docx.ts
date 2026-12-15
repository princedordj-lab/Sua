/**
 * DOCX → text in the browser (Create → Upload → review).
 *
 * Mammoth converts Word's OOXML into semantic HTML — real headings, lists,
 * tables and emphasis — which `html-to-markdown` turns into the Markdown subset
 * Sua renders. That is the same shape the server's dedicated DOCX parser
 * produces, so the reviewed source and an unreviewed upload generate from
 * comparable text.
 *
 * Known limitation, identical to the server's local engine: pictures inside the
 * document are not read here. The review step says so rather than silently
 * dropping a figure-only page.
 */

import { htmlToMarkdown } from "./html-to-markdown";
import { APPROVED_SOURCE_MAX_CHARS } from "./limits";
import { normalizeExtractedText } from "./normalize";
import type { ExtractionResult } from "./types";

type MammothModule = typeof import("mammoth");

let mammothModule: Promise<MammothModule> | null = null;

async function loadMammoth(): Promise<MammothModule> {
  if (!mammothModule) {
    mammothModule = import("mammoth").then((module) => {
      // CJS package: the API hangs off `default` once bundled.
      const resolved = (module as unknown as { default?: MammothModule }).default ?? module;
      return resolved;
    });
    mammothModule.catch(() => {
      mammothModule = null;
    });
  }
  return mammothModule;
}

/** Mammoth's style warnings, reduced to the ones a student can act on. */
function readableWarnings(messages: { type: string; message: string }[]): string[] {
  const warnings = messages
    .filter((message) => message.type === "warning" || message.type === "error")
    .map((message) => message.message.trim())
    .filter(Boolean);
  // Deduplicate: one unsupported style is usually reported per paragraph.
  return [...new Set(warnings)].slice(0, 5);
}

export async function extractDocx(file: File): Promise<ExtractionResult> {
  try {
    const mammoth = await loadMammoth();
    const arrayBuffer = await file.arrayBuffer();
    const result = await mammoth.convertToHtml({ arrayBuffer });
    const html = String(result.value ?? "");
    const markdown = htmlToMarkdown(html);
    const text = normalizeExtractedText(markdown);

    if (!text.replace(/\s+/g, "").length) {
      return {
        status: "needs-server",
        reason: "empty",
        message:
          "This document has no readable text — it may be only images. It goes through Sua's uploader instead.",
      };
    }
    if (text.length > APPROVED_SOURCE_MAX_CHARS) {
      return {
        status: "needs-server",
        reason: "too-large",
        message:
          "This document has more text than Sua can review on screen. It goes through Sua's uploader instead.",
      };
    }

    const warnings = readableWarnings(result.messages ?? []);
    warnings.push(
      "Pictures inside the document are not read here. Upload the file instead if the figures matter.",
    );

    return {
      status: "ok",
      extraction: {
        format: "docx",
        // No page markers: a .docx has no page geometry, only a flow of blocks,
        // and inventing page it did not have would be a lie the writer repeats.
        segments: [{ index: 1, label: null, text, sparse: false }],
        text,
        chars: text.length,
        pageCount: 1,
        sparsePages: [],
        warnings,
      },
    };
  } catch (error) {
    console.warn("[extraction] docx failed", error);
    return {
      status: "needs-server",
      reason: "failed",
      message:
        "Sua could not read this document here. It goes through Sua's uploader instead.",
    };
  }
}
