/**
 * Browser-extraction checks (Create → Upload → review).
 *
 *   cd web && npm run test:extraction
 *
 * No network, no backend, no browser: every parser here is a pure function, and
 * the two that are not (pdf.js, mammoth) run in Node as well. These pin the
 * rules the review step depends on:
 *
 *   1. Cleanup fixes whitespace only. Anything it removes is content the
 *      student never got to check, so `dU = Q - W` and `1 , 000` must survive.
 *   2. The Markdown it produces is the subset the mobile and web readers render
 *      — and never raw HTML, so an imported document cannot inject markup.
 *   3. Page markers use the convention the backend already parses, so the text
 *      round-trips into the writer as real page provenance.
 *   4. A real PDF really is read here, and a real scan really is refused (there
 *      is no OCR in a browser tab).
 *   5. Every refusal is a `needs-server` verdict, never a dead end.
 */

import assert from "node:assert/strict";
import {
  APPROVED_SOURCE_MAX_CHARS,
  LOCAL_EXTRACTION_MAX_BYTES,
  LOCAL_EXTRACTION_MAX_PAGES,
  LOCAL_REVIEW_MAX_CHARS,
  MIN_SOURCE_CHARS,
  assembleSegments,
  canReviewLocally,
  checkLocalExtraction,
  extractDocument,
  htmlToMarkdown,
  isPageMarker,
  isSparsePage,
  normalizeExtractedText,
  pageMarker,
  sourceIsReady,
  sourceShortfall,
} from "../lib/extraction/index.ts";
import { extractText } from "../lib/extraction/text.ts";

console.log("=== Browser extraction checks ===");

/** A File that works in Node and can lie about its size for the cap checks. */
function fakeFile(name, content, { size = null, type = "text/plain" } = {}) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const file = new File([bytes], name, { type });
  if (size !== null) {
    Object.defineProperty(file, "size", { value: size });
  }
  return file;
}

// ---------------------------------------------------------------------------
// 1. Whitespace-only cleanup
// ---------------------------------------------------------------------------
{
  const input = "Thermodynamics   is   energy.\r\n\r\ndU = Q - W\r\n\r\n\r\n\r\n1 , 000\r\nLast   \r\n";
  const out = normalizeExtractedText(input);
  assert.equal(
    out,
    "Thermodynamics   is   energy.\n\ndU = Q - W\n\n1 , 000\nLast",
    "runs of blank lines collapse; spacing inside a line does not",
  );
  assert.ok(out.includes("dU = Q - W"), "a formula is not reflowed");
  assert.ok(out.includes("1 , 000"), "a number is not reflowed");

  assert.equal(normalizeExtractedText("a\fb"), "a\nb", "a form feed is a line break");
  assert.equal(normalizeExtractedText("   \n\n  "), "", "pure whitespace is empty");
  console.log("✓ 1. Cleanup touches whitespace only");
}

// ---------------------------------------------------------------------------
// 2. Page markers stay the backend's convention
// ---------------------------------------------------------------------------
{
  assert.equal(pageMarker(12), "## p. 12");
  assert.ok(isPageMarker("## p. 12"));
  assert.ok(!isPageMarker("## Introduction"), "a document heading is not a page marker");
  assert.ok(!isPageMarker("## Slide 4"), "slide markers are the backend's, not ours");
  assert.ok(isSparsePage("  12  ", 40), "a page number alone is not content");
  assert.ok(!isSparsePage("x".repeat(40), 40));
  console.log("✓ 2. Page markers match what the server parses");
}

// ---------------------------------------------------------------------------
// 3. HTML → the Markdown subset the readers render
// ---------------------------------------------------------------------------
{
  const md = htmlToMarkdown(
    '<h1>Photosynthesis</h1><p>Converts <strong>light</strong> into <em>chemical</em> energy &amp; stores it.</p>' +
      "<ul><li>Chlorophyll absorbs photons</li><li>Water is split<ul><li>Oxygen is released</li></ul></li></ul>" +
      "<ol><li>Fixation</li><li>Reduction</li></ol>" +
      "<table><tr><th>Stage</th><th>Input</th></tr><tr><td>Fixation</td><td>CO2</td></tr></table>",
  );
  assert.ok(md.startsWith("# Photosynthesis"), "a heading keeps its level");
  assert.ok(md.includes("**light**") && md.includes("*chemical*"), "emphasis survives");
  assert.ok(md.includes("energy & stores it."), "entities decode");
  assert.ok(md.includes("- Chlorophyll absorbs photons"), "a bullet is a bullet");
  assert.ok(md.includes("  - Oxygen is released"), "a nested list is indented");
  assert.ok(md.includes("1. Fixation"), "an ordered item keeps its number");
  assert.ok(md.includes("| Stage | Input |"), "a table becomes a pipe table");
  assert.ok(md.includes("| --- | --- |"), "a pipe table gets its divider row");
  assert.ok(md.includes("| Fixation | CO2 |"), "table rows survive");
  assert.ok(!/<[a-z/]/i.test(md), "no raw HTML is emitted");

  // A pipe inside a cell must not break the table it is in.
  assert.ok(
    htmlToMarkdown("<table><tr><td>a|b</td></tr></table>").includes("| a\\|b |"),
    "a pipe in a cell is escaped",
  );

  // Garbage in, text out — never a throw.
  assert.equal(htmlToMarkdown("no markup at all"), "no markup at all");
  assert.equal(htmlToMarkdown(""), "");
  console.log("✓ 3. DOCX HTML becomes renderable, injection-free Markdown");
}

// ---------------------------------------------------------------------------
// 4. Assembled text keeps page provenance only when there is a page
// ---------------------------------------------------------------------------
{
  const pdf = assembleSegments([
    { index: 1, label: "p. 1", text: "First page.", sparse: false },
    { index: 2, label: "p. 2", text: "Second page.", sparse: false },
  ]);
  assert.equal(pdf, "## p. 1\n\nFirst page.\n\n## p. 2\n\nSecond page.");

  // An unreadable page keeps its marker so the numbering stays true.
  const withHole = assembleSegments([
    { index: 1, label: "p. 1", text: "Readable.", sparse: false },
    { index: 2, label: "p. 2", text: "", sparse: true },
    { index: 3, label: "p. 3", text: "Readable again.", sparse: false },
  ]);
  assert.equal(withHole, "## p. 1\n\nReadable.\n\n## p. 2\n\n## p. 3\n\nReadable again.");

  const docx = assembleSegments([{ index: 1, label: null, text: "## Real heading\n\nBody.", sparse: false }]);
  assert.equal(docx, "## Real heading\n\nBody.", "a DOCX keeps its own heading and gains no page marker");
  console.log("✓ 4. Only a paginated format is labelled with pages");
}

// ---------------------------------------------------------------------------
// 5. TXT / MD: decoded, or honestly refused
// ---------------------------------------------------------------------------
{
  const txt = await extractText(fakeFile("notes.txt", "Cell biology notes.\n\nMitochondria."), "txt");
  assert.equal(txt.status, "ok");
  assert.equal(txt.extraction.text, "Cell biology notes.\n\nMitochondria.");
  assert.equal(txt.extraction.pageCount, 1);
  assert.deepEqual(txt.extraction.warnings, [], "a clean UTF-8 file warns about nothing");

  const bom = await extractText(fakeFile("notes.md", "\uFEFF## Topic\n\nText."), "md");
  assert.equal(bom.extraction.text, "## Topic\n\nText.", "a BOM is not content");

  // A Windows-exported file: 0x92 is a right single quote in cp1252 and an
  // invalid UTF-8 continuation byte, so this can only succeed via the fallback.
  const cp1252 = Uint8Array.from([0x53, 0x75, 0x61, 0x92, 0x73, 0x20, 0x6e, 0x6f, 0x74, 0x65]);
  const legacy = await extractText(fakeFile("old.txt", cp1252), "txt");
  assert.equal(legacy.status, "ok");
  assert.ok(legacy.extraction.text.includes("Sua’s note"), `unexpected: ${legacy.extraction.text}`);
  assert.ok(legacy.extraction.warnings.length === 1, "a non-UTF-8 read is reported");

  const binary = await extractText(fakeFile("fake.txt", Uint8Array.from([0x41, 0x00, 0x42, 0x00])), "txt");
  assert.equal(binary.status, "needs-server");
  assert.equal(binary.reason, "failed", "a binary with a .txt name is not parsed");

  const empty = await extractText(fakeFile("empty.txt", "   \n\n"), "txt");
  assert.equal(empty.status, "needs-server");
  assert.equal(empty.reason, "empty");
  console.log("✓ 5. Plain text is decoded, and a non-text file is refused");
}

// ---------------------------------------------------------------------------
// 6. A real PDF is read on the device
// ---------------------------------------------------------------------------
/** A one-page PDF with a real text layer, built with correct xref offsets. */
function buildPdf(lines) {
  const text = lines
    .map((line, index) => `BT /F1 12 Tf 72 ${720 - index * 20} Td (${line.replace(/([()\\])/g, "\\$1")}) Tj ET`)
    .join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

/** A PDF with pages but no text layer at all — what a scan looks like. */
function buildScannedPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

{
  const pdf = await extractDocument(
    fakeFile("lecture.pdf", buildPdf(["Thermodynamics is the study of energy.", "The first law: dU = Q - W."]), {
      type: "application/pdf",
    }),
  );
  assert.equal(pdf.status, "ok", `expected a local read, got ${pdf.status}: ${pdf.message}`);
  assert.equal(pdf.extraction.pageCount, 1);
  assert.equal(pdf.extraction.format, "pdf");
  assert.ok(
    pdf.extraction.text.startsWith("## p. 1"),
    `pages are labelled: ${JSON.stringify(pdf.extraction.text)}`,
  );
  assert.ok(
    /Thermodynamics is the study of energy\./.test(pdf.extraction.text),
    `words are not run together: ${JSON.stringify(pdf.extraction.text)}`,
  );
  assert.ok(pdf.extraction.text.includes("dU = Q - W"), "the formula survives");

  const scan = await extractDocument(
    fakeFile("scan.pdf", buildScannedPdf(), { type: "application/pdf" }),
  );
  assert.equal(scan.status, "needs-server", "a scan cannot be read without OCR");
  assert.equal(scan.reason, "scanned");
  console.log("✓ 6. A real PDF is read here; a scan is handed to the uploader");
}

// ---------------------------------------------------------------------------
// 7. Every refusal still has somewhere to go
// ---------------------------------------------------------------------------
{
  const unsupported = await extractDocument(fakeFile("deck.pptx", "x"));
  assert.equal(unsupported.status, "needs-server");
  assert.equal(unsupported.reason, "unsupported");

  const huge = await extractDocument(fakeFile("big.pdf", "x", { size: 40 * 1024 * 1024 }));
  assert.equal(huge.status, "needs-server");
  assert.equal(huge.reason, "too-large");

  assert.equal(checkLocalExtraction({ name: "a.pdf", size: 1024, format: "pdf" }).ok, true);
  assert.equal(canReviewLocally({ name: "a.pptx", size: 1024 }), false);
  assert.equal(canReviewLocally({ name: "a.txt", size: 1024 }), true);
  assert.equal(canReviewLocally({ name: "a.txt", size: 40 * 1024 * 1024 }), false);
  assert.ok(APPROVED_SOURCE_MAX_CHARS > MIN_SOURCE_CHARS);

  // Large documents never get parsed or reviewed in the browser: the local
  // budget is deliberately below the server's review ceiling.
  assert.ok(LOCAL_REVIEW_MAX_CHARS < APPROVED_SOURCE_MAX_CHARS);
  assert.ok(LOCAL_EXTRACTION_MAX_PAGES <= 100);
  assert.equal(
    checkLocalExtraction({ name: "a.pdf", size: LOCAL_EXTRACTION_MAX_BYTES, format: "pdf" }).ok,
    true,
    "a file at the local byte cap is still parsed here",
  );
  assert.equal(
    checkLocalExtraction({ name: "a.pdf", size: LOCAL_EXTRACTION_MAX_BYTES + 1, format: "pdf" }).ok,
    false,
    "a file over the local byte cap goes to the server",
  );

  const longText = "x".repeat(LOCAL_REVIEW_MAX_CHARS + 1);
  const tooLongLocally = await extractDocument(fakeFile("long.txt", longText));
  assert.equal(tooLongLocally.status, "needs-server");
  assert.equal(tooLongLocally.reason, "too-large", "over-budget text is never reviewed locally");
  const atCap = await extractDocument(fakeFile("cap.txt", "x".repeat(LOCAL_REVIEW_MAX_CHARS)));
  assert.equal(atCap.status, "ok", "text at the local review cap is still reviewed here");
  console.log("✓ 7. Unsupported, oversized and unreadable files all fall back to the uploader");
}

// ---------------------------------------------------------------------------
// 8. The approve button is gated by the server's own minimum
// ---------------------------------------------------------------------------
{
  assert.equal(sourceIsReady("x".repeat(MIN_SOURCE_CHARS)), true);
  assert.equal(sourceIsReady("x".repeat(MIN_SOURCE_CHARS - 1)), false);
  assert.equal(sourceIsReady(`  ${"x".repeat(MIN_SOURCE_CHARS)}  `), true, "trimmed before counting");
  assert.equal(sourceShortfall("abc"), MIN_SOURCE_CHARS - 3);
  assert.equal(sourceShortfall("x".repeat(MIN_SOURCE_CHARS + 10)), 0);
  console.log("✓ 8. A source shorter than the server accepts cannot be approved");
}

console.log("\nAll browser extraction checks passed.");
