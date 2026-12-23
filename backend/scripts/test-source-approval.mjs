/**
 * Student-approved source checks.
 *
 *   cd backend && npm run test:source-approval
 *
 * No database, no network. These pin the three rules that make the create-note
 * review step safe:
 *
 *   1. An approved source IS the source. A browser-extracted note has no asset
 *      row at all, so assembly must not fall through to "unreadable"; and a
 *      reviewed upload must never generate from the pre-review chunk rows.
 *   2. The text the student approved is the text generation reads — the
 *      client's page markers round-trip, and its own Markdown headings are not
 *      mistaken for page breaks.
 *   3. Correcting the source invalidates the run that read the old one:
 *      `sourceStage` short-circuits on a stored `sourceText` and map/reduce
 *      checkpoints are keyed on the old text, so both must be cleared and every
 *      material must be regenerated.
 */

import assert from "node:assert/strict";
import {
  approvedSourceSegments,
  assembleSource,
  assembledShortSource,
  buildTranscript,
  chunkSegments,
  singlePassSource,
} from "../src/lib/note-pipeline.js";
import { notePipeline } from "../src/config/ai-pipeline.js";
import {
  MATERIALS,
  MATERIAL_STATES,
  materialStates,
  resetMaterials,
} from "../src/lib/processing/state.js";
import { sourceResetPatch } from "../src/lib/processing/start.js";

console.log("=== Student-approved source checks ===");

// `assembleSource` reads no deps at all on the approved path: nothing is
// extracted, transcribe or fetched.
const noDeps = {};

function baseNote(extra = {}) {
  return {
    id: "note-appr",
    body: "",
    transcript: null,
    sourceType: "file",
    assets: [],
    ...extra,
  };
}

const PDF_TEXT = `## p. 1

Thermodynamics is the study of energy and its transformations.

## p. 2

The first law: dU = Q - W, where W is work done by the system.`;

// ---------------------------------------------------------------------------
// 1. A browser-extracted note has no asset — and still assembles
// ---------------------------------------------------------------------------
{
  const note = baseNote({ sourceText: PDF_TEXT });
  const source = await assembleSource(note, noDeps);
  assert.equal(source.sourceType, "file", "an approved source is document-like");
  assert.equal(source.pageCount, 2, "page markers become pages");
  assert.equal(source.rawText, PDF_TEXT.trim(), "the approved text is the source, verbatim");
  assert.equal(source.segments.length, 2);
  assert.equal(source.segments[0].label, "p. 1");
  assert.ok(source.segments[1].text.includes("dU = Q - W"), "formulas survive untouched");
  console.log("✓ 1. Approved source with no asset assembles (no upload required)");
}

// ---------------------------------------------------------------------------
// 2. A DOCX extraction's own headings are not page breaks
// ---------------------------------------------------------------------------
{
  const docx = `## Introduction

Photosynthesis converts light energy into chemical energy.

## Light reactions

- Chlorophyll absorbs photons
- Water is split;

## Calvin cycle

| Stage | Input |
| --- | --- |
| Fixation | CO2 |`;
  const note = baseNote({ sourceText: docx });
  const source = await assembleSource(note, noDeps);
  assert.equal(source.segments.length, 1, "one unlabelled segment: no page marker is present");
  assert.equal(source.pageCount, 1);
  assert.equal(source.segments[0].label, null);
  assert.ok(source.rawText.includes("## Light reactions"), "the heading survives as text");
  assert.ok(source.rawText.includes("| Fixation | CO2 |"), "a table row survives");
  console.log("✓ 2. Markdown headings from DOCX are not read as page markers");
}

// ---------------------------------------------------------------------------
// 3. Round trip: the text the client GETs is the text generation reads
// ---------------------------------------------------------------------------
{
  const segments = approvedSourceSegments(PDF_TEXT);
  assert.equal(
    buildTranscript(segments),
    PDF_TEXT.trim(),
    "approvedSourceSegments + buildTranscript is the identity for page-marked text",
  );
  const plain = "No markers at all.\n\nJust paragraphs.";
  assert.equal(buildTranscript(approvedSourceSegments(plain)), plain);
  console.log("✓ 3. Approved text round-trips byte for byte");
}

// ---------------------------------------------------------------------------
// 4. Stale chunks never compete with an approval
// ---------------------------------------------------------------------------
{
  const chunks = {
    rows: [
      { index: 1, label: "p. 1", text: "OLD pre-review text", status: "done" },
      { index: 2, label: "p. 2", text: "OLD second page", status: "done" },
    ],
  };
  const note = baseNote({
    sourceText: PDF_TEXT,
    assets: [
      { id: "asset-1", kind: "document", status: "active", publicId: "file-1", createdAt: new Date(0) },
    ],
  });
  assert.equal(
    singlePassSource(note, chunks),
    null,
    "the single-pass shortcut must step aside once the source is approved",
  );
  assert.equal(
    await assembledShortSource(note, noDeps, chunks),
    null,
    "the mixed-source shortcut must step aside too",
  );
  const source = await assembleSource(note, noDeps);
  assert.ok(!source.rawText.includes("OLD pre-review text"), "chunks are not read");
  console.log("✓ 4. Pre-review chunk rows cannot shadow the approved source");
}

// ---------------------------------------------------------------------------
// 5. A blank approval is not an approval
// ---------------------------------------------------------------------------
{
  const note = baseNote({ sourceText: "   \n\t " });
  await assert.rejects(
    () => assembleSource(note, noDeps),
    (error) => {
      // With no assets and no real approved text there is nothing to read; the
      // student must see the unreadable message, not an empty note.
      assert.ok(/couldn.t read/i.test(String(error?.message ?? error)), `unexpected: ${error?.message}`);
      return true;
    },
    "a whitespace-only approval must not suppress the unreadable failure",
  );
  console.log("✓ 5. Whitespace-only source is treated as absent");
}

// ---------------------------------------------------------------------------
// 6. Correcting the source resets the run that read the old one
// ---------------------------------------------------------------------------
{
  assert.deepEqual(sourceResetPatch({ fromSource: false }), {}, "no reset on a plain retry");
  assert.deepEqual(
    sourceResetPatch({ fromSource: true }),
    { sourceText: null, sourceMeta: null, checkpoint: null },
    "a source edit clears the stored run source and its checkpoints",
  );

  const done = Object.fromEntries(
    MATERIALS.map((material) => [
      material,
      { state: MATERIAL_STATES.done, error: null, at: "2026-01-01T00:00:00.000Z" },
    ]),
  );
  const job = { materials: done };
  assert.deepEqual(
    materialStates(job),
    done,
    "every material starts finished",
  );

  const sourceEdit = resetMaterials(job, { materials: MATERIALS });
  for (const material of MATERIALS) {
    assert.equal(
      sourceEdit[material].state,
      MATERIAL_STATES.pending,
      `${material} must be redone after a source edit`,
    );
  }

  // The behaviour a plain retry keeps: finished work is not re-spent.
  const plainRetry = resetMaterials(job);
  for (const material of MATERIALS) {
    assert.equal(
      plainRetry[material].state,
      MATERIAL_STATES.done,
      `${material} stays done on a plain retry`,
    );
  }
  console.log("✓ 6. A source edit resets every material; a plain retry keeps finished work");
}

// ---------------------------------------------------------------------------
// 7. Server-side approval composes the same transcript as GET
// ---------------------------------------------------------------------------
{
  const rows = [
    { index: 1, label: null, startPage: 1, text: "Page one text." },
    { index: 2, label: "Slide 4", startPage: null, text: "Slide four text." },
  ];
  const transcript = buildTranscript(chunkSegments(rows));
  assert.equal(
    transcript,
    "## p. 1\n\nPage one text.\n\n## Slide 4\n\nSlide four text.",
    "chunk rows carry their page/slide labels into the stored source",
  );
  const segments = approvedSourceSegments(transcript);
  assert.equal(segments.length, 2, "page-marked chunks re-split into pages");
  assert.equal(segments[0].label, "p. 1");
  assert.equal(segments[1].label, "Slide 4");
  assert.equal(
    buildTranscript(segments),
    transcript,
    "approving that transcript is the identity on the next GET",
  );
  console.log("✓ 7. Server-side approval composes the GET transcript byte for byte");
}

// ---------------------------------------------------------------------------
// 8. A document too long to review runs from its chunks without an approval
// ---------------------------------------------------------------------------
{
  const note = baseNote({
    sourceText: null,
    assets: [
      {
        id: "asset-1",
        kind: "document",
        status: "active",
        publicId: "file-1",
        truncated: false,
        createdAt: new Date(0),
      },
    ],
  });
  const overlong = "x".repeat(notePipeline.shortSourceChars + 100);
  const longChunks = {
    rows: [{ index: 1, label: "p. 1", startPage: 1, endPage: 1, text: overlong }],
  };
  assert.equal(
    singlePassSource(note, longChunks),
    null,
    "an overlong document skips the single-pass shortcut and runs the long-file path",
  );
  const shortChunks = {
    rows: [{ index: 1, label: "p. 1", startPage: 1, endPage: 1, text: PDF_TEXT }],
  };
  const shortcut = singlePassSource(note, shortChunks);
  assert.ok(shortcut, "a short document without an approval still reads its chunk rows");
  assert.ok(shortcut.rawText.includes("dU = Q - W"), "the chunk text reaches the writer");
  assert.equal(shortcut.segments[0].label, "p. 1", "page provenance survives");
  console.log("✓ 8. No approval → documents generate from their stored chunks");
}

console.log("\nAll student-approved source checks passed.");
