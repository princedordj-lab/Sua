/**
 * Structural chunking for page-less document formats.
 *
 * PDF and PPTX keep one chunk per page/slide (their structure is the page).
 * DOCX/TXT/MD/CSV have no pages, so this module divides their normalized text at
 * the strongest boundary available — section heading, then paragraph/list/table
 * block, then size — and never splits inside a table row, a fenced code block,
 * a list item or a formula line it can keep whole.
 *
 * The output is what the extraction driver persists: one SourceChunk row per
 * chunk, `index` stable and 1-based, `label` = the section title.
 */

import { docExtraction } from "../../config/extraction.js";

const FENCE = /^\s*(```|~~~)/;
const ATX_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TABLE_LINE = /^\s*\|/;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;

const PLAIN_NUMBERED =
  /^(?:chapter|unit|module|section|part|appendix|lecture|topic|week)\s+(?:\d+|[ivxlcdm]+|[a-z])\b/i;
const PLAIN_DOTTED = /^\d+(?:\.\d+){0,3}[).:]?\s+\S/;
const PLAIN_CAPS = /^[A-Z][A-Z0-9 &'’(),:/-]{5,79}$/;

function isPlainHeading(line) {
  const value = String(line ?? "").trim();
  if (!value || value.length > 80) return false;
  if (PLAIN_NUMBERED.test(value) || PLAIN_DOTTED.test(value)) return !/[.!?]$/.test(value) || PLAIN_NUMBERED.test(value);
  if (PLAIN_CAPS.test(value)) return (value.match(/\p{L}/gu) ?? []).length >= 3;
  return false;
}

function isBlockStart(line, markdown) {
  if (!line.trim()) return true;
  if (FENCE.test(line)) return true;
  if (markdown && ATX_HEADING.test(line)) return true;
  if (markdown && TABLE_LINE.test(line)) return true;
  if (LIST_LINE.test(line)) return true;
  return false;
}

/** Split normalized text into structural blocks. */
export function splitBlocks(text, { markdown = false } = {}) {
  const lines = String(text ?? "").split("\n");
  const blocks = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    if (FENCE.test(line)) {
      const fence = line.trim().slice(0, 3);
      const buffer = [line];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(fence)) {
        buffer.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {
        buffer.push(lines[index]);
        index += 1;
      }
      blocks.push({ kind: "code", text: buffer.join("\n") });
      continue;
    }

    if (markdown) {
      const heading = ATX_HEADING.exec(line);
      if (heading) {
        blocks.push({
          kind: "heading",
          level: heading[1].length,
          title: heading[2].trim(),
          text: line,
        });
        index += 1;
        continue;
      }
    }

    if (markdown && TABLE_LINE.test(line)) {
      const buffer = [];
      while (index < lines.length && TABLE_LINE.test(lines[index])) {
        buffer.push(lines[index]);
        index += 1;
      }
      blocks.push({ kind: "table", text: buffer.join("\n") });
      continue;
    }

    if (LIST_LINE.test(line)) {
      const buffer = [line];
      index += 1;
      while (
        index < lines.length &&
        lines[index].trim() &&
        (LIST_LINE.test(lines[index]) || /^\s{2,}\S/.test(lines[index]))
      ) {
        buffer.push(lines[index]);
        index += 1;
      }
      blocks.push({ kind: "list", text: buffer.join("\n") });
      continue;
    }

    const buffer = [line];
    index += 1;
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines[index], markdown)) {
      buffer.push(lines[index]);
      index += 1;
    }
    blocks.push({ kind: "paragraph", text: buffer.join("\n") });
  }

  if (!markdown) {
    // A standalone short line that reads as a title becomes a section heading.
    for (const block of blocks) {
      if (block.kind !== "paragraph") continue;
      if (!block.text.includes("\n") && isPlainHeading(block.text)) {
        block.kind = "heading";
        block.level = 2;
        block.title = block.text.trim();
      }
    }
  }

  return blocks;
}

/** Split one oversized block at line/word boundaries without losing text. */
function splitOversized(block, hardMaxChars) {
  if (block.text.length <= hardMaxChars) return [block];
  const pieces = [];
  let current = [];
  let size = 0;
  const flush = () => {
    if (!current.length) return;
    pieces.push({ ...block, text: current.join("\n") });
    current = [];
    size = 0;
  };
  for (const line of block.text.split("\n")) {
    if (line.length > hardMaxChars) {
      flush();
      for (let start = 0; start < line.length; start += hardMaxChars) {
        let slice = line.slice(start, start + hardMaxChars);
        if (start + hardMaxChars < line.length) {
          const boundary = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\t"));
          if (boundary > hardMaxChars * 0.6) slice = slice.slice(0, boundary);
        }
        pieces.push({ ...block, text: slice.trim() });
      }
      continue;
    }
    if (size + line.length > hardMaxChars && current.length) flush();
    current.push(line);
    size += line.length + 1;
  }
  flush();
  return pieces.filter((piece) => piece.text.trim());
}

/**
 * Chunk normalized text for persistence.
 *
 * @param {string} text
 * @param {{markdown?: boolean, maxChars?: number, hardMaxChars?: number}} [options]
 * @returns {{index: number, title: string|null, label: string, text: string,
 *   startPage: number, endPage: number}[]}
 */
export function chunkText(text, options = {}) {
  const {
    markdown = false,
    maxChars = docExtraction.chunkChars,
    hardMaxChars = docExtraction.chunkHardMaxChars,
  } = options;

  const blocks = splitBlocks(text, { markdown });
  const chunks = [];
  let current = { title: null, blocks: [], chars: 0 };

  const flush = () => {
    if (!current.blocks.length) return;
    const body = current.blocks.map((block) => block.text).join("\n\n").trim();
    if (!body) {
      current = { title: null, blocks: [], chars: 0 };
      return;
    }
    const index = chunks.length + 1;
    const title = current.title ?? (index === 1 ? null : `Part ${index}`);
    chunks.push({
      index,
      title,
      label: title ?? "Full document",
      text: body,
      startPage: index,
      endPage: index,
    });
    current = { title: null, blocks: [], chars: 0 };
  };

  for (const block of blocks) {
    const sectionStart = block.kind === "heading" && (block.level ?? 1) <= 3;
    if (sectionStart && current.blocks.length) flush();
    if (sectionStart) current.title = block.title ?? null;

    for (const piece of splitOversized(block, hardMaxChars)) {
      if (current.chars + piece.text.length > maxChars && current.blocks.length) {
        const title = current.title;
        flush();
        current.title = title && !sectionStart ? title : current.title;
      }
      current.blocks.push(piece);
      current.chars += piece.text.length + 2;
    }
  }
  flush();

  return chunks;
}

/** Headings the chunker found, for the structure-hint row. */
export function headingsFromBlocks(text, { markdown = false } = {}) {
  return splitBlocks(text, { markdown })
    .filter((block) => block.kind === "heading")
    .map((block) => ({ title: block.title, level: block.level ?? 2 }));
}
