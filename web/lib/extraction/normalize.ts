/**
 * Text cleanup for the browser extractor.
 *
 * Deliberately conservative: this function runs BEFORE the student reviews the
 * text, so anything it removes is content they never get to check. It fixes
 * whitespace only — line ends, runs of blank lines, CRLF — and leaves spacing
 * inside a line alone, because `dU = Q - W` in a reflowed PDF is still a formula
 * and `1 , 000` is still a number.
 *
 * The heavier cleanup (running headers, filler words, page-number lines) is the
 * server's `cleanSegments` pass, which runs on every source at generation time
 * whatever the client did.
 */

const PAGE_MARK = /^## p\. \d+$/;

export function normalizeExtractedText(input: string): string {
  const text = String(input ?? "")
    .replace(/\r\n?/g, "\n")
    // A form feed is a print separator, not content.
    .replace(/\f/g, "\n");

  const lines = text.split("\n").map((line) => line.replace(/[ \t]+$/, ""));
  const kept: string[] = [];
  for (const line of lines) {
    // Collapse runs of blank lines to one: paragraph breaks survive, the
    // "every other line is empty" shape of a text-layer PDF does not.
    if (!line.trim() && kept.length && !kept[kept.length - 1].trim()) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

/** The page label convention the backend already parses (`## p. 12`). */
export function pageMarker(page: number): string {
  return `## p. ${page}`;
}

export function isPageMarker(line: string): boolean {
  return PAGE_MARK.test(line.trim());
}

/**
 * A page whose text is too thin to be the page's content. Same threshold the
 * server uses to decide a PDF page needs OCR.
 */
export function isSparsePage(text: string, sparseChars: number): boolean {
  return text.replace(/\s+/g, "").length < sparseChars;
}
