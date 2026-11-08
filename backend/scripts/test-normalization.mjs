import assert from "node:assert/strict";
import {
  ExtractionValidationError,
  asArray,
  cleanRunningHeadersAndFooters,
  cleanWhitespace,
  countWords,
  formatAiReadyText,
  normalizeDocument,
  normalizeSegment,
  validateExtractorOutput,
} from "../src/lib/normalization.js";

console.log("=== Running Normalization Test Suite ===");

// 1. Undefined and null extractor output
{
  assert.throws(
    () => validateExtractorOutput(undefined),
    (err) => err instanceof ExtractionValidationError && err.code === "UNDEFINED_OUTPUT",
  );
  assert.throws(
    () => validateExtractorOutput(null),
    (err) => err instanceof ExtractionValidationError && err.code === "UNDEFINED_OUTPUT",
  );
  assert.throws(
    () => normalizeDocument(null),
    (err) => err instanceof ExtractionValidationError && err.code === "UNDEFINED_OUTPUT",
  );
  console.log("✓ 1. Undefined and null extractor outputs produce ExtractionValidationError");
}

// 2. Missing sections/segments array and empty structures
{
  assert.throws(
    () => normalizeDocument({}),
    (err) => err instanceof ExtractionValidationError && err.code === "EMPTY_DOCUMENT",
  );
  assert.throws(
    () => normalizeDocument({ segments: [] }),
    (err) => err instanceof ExtractionValidationError && err.code === "EMPTY_DOCUMENT",
  );
  assert.throws(
    () => normalizeDocument({ sections: [], pages: [], blocks: [] }),
    (err) => err instanceof ExtractionValidationError && err.code === "EMPTY_DOCUMENT",
  );
  console.log("✓ 2. Missing or empty sections arrays produce explicit EMPTY_DOCUMENT error");
}

// 3. Null or malformed section content handling
{
  const input = {
    segments: [
      null,
      undefined,
      { text: null },
      { text: "" },
      { text: "   " },
      { text: "Valid first section with actual university study material." },
      { markdown: "Valid second section from native reader." },
    ],
  };

  const result = normalizeDocument(input);
  assert.equal(result.ok, true);
  assert.equal(result.segments.length, 2, "Null and empty segments are cleanly filtered out");
  assert.equal(result.segments[0].text, "Valid first section with actual university study material.");
  assert.equal(result.segments[1].text, "Valid second section from native reader.");
  console.log("✓ 3. Null, undefined, and empty segment contents are safely handled without throwing");
}

// 4. Duplicate whitespace and control characters removal
{
  const messyText = "Introduction\r\n\r\n\r\n\r\n\t\tto   Computer\u00A0Science\x00\x07.\n\n\nNext paragraph with normal spacing.";
  const cleaned = cleanWhitespace(messyText);
  assert.ok(!cleaned.includes("\r"), "Carriage returns converted");
  assert.ok(!cleaned.includes("\x00"), "Null byte stripped");
  assert.ok(!cleaned.includes("\n\n\n"), "Excessive newlines collapsed");
  assert.ok(!cleaned.includes("\u00A0"), "NBSP converted to standard space");
  assert.match(cleaned, /Introduction\n\n\s*to Computer Science\./);
  console.log("✓ 4. Duplicate whitespace, unicode spaces, and control characters cleanly stripped");
}

// 5. Preservation of page and slide references
{
  const input = {
    segments: [
      { page: 1, text: "Lecture title and syllabus outline." },
      { label: "p. 2", text: "Chapter 1: Definitions and core concepts." },
      { slide: 3, text: "Slide 3: Architectural diagrams and formulas." },
      { label: "Custom Section A", text: "Summary notes on computational complexity." },
    ],
  };

  const result = normalizeDocument(input);
  assert.equal(result.segments[0].label, "p. 1");
  assert.equal(result.segments[1].label, "p. 2");
  assert.equal(result.segments[2].label, "Slide 3");
  assert.equal(result.segments[3].label, "Custom Section A");

  assert.ok(result.aiReadyText.includes("[p. 1]"));
  assert.ok(result.aiReadyText.includes("[p. 2]"));
  assert.ok(result.aiReadyText.includes("[Slide 3]"));
  assert.ok(result.aiReadyText.includes("[Custom Section A]"));
  console.log("✓ 5. Page, slide, and custom section references are preserved accurately");
}

// 6. Preservation of Markdown headings and structure
{
  const markdownContent = {
    segments: [
      {
        page: 1,
        text: "# Advanced Algorithms\n\n## Dynamic Programming\n\nKey recurrence relation:\n- `OPT(i) = max(...)`\n\n```python\ndef solve():\n    return 42\n```",
      },
    ],
  };

  const result = normalizeDocument(markdownContent);
  assert.ok(result.aiReadyText.includes("# Advanced Algorithms"));
  assert.ok(result.aiReadyText.includes("## Dynamic Programming"));
  assert.ok(result.aiReadyText.includes("```python\ndef solve():"));
  console.log("✓ 6. Markdown headings, code blocks, and list formatting are preserved");
}

// 7. Repeated headers/footers removal without destructive content loss
{
  const multiPageDoc = {
    segments: [
      { page: 1, text: "University of Ghana - Department of CS\nLecture 1: Introduction\nThis is unique content on page 1." },
      { page: 2, text: "University of Ghana - Department of CS\nLecture 1: Introduction\nThis is unique content on page 2." },
      { page: 3, text: "University of Ghana - Department of CS\nLecture 1: Introduction\nThis is unique content on page 3." },
      { page: 4, text: "University of Ghana - Department of CS\nLecture 1: Introduction\nThis is unique content on page 4." },
    ],
  };

  const result = normalizeDocument(multiPageDoc);
  for (const seg of result.segments) {
    assert.ok(!seg.text.includes("University of Ghana - Department of CS"), "Running header removed");
    assert.ok(!seg.text.includes("Lecture 1: Introduction"), "Repeated course header removed");
    assert.ok(seg.text.includes("This is unique content on page"), "Unique content preserved");
  }
  console.log("✓ 7. Repeated headers/footers across pages are filtered out while preserving real content");
}

// 8. Large extracted documents and character-limit enforcement
{
  const longParagraph = "The quick brown fox jumps over the lazy dog in this extensive university lecture. ".repeat(50);
  const segments = Array.from({ length: 50 }, (_, i) => ({
    page: i + 1,
    text: `Page ${i + 1} content: ${longParagraph}`,
  }));

  const maxChars = 5_000;
  const result = normalizeDocument({ segments }, { maxChars });
  assert.equal(result.truncated, true, "Truncation flag set");
  assert.ok(result.totalChars <= maxChars, `Total characters (${result.totalChars}) must not exceed maxChars (${maxChars})`);
  assert.ok(result.segments.length > 0 && result.segments.length < 50, "Only segments within budget are included");
  assert.ok(result.totalWords > 0, "Word count is computed");
  console.log("✓ 8. Character limit is strictly enforced with truncated=true and clean bounds");
}

// 9. Defensive asArray helper prevents unchecked .map crashes
{
  assert.deepEqual(asArray(undefined), []);
  assert.deepEqual(asArray(null), []);
  assert.deepEqual(asArray([]), []);
  assert.deepEqual(asArray([1, 2]), [1, 2]);
  assert.deepEqual(asArray("single item"), ["single item"]);
  console.log("✓ 9. asArray guarantees safe array iterations without unchecked .map exceptions");
}

// 10. Accurate word counting
{
  assert.equal(countWords(""), 0);
  assert.equal(countWords("   "), 0);
  assert.equal(countWords("One two three four five"), 5);
  assert.equal(countWords("  Leading   and   trailing   spaces  with\nnewlines  "), 6);
  console.log("✓ 10. Word counting accurately calculates words across arbitrary whitespace");
}

// 11. Empty placeholder pages survive when the caller asks (PDF fallback flow)
{
  const input = {
    segments: [
      { index: 1, text: "Real text page with enough words to be usable." },
      { index: 2, text: "" },
      { index: 3, text: "Another text page." },
    ],
  };
  const result = normalizeDocument(input, { keepEmptySegments: true });
  assert.equal(result.segments.length, 3, "Placeholder page kept for the OCR fallback");
  assert.equal(result.segments[1].index, 2);
  assert.equal(result.segments[1].text, "");
  assert.equal(result.segments[1].charCount, 0);

  // Default behavior is unchanged: empty segments are dropped.
  const strict = normalizeDocument(input);
  assert.equal(strict.segments.length, 2, "Default keeps dropping empty segments");

  // A wholly empty document may be allowed through (a scanned PDF is
  // recovered by its fallback sub-pass; the caller owns that decision).
  const allowed = normalizeDocument(
    { segments: [{ index: 1, text: "" }, { index: 2, text: "   " }] },
    { keepEmptySegments: true, allowEmptyDocument: true },
  );
  assert.equal(allowed.segments.length, 2);
  assert.equal(allowed.aiReadyText, "");
  console.log("✓ 11. Empty placeholder pages survive with keepEmptySegments, and an all-empty document can be allowed through");
}

// 12. Downstream extractor metadata rides through normalization untouched
{
  const input = {
    segments: [
      { index: 1, text: "Slide body text about kinetic energy.", usable: true, title: "Kinetic Energy" },
      { index: 2, text: "  a = v^2 / r  ", usable: false, reason: "sparse" },
    ],
  };
  const result = normalizeDocument(input, { keepEmptySegments: true });
  assert.equal(result.segments[0].usable, true, "usable flag preserved");
  assert.equal(result.segments[0].title, "Kinetic Energy", "slide title preserved");
  assert.equal(result.segments[1].usable, false, "unusable flag preserved on a cleaned page");
  assert.equal(result.segments[1].reason, "sparse", "quality reason preserved");
  console.log("✓ 12. Extractor metadata (usable, title, reason) rides through normalization");
}

// 13. Running headers/footers are positional: content repeated mid-page survives
{
  const pages = Array.from({ length: 4 }, (_, i) => ({
    page: i + 1,
    text: [
      "University of Ghana - Department of CS", // repeated top edge → strip
      `Section ${i + 1}: gaze ascent descent`, // unique heading inside the head window
      "a = v^2 / r", // repeated mid-page: a formula, NOT page furniture
      "omega = 2 pi / T", // repeated mid-page
      "F = m v^2 / r", // repeated mid-page
      `Unique worked example number ${i + 1}.`,
      `Unique tutorial question ${i + 1}.`, // unique line inside the tail window survives
      "Prepared by the Department of CS", // repeated tail edge → strip
    ].join("\n"),
  }));
  const result = normalizeDocument({ segments: pages });
  for (const seg of result.segments) {
    assert.ok(!seg.text.includes("University of Ghana - Department of CS"), "Running header removed from top edge");
    assert.ok(!seg.text.includes("Prepared by the Department of CS"), "Running footer removed from bottom edge");
    assert.ok(seg.text.includes("a = v^2 / r"), "Mid-page formula survives");
    assert.ok(seg.text.includes("F = m v^2 / r"), "Second mid-page formula survives");
    assert.ok(seg.text.includes("omega = 2 pi / T"), "Third mid-page formula survives");
  }
  assert.match(result.segments[0].text, /Section 1: gaze ascent descent/, "Unique content inside the head window survives");
  assert.match(result.segments[0].text, /Unique tutorial question 1\./, "Unique content inside the tail window survives");
  console.log("✓ 13. Header/footer cleaning is positional and never strips mid-page content lines");
}

// 14. The validation error classifies as a permanent processing failure
{
  const { classifyFailure } = await import("../src/lib/processing/errors.js");
  const error = new ExtractionValidationError("Extracted document has no readable text", {
    code: "EMPTY_DOCUMENT",
  });
  const classified = classifyFailure(error);
  assert.equal(classified.category, "permanent", "Normalization rejection is permanent: same bytes can't heal");
  assert.equal(classified.code, "EMPTY_DOCUMENT");
  assert.equal(
    classified.safeMessage,
    "There isn't enough readable text in this file to study.",
    "A student-facing message rides with the error",
  );
  console.log("✓ 14. ExtractionValidationError maps to a permanent failure with a safe message");
}

console.log("\n=== ALL NORMALIZATION TESTS PASSED! ===");
