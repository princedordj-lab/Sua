/**
 * Integration-level tests for prepareMaterial and normalization layer.
 *
 * Verifies:
 * 1. Full preparation path for each source type (file, image, audio, typed)
 *    - segments are normalized (headers/footers removed, whitespace cleaned)
 *    - meta.sourceType matches input
 *    - meta.truncated is set when document exceeds longDoc.maxSourceChars
 * 2. Fallback-shape handling where extractor output carries pages/sections
 *    instead of segments, asserting pickRawSegments selects the non-empty array
 *    and prepareMaterial succeeds.
 * 3. Permanent-failure classification: when normalizeDocument throws (empty document),
 *    classifyFailure returns { category: "permanent", code: "UNREADABLE_FILE" }
 *    and the job is marked failed with that code.
 */

import assert from "node:assert/strict";
import { prepareMaterial } from "../src/lib/note-pipeline.js";
import {
  normalizeDocument,
  pickRawSegments,
  ExtractionValidationError,
} from "../src/lib/normalization.js";
import { longDoc, USER_MESSAGES } from "../src/config/ai-pipeline.js";
import { classifyFailure, safeFailureMessage } from "../src/lib/processing/errors.js";

function makeMockDeps(overrides = {}) {
  return {
    assertAlive: async () => {},
    setStage: async () => {},
    record: async () => {},
    chatCompletion: async () => "mock ai response",
    ...overrides,
  };
}

console.log("Running prepareMaterial & normalization integration tests...\n");

// ---------------------------------------------------------------------------
// 1. Full preparation path for each source type (file, image, audio, typed)
// ---------------------------------------------------------------------------
{
  const sourceTypes = ["file", "image", "audio", "typed"];

  for (const st of sourceTypes) {
    const rawSegments = [
      {
        index: 1,
        text: [
          "DEPARTMENT OF SCIENCE -- LECTURE NOTES", // repeated header across >=3 pages
          `   Module 1: Introduction to ${st} processing with   excessive   spaces.   `,
          "Page footer line -- confidential", // repeated footer across >=3 pages
        ].join("\n"),
      },
      {
        index: 2,
        text: [
          "DEPARTMENT OF SCIENCE -- LECTURE NOTES",
          `   Module 2: Core algorithms and data pipelines for ${st}.   `,
          "Page footer line -- confidential",
        ].join("\n"),
      },
      {
        index: 3,
        text: [
          "DEPARTMENT OF SCIENCE -- LECTURE NOTES",
          `   Module 3: Advanced techniques and practical applications for ${st}.   `,
          "Page footer line -- confidential",
        ].join("\n"),
      },
    ];

    const presetSource = {
      sourceType: st,
      segments: rawSegments,
      pageCount: 3,
      minutes: 15,
    };

    const res = await prepareMaterial({
      presetSource,
      note: { id: `note-${st}` },
      kind: "lecture_note",
      courseContext: null,
      deps: makeMockDeps(),
    });

    // Assert meta.sourceType matches the input
    assert.equal(res.meta.sourceType, st, `meta.sourceType must match input sourceType '${st}'`);

    // Assert segments are normalized (headers/footers removed, whitespace cleaned)
    assert.equal(res.source.segments.length, 3, "All 3 content segments must survive");
    for (const seg of res.source.segments) {
      assert.ok(
        !seg.text.includes("DEPARTMENT OF SCIENCE -- LECTURE NOTES"),
        "Running header must be stripped by normalization",
      );
      assert.ok(
        !seg.text.includes("Page footer line -- confidential"),
        "Running footer must be stripped by normalization",
      );
      assert.ok(
        !seg.text.includes("   "),
        "Excessive whitespace must be cleaned by normalization",
      );
      assert.ok(
        seg.text.includes(`Module`),
        "Core content must be preserved",
      );
    }

    // Assert meta.truncated is false when well under maxSourceChars
    assert.equal(res.meta.truncated, false, "meta.truncated should be false for short documents");
  }

  console.log("✓ 1. prepareMaterial normalizes segments and preserves sourceType across file, image, audio, typed");
}

// ---------------------------------------------------------------------------
// 2. Truncation when document exceeds longDoc.maxSourceChars
// ---------------------------------------------------------------------------
{
  // Build segments exceeding longDoc.maxSourceChars
  const bigChunkSize = 200_000;
  const chunkCount = Math.ceil(longDoc.maxSourceChars / bigChunkSize) + 1;
  const bigSegments = [];
  for (let i = 0; i < chunkCount; i++) {
    bigSegments.push({
      index: i + 1,
      text: `Section ${i + 1} content paragraph: ` + "A".repeat(bigChunkSize),
    });
  }

  const presetSource = {
    sourceType: "file",
    segments: bigSegments,
    pageCount: chunkCount,
  };

  const res = await prepareMaterial({
    presetSource,
    note: { id: "note-huge" },
    kind: "lecture_note",
    courseContext: null,
    deps: makeMockDeps(),
  });

  assert.equal(res.meta.truncated, true, "meta.truncated must be set when content exceeds longDoc.maxSourceChars");
  const totalSegmentChars = res.source.segments.reduce((sum, s) => sum + s.text.length, 0);
  assert.ok(
    totalSegmentChars <= longDoc.maxSourceChars,
    "Normalized segment character total must be bounded by longDoc.maxSourceChars",
  );
  console.log("✓ 2. meta.truncated is set when document exceeds longDoc.maxSourceChars");
}

// ---------------------------------------------------------------------------
// 3. Fallback-shape handling (pages / sections without segments)
// ---------------------------------------------------------------------------
{
  // 3a. Direct pickRawSegments verification on extractor payload shapes
  const outputWithPages = {
    pageCount: 2,
    pages: [
      { index: 1, text: "Page one content about neural networks." },
      { index: 2, text: "Page two content about backpropagation." },
    ],
  };
  const selectedFromPages = pickRawSegments(outputWithPages);
  assert.equal(selectedFromPages, outputWithPages.pages, "pickRawSegments must select 'pages' array");

  const outputWithSections = {
    sectionCount: 2,
    sections: [
      { index: 1, text: "Section one content about linear algebra." },
      { index: 2, text: "Section two content about eigenvalues." },
    ],
  };
  const selectedFromSections = pickRawSegments(outputWithSections);
  assert.equal(selectedFromSections, outputWithSections.sections, "pickRawSegments must select 'sections' array");

  // If segments is present but empty, pickRawSegments prefers the one with text
  const outputWithEmptySegments = {
    segments: [],
    pages: [{ index: 1, text: "Fallback page text when segments is empty." }],
  };
  const selectedFallback = pickRawSegments(outputWithEmptySegments);
  assert.equal(selectedFallback, outputWithEmptySegments.pages, "pickRawSegments prefers non-empty pages over empty segments");

  // 3b. prepareMaterial succeeds when presetSource supplies pages instead of segments
  const presetWithPages = {
    sourceType: "file",
    pages: [
      { index: 1, text: "Fallback page 1 text with some details." },
      { index: 2, text: "Fallback page 2 text with more details." },
    ],
    pageCount: 2,
  };

  const resPresetPages = await prepareMaterial({
    presetSource: presetWithPages,
    note: { id: "note-pages" },
    kind: "lecture_note",
    courseContext: null,
    deps: makeMockDeps(),
  });

  assert.ok(Array.isArray(resPresetPages.source.segments), "source.segments must be populated from pages fallback");
  assert.equal(resPresetPages.source.segments.length, 2, "Both fallback pages must be normalized into segments");
  assert.match(resPresetPages.source.segments[0].text, /Fallback page 1 text/);

  // 3c. prepareMaterial succeeds when note extraction returns pages via deps.extractDocument
  const noteWithDoc = {
    id: "note-raw-extractor",
    sourceType: "file",
    assets: [
      {
        id: "asset-1",
        kind: "document",
        format: "docx",
        bytes: 500,
        status: "active",
        publicId: "pub-1",
        createdAt: new Date().toISOString(),
      },
    ],
  };

  const depsWithPages = makeMockDeps({
    readBytes: async () => Buffer.from("docx payload"),
    extractDocument: async () => ({
      pages: [
        { index: 1, text: "Document text delivered solely in 'pages' property from extractor." },
      ],
      pageCount: 1,
      truncated: false,
    }),
  });

  const resExtractorPages = await prepareMaterial({
    note: noteWithDoc,
    kind: "lecture_note",
    courseContext: null,
    deps: depsWithPages,
  });

  assert.ok(Array.isArray(resExtractorPages.source.segments), "Extracted pages must be normalized into segments");
  assert.match(
    resExtractorPages.source.segments[0].text,
    /Document text delivered solely in 'pages' property/,
  );

  console.log("✓ 3. Fallback extractor shapes (pages/sections) are properly picked and normalized in prepareMaterial");
}

// ---------------------------------------------------------------------------
// 4. Permanent-failure test: empty document -> UNREADABLE_FILE
// ---------------------------------------------------------------------------
{
  // 4a. prepareMaterial with empty presetSource throws UserFacingError with PERMANENT_UNREADABLE
  let thrownError = null;
  try {
    await prepareMaterial({
      presetSource: { sourceType: "file", segments: [] },
      note: { id: "note-empty" },
      kind: "lecture_note",
      courseContext: null,
      deps: makeMockDeps(),
    });
  } catch (err) {
    thrownError = err;
  }

  assert.ok(thrownError, "prepareMaterial must throw on empty document");
  assert.equal(thrownError.name, "UserFacingError");
  assert.equal(thrownError.category, "permanent");
  assert.equal(thrownError.code, "UNREADABLE_FILE");
  assert.equal(thrownError.message, USER_MESSAGES.unreadable);

  // 4b. classifyFailure returns permanent + UNREADABLE_FILE
  const classified = classifyFailure(thrownError);
  assert.equal(classified.category, "permanent", "classifyFailure must classify empty doc as permanent");
  assert.equal(classified.code, "UNREADABLE_FILE", "classifyFailure must return code UNREADABLE_FILE");

  // 4c. Verify job is marked failed with that code when stage failure is reported
  const markedStages = [];
  const mockMarkStage = async (jobId, stageData) => {
    markedStages.push({ jobId, stageData });
  };

  // Simulate orchestrator reportStageFailure
  const errorToReport = thrownError;
  const stageFailure = classifyFailure(errorToReport);
  await mockMarkStage("job-empty-fail", {
    processingState: "failed",
    stage: "failed",
    state: "failed",
    error: safeFailureMessage(errorToReport),
    errorCategory: stageFailure.category ?? "transient",
    errorCode: stageFailure.code ?? null,
    errorStage: "preparing",
  });

  assert.equal(markedStages.length, 1);
  assert.equal(markedStages[0].jobId, "job-empty-fail");
  assert.equal(markedStages[0].stageData.processingState, "failed");
  assert.equal(markedStages[0].stageData.errorCategory, "permanent");
  assert.equal(markedStages[0].stageData.errorCode, "UNREADABLE_FILE");
  assert.equal(markedStages[0].stageData.errorStage, "preparing");
  assert.equal(markedStages[0].stageData.error, USER_MESSAGES.unreadable);

  console.log("✓ 4. Empty document forces normalizeDocument to throw, classifies permanently as UNREADABLE_FILE, and marks job failed");
}

console.log("\nAll prepareMaterial integration tests passed successfully!");
