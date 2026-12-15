-- Student-approved source text (the review step of create-note).
--
-- Two ingestion paths converge here:
--   * A document the web client extracted in the browser has NO asset row at
--     all — nothing was uploaded — so the pipeline has nothing to assemble and
--     needs the text on the note itself.
--   * An uploaded document that the student reviewed and edited must be
--     generated from the approved text, not from the raw chunk rows it was
--     extracted into.
--
-- Additive and nullable: every existing note keeps assembling from its assets
-- exactly as before, and `sourceText` is only consulted when it is non-empty.

ALTER TABLE "notes"
  -- The approved source. Deliberately distinct from "jobs"."sourceText", which
  -- holds the condensed per-run material the study set reads.
  ADD COLUMN IF NOT EXISTS "sourceText" TEXT,
  ADD COLUMN IF NOT EXISTS "sourceEditedAt" TIMESTAMP(3),
  -- client_pdf | client_docx | client_text | reviewed_server
  ADD COLUMN IF NOT EXISTS "sourceProvider" TEXT;
