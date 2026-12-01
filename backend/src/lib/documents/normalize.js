/**
 * Dedicated normalization stage for extracted document text.
 *
 * The rules are deliberately conservative: this stage may not summarise,
 * paraphrase or rewrite. It only touches whitespace that is invisible in the
 * rendered document (CRLF, trailing spaces, runs of spaces produced by PDF or
 * Word layout, control bytes, wide Unicode spaces, more than one blank line).
 * Headings, lists, tables, formulas, units and every other character survive.
 *
 * It is separate from lib/normalization.js on purpose: that layer owns
 * segment validation, running header/footer removal and content caps for the
 * whole pipeline. This one is the extractor's own clean-up, applied before
 * chunking so chunk boundaries are computed on the text that is stored.
 */

const WIDE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;
// Keep tab (09) and newline (0A); strip the rest of C0 and DEL. NUL and other
// control bytes are not content a student can study.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const ZERO_WIDTH = /[\u200B\u200C\u200D\uFEFF]/g;
const FENCE = /^\s*(```|~~~)/;

/**
 * True when the line is layout markup whose interior spacing is meaningful:
 * a fenced code line, a Markdown table row, or an indented list continuation.
 * Those keep their spacing; ordinary prose lines get their runs collapsed.
 */
function isStructuralLine(line) {
  if (/^\s*\|/.test(line)) return true;
  if (/^\s*[-*+]\s{2,}/.test(line)) return true;
  if (/^\s{2,}\S/.test(line)) return true;
  return false;
}

/**
 * Normalize one extracted block of text.
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeExtractedText(value) {
  const input = String(value ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(WIDE_SPACES, " ")
    .replace(ZERO_WIDTH, "")
    .replace(CONTROL_CHARS, "");

  let inFence = false;
  const lines = input.split("\n").map((line) => {
    if (FENCE.test(line)) {
      inFence = !inFence;
      return line.replace(/[ \t]+$/, "");
    }
    if (inFence || isStructuralLine(line)) return line.replace(/[ \t]+$/, "");
    // Collapse runs of 2+ spaces/tabs — the classic PDF/Word layout noise —
    // but keep single spaces and the leading indentation that carries list
    // nesting.
    const match = line.match(/^([ \t]*)(.*)$/);
    const indent = match?.[1] ?? "";
    const body = (match?.[2] ?? line).replace(/[ \t]{2,}/g, " ");
    return (indent + body).replace(/[ \t]+$/, "");
  });

  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Normalize a list of `{ text }` blocks in place-safe fashion (new objects). */
export function normalizeBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((block) => ({
    ...block,
    text: normalizeExtractedText(block?.text),
  }));
}

/**
 * Remove lines a page repeats verbatim at its edge (running header/footer) —
 * only used for page-per-page formats, where the same rule already exists in
 * lib/normalization.js. Kept here so the extractor's own output is clean even
 * when the caller runs it without the pipeline normalizer (tests, eval).
 */
export function stripRepeatedEdgeLines(pages, { ratio = 0.6, edgeLines = 2, minPages = 3 } = {}) {
  const list = Array.isArray(pages) ? pages : [];
  if (list.length < minPages) return list;
  const counts = new Map();
  for (const page of list) {
    const lines = String(page.text ?? "").split("\n");
    const candidates = [
      ...lines.slice(0, edgeLines),
      ...lines.slice(Math.max(lines.length - edgeLines, edgeLines)),
    ];
    const seen = new Set();
    for (const line of candidates) {
      const key = line.trim().toLowerCase();
      if (key.length < 3 || key.length > 120) continue;
      if (/^[#>*|-]/.test(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const threshold = list.length * ratio;
  const repeated = new Set(
    [...counts.entries()].filter(([, count]) => count >= threshold).map(([line]) => line),
  );
  if (!repeated.size) return list;
  return list.map((page) => {
    const lines = String(page.text ?? "").split("\n");
    const kept = lines.filter((line, index) => {
      if (index >= edgeLines && index < lines.length - edgeLines) return true;
      return !repeated.has(line.trim().toLowerCase());
    });
    return { ...page, text: kept.join("\n").trim() };
  });
}
