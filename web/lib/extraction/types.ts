/**
 * Shapes shared by the browser-side extractors (Create → Upload → review).
 *
 * One page/section of extracted text. `label` carries the page marker the
 * backend already parses (`p. 3`), or null for formats that have no pages —
 * the same convention `SourceChunk.label` uses, so text round-trips through
 * `## p. N` exactly as the server's own PDF extraction does.
 */
export type ExtractedSegment = {
  /** 1-based position, the way `SourceChunk.index` numbers rows. */
  index: number;
  label: string | null;
  text: string;
  /** Too little text to be this page's content — the server would OCR it. */
  sparse: boolean;
};

export type LocalExtraction = {
  format: string;
  segments: ExtractedSegment[];
  /** The assembled source, page markers included. This is what the student edits. */
  text: string;
  chars: number;
  pageCount: number;
  /** Page numbers the device could not read (scans). */
  sparsePages: number[];
  warnings: string[];
};

/**
 * Why the device could not produce a source. Every one of these hands the file
 * to Sua's uploader instead — the review step is an optimisation and a control,
 * never a gate in front of a working path.
 */
export type NeedsServerReason =
  | "unsupported"
  | "too-large"
  | "empty"
  | "scanned"
  | "failed";

export type ExtractionResult =
  | { status: "ok"; extraction: LocalExtraction }
  | { status: "needs-server"; reason: NeedsServerReason; message: string };
